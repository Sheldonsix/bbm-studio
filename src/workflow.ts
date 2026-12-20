import { readFile, rename, writeFile } from 'node:fs/promises';
import { createCallObserver } from './engine.js';
import { parseDocument } from './formats.js';
import { createTranslator, safeError } from './providers.js';
import type { Store } from './store.js';
import type { Translator, Unit, WorkflowPhase } from './types.js';
import {
  LimitReachedError,
  isLimitReached,
  pauseForLimit,
} from './workflow/common.js';
import {
  createChapterReviewSession,
  groupUnitsIntoChapters,
} from './workflow/chapter-review.js';
import {
  applyPlanToConfig,
  reuseApprovedSamplePreview,
  runPreReadAndSamplePhase,
} from './workflow/plan.js';
import {
  classifyEpubCandidates,
  translateUnitList,
  type HistoryEntry,
} from './workflow/translate.js';

export {
  LimitReachedError,
  MAX_GLOSSARY_RULES,
  MAX_STYLE_NOTES,
  PARSER_VERSION,
  PRE_READ_MAX_CHARS,
  PROMPT_VERSION,
  SAMPLE_UNIT_LIMIT,
  WorkflowConflictError,
  assertValidStructure,
  isLimitReached,
} from './workflow/common.js';

export {
  adjustWorkflowLimitsForResume,
  applyPlanToConfig,
  approveWorkflowPlan,
  buildPreReadPrompt,
  computeReuseFingerprint,
  mergeGlossaryRules,
  parseUserGlossary,
  sampleUnitsForPreRead,
  validateGlossaryRules,
  validateStyleGuide,
} from './workflow/plan.js';

export {
  CHAPTER_LOGICAL_MAX_CHARS,
  CHAPTER_MD_HEADING_MIN_CHARS,
  CHAPTER_REVIEW_MAX_FIXES,
  CHAPTER_REVIEW_MAX_NEW_TERMS,
  CHAPTER_REVIEW_MAX_TERM_TRANSLATIONS,
  CHAPTER_REVIEW_MIN_CHARS,
  CHAPTER_REVIEW_WINDOW_CHARS,
  CHAPTER_REVIEW_WINDOW_MAX_UNITS,
  MAX_DYNAMIC_TERMS,
  buildChapterReviewPrompt,
  dedupeGlossaryTerms,
  groupUnitsIntoChapters,
  mergeRollingSummary,
  parseChapterReviewResponse,
  sliceChapterWindows,
  type ChapterGroup,
} from './workflow/chapter-review.js';

export async function runWorkflowTask(
  store: Store,
  id: string,
  key: string,
  signal: AbortSignal,
): Promise<void> {
  const task = store.get(id);
  if (!task) {
    throw new Error('任务不存在');
  }
  let translator: Translator | undefined;
  let activeStage: WorkflowPhase = 'pre_reading';
  const baseObserver = createCallObserver(store, id);
  const observer = {
    onStart: (event: Parameters<typeof baseObserver.onStart>[0]) => {
      const currentWf = store.getWorkflowState(id);
      if (currentWf) {
        const lim = isLimitReached(store, id, currentWf);
        if (lim.reached) {
          throw new LimitReachedError(lim.reason);
        }
      }
      return baseObserver.onStart(event);
    },
    onFinish: baseObserver.onFinish,
  };
  const ensureTranslator = async (
    notice: (stage: string) => void,
  ): Promise<Translator> => {
    if (!translator) {
      translator = await createTranslator(
        task.config.provider,
        key,
        signal,
        notice,
        observer,
      );
    }
    return translator;
  };

  try {
    store.update(id, { status: 'running', stage: '正在解析文件', error: '' });
    const source = await readFile(store.sourcePath(id));
    const doc = parseDocument(source, task.ext);
    store.update(id, { warnings: doc.warnings, total: doc.units.length });
    const notice = (stage: string): void => store.update(id, { stage });

    let wf = store.getWorkflowState(id);
    if (!wf) {
      store.saveWorkflowState(id, {
        phase: 'pre_reading',
        waitReason: '',
        resumeStage: 'pre_reading',
        planVersion: 0,
        candidatePlan: null,
        approvedPlan: null,
        reuseFingerprint: '',
        callLimit: task.config.callLimit ?? null,
        softTokenLimit: task.config.softTokenLimit ?? null,
      });
      wf = store.getWorkflowState(id)!;
    }

    // 1. EPUB classification (reusing persisted decisions)
    const decisions = store.decisions(id);
    if (task.config.classify && doc.candidates.length) {
      const clsStatus = await classifyEpubCandidates({
        store,
        id,
        wf,
        candidates: doc.candidates,
        decisions,
        signal,
        notice,
        ensureTranslator,
      });
      if (clsStatus === 'paused') {
        return;
      }
    }

    let units = doc.units.filter(
      (unit) => !unit.group || decisions.get(unit.group) !== 'skip',
    );
    const totalRawChars = doc.units.reduce((n, u) => n + u.text.length, 0);
    const coverage =
      totalRawChars > 0
        ? units.reduce((n, u) => n + u.text.length, 0) / totalRawChars
        : 0;
    if (!units.length || coverage < 0.5) {
      throw new Error(
        '分类后保留的正文不足 50%，为避免遗漏已停止。请关闭自动分类后新建任务',
      );
    }
    if (task.config.trial) {
      units = units.slice(0, 5);
    }
    store.update(id, { total: units.length });

    // 2. Bounded Pre-reading & Sample Preview -> HITL Gate
    if (!wf.approvedPlan) {
      await runPreReadAndSamplePhase({
        store,
        id,
        task,
        source,
        units,
        wf,
        signal,
        notice,
        ensureTranslator,
        setActiveStage: (phase) => {
          activeStage = phase;
        },
      });
      return;
    }

    // 3. Translating phase using frozen approvedPlan
    activeStage = 'translating';
    const approvedPlan = wf.approvedPlan;
    const effectiveConfig = applyPlanToConfig(task.config, approvedPlan);
    const results = store.results(id);
    const unitStates = store.unitStates(id);

    reuseApprovedSamplePreview({
      store,
      id,
      task,
      source,
      units,
      wf,
      approvedPlan,
      effectiveConfig,
      results,
      unitStates,
    });

    const isDoneUnit = (u: Unit): boolean => results.has(u.id);
    const progress = { done: units.filter(isDoneUnit).length };
    store.update(id, {
      total: units.length,
      done: progress.done,
      stage: '正在翻译',
    });

    // Rebuild recent context strictly in source order, excluding preserved/refused units.
    const history: HistoryEntry[] = task.config.context
      ? units
          .filter((u) => {
            if (!results.has(u.id)) {
              return false;
            }
            const st = unitStates.get(u.id);
            return (
              !st ||
              (st.disposition !== 'source_preserved' &&
                st.disposition !== 'skipped_refusal')
            );
          })
          .slice(-3)
          .map((u) => ({
            id: u.id,
            source: u.text,
            translation: results.get(u.id)!,
          }))
      : [];

    const chapterReviewEnabled = Boolean(
      task.config.chapterReview && !task.config.trial,
    );
    const reviewSession = createChapterReviewSession({
      store,
      id,
      task,
      wf,
      approvedPlan,
      effectiveConfig,
      chapterReviewEnabled,
      results,
      unitStates,
      history,
      signal,
      notice,
      ensureTranslator,
    });

    const translateMissing = (targetMissing: Unit[]) =>
      translateUnitList({
        store,
        id,
        key,
        task,
        wf,
        targetMissing,
        effectiveConfig,
        results,
        unitStates,
        history,
        progress,
        chapterReviewEnabled,
        getLatestChapterSummary: reviewSession.getLatestSummary,
        getActiveConfig: reviewSession.getActiveConfig,
        getActiveGlossary: reviewSession.getActiveGlossary,
        signal,
        notice,
        ensureTranslator,
      });

    if (!chapterReviewEnabled) {
      const missing = units.filter((u) => !isDoneUnit(u));
      if ((await translateMissing(missing)) === 'paused') {
        return;
      }
    } else {
      const chapters = groupUnitsIntoChapters(units, task.ext);
      for (const chapter of chapters) {
        const chapterMissing = chapter.units.filter((u) => !isDoneUnit(u));
        if ((await translateMissing(chapterMissing)) === 'paused') {
          return;
        }
        if ((await reviewSession.reviewChapter(chapter)) === 'paused') {
          return;
        }
      }
    }

    // 4. Rendering phase
    signal.throwIfAborted();
    store.saveWorkflowState(id, {
      ...wf,
      phase: 'rendering',
      waitReason: '',
      resumeStage: 'rendering',
    });
    notice('正在生成译本');
    const output = doc.render(
      results,
      task.config.bilingual,
      task.config.language,
    );
    await writeFile(store.outputPath(id) + '.tmp', output, { mode: 0o600 });
    await rename(store.outputPath(id) + '.tmp', store.outputPath(id));
    store.update(id, {
      status: 'completed',
      stage: task.config.trial ? '试译完成（前 5 个片段）' : '翻译完成',
      hasOutput: true,
      done: units.length,
    });
  } catch (error) {
    if (error instanceof LimitReachedError) {
      const currentWf = store.getWorkflowState(id);
      if (currentWf) {
        pauseForLimit(store, id, currentWf, activeStage, error.reason);
        return;
      }
    }
    store.update(id, {
      status: signal.aborted ? 'paused' : 'failed',
      stage: signal.aborted ? '已停止，可以继续翻译' : '翻译遇到问题',
      error: signal.aborted ? '' : safeError(error, [key]),
    });
  } finally {
    await translator?.close();
  }
}
