import { classifyCandidatesPrompt, translationPrompt } from '../engine.js';
import { parseJson, safeError } from '../providers.js';
import {
  detectRefusal,
  repairUnitPrompt,
  validateUnitTranslation,
} from '../qa.js';
import type { Store } from '../store.js';
import {
  SYSTEM,
  type Candidate,
  type GlossaryRule,
  type RunConfig,
  type Task,
  type Translator,
  type Unit,
  type UnitStateRecord,
  type WorkflowStateRecord,
} from '../types.js';
import {
  MalformedModelOutputError,
  askWithDetails,
  isLimitReached,
  parseBatchShape,
  pauseForLimit,
} from './common.js';

export interface HistoryEntry {
  id: string;
  source: string;
  translation: string;
}

export async function classifyEpubCandidates(params: {
  store: Store;
  id: string;
  wf: WorkflowStateRecord;
  candidates: Candidate[];
  decisions: Map<string, string>;
  signal: AbortSignal;
  notice: (stage: string) => void;
  ensureTranslator: (notice: (stage: string) => void) => Promise<Translator>;
}): Promise<'ok' | 'paused'> {
  const {
    store,
    id,
    wf,
    candidates,
    decisions,
    signal,
    notice,
    ensureTranslator,
  } = params;
  const unknown = candidates.filter((c) => !decisions.has(c.key));
  if (!unknown.length) {
    return 'ok';
  }
  notice('正在识别正文与出版信息');
  const tr = await ensureTranslator(notice);
  for (let i = 0; i < unknown.length; i += 20) {
    signal.throwIfAborted();
    const lim = isLimitReached(store, id, wf);
    if (lim.reached) {
      pauseForLimit(store, id, wf, 'pre_reading', lim.reason);
      return 'paused';
    }
    const batch = unknown.slice(i, i + 20);
    const prompt = classifyCandidatesPrompt(batch);
    const response = parseJson(
      await tr.ask(prompt, SYSTEM, {
        purpose: 'classify',
        unit: batch.map((c) => c.key).join(','),
      }),
    ) as { decisions?: { key: string; action: string }[] };
    if (
      !Array.isArray(response.decisions) ||
      response.decisions.length !== batch.length ||
      new Set(response.decisions.map((d) => d.key)).size !== batch.length
    ) {
      throw new Error('EPUB 分类结果不完整，请重试或关闭自动分类');
    }
    for (const decision of response.decisions) {
      if (
        !batch.some((c) => c.key === decision.key) ||
        !['skip', 'translate'].includes(decision.action)
      ) {
        throw new Error('EPUB 分类结果无效');
      }
      decisions.set(decision.key, decision.action);
      store.saveDecision(id, decision.key, decision.action);
    }
  }
  return 'ok';
}

export async function translateUnitList(params: {
  store: Store;
  id: string;
  key: string;
  task: Task;
  wf: WorkflowStateRecord;
  targetMissing: Unit[];
  effectiveConfig: RunConfig;
  results: Map<string, string>;
  unitStates: Map<string, UnitStateRecord>;
  history: HistoryEntry[];
  progress: { done: number };
  chapterReviewEnabled: boolean;
  getLatestChapterSummary: () => string;
  getActiveConfig: () => RunConfig;
  getActiveGlossary: () => GlossaryRule[];
  signal: AbortSignal;
  notice: (stage: string) => void;
  ensureTranslator: (notice: (stage: string) => void) => Promise<Translator>;
}): Promise<'ok' | 'paused'> {
  const {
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
    getLatestChapterSummary,
    getActiveConfig,
    getActiveGlossary,
    signal,
    notice,
    ensureTranslator,
  } = params;

  if (!targetMissing.length) {
    return 'ok';
  }

  const commitUnit = (
    unit: Unit,
    finalText: string,
    disposition: 'translated' | 'source_preserved' | 'skipped_refusal',
    repairUsed: number,
    reason: string,
    warnings: string[],
  ) => {
    store.db.exec('BEGIN IMMEDIATE');
    try {
      store.saveResult(id, unit.id, unit.text, finalText);
      store.saveUnitState(id, unit.id, {
        disposition,
        repairUsed,
        reason,
        warnings,
      });
      store.update(id, { done: progress.done + 1 });
      store.db.exec('COMMIT');
    } catch (error) {
      store.db.exec('ROLLBACK');
      throw error;
    }
    results.set(unit.id, finalText);
    unitStates.set(unit.id, {
      task: id,
      unit: unit.id,
      disposition,
      repairUsed,
      reason,
      warnings,
      updatedAt: new Date().toISOString(),
    });
    progress.done++;
    if (task.config.context && disposition === 'translated') {
      history.push({
        id: unit.id,
        source: unit.text,
        translation: finalText,
      });
      if (history.length > 3) {
        history.shift();
      }
    }
  };

  const tr = await ensureTranslator(notice);
  for (let i = 0; i < targetMissing.length;) {
    signal.throwIfAborted();
    const currentWf = store.getWorkflowState(id) ?? wf;
    const lim = isLimitReached(store, id, currentWf);
    if (lim.reached) {
      pauseForLimit(store, id, currentWf, 'translating', lim.reason);
      return 'paused';
    }
    const batch: Unit[] = [];
    let chars = 0;
    while (
      i < targetMissing.length &&
      batch.length < 6 &&
      (!batch.length || chars + targetMissing[i].text.length < 5000)
    ) {
      const unit = targetMissing[i++];
      batch.push(unit);
      chars += unit.text.length;
    }
    notice(`正在翻译 · ${batch[0].label}`);
    const activeConfig = getActiveConfig();
    type BatchOutcome =
      | { kind: 'candidate'; text: string }
      | { kind: 'refusal'; reason: string }
      | { kind: 'error'; reason: string };
    const outcomes = new Map<string, BatchOutcome>();
    const chapterSummary = chapterReviewEnabled
      ? getLatestChapterSummary()
      : undefined;
    const batchRes = await askWithDetails(
      tr,
      translationPrompt(batch, activeConfig, history, chapterSummary),
      SYSTEM,
      { purpose: 'translate', unit: batch.map((u) => u.id).join(',') },
    );
    const batchRefusal = detectRefusal(batchRes.finishReason, batchRes.text);
    if (batchRefusal) {
      for (const u of batch) {
        outcomes.set(u.id, { kind: 'refusal', reason: batchRefusal });
      }
    } else {
      try {
        const mapped = parseBatchShape(batchRes.text, batch);
        for (const u of batch) {
          const txt = mapped.get(u.id)!;
          const unitRefusal = detectRefusal('stop', txt);
          if (unitRefusal) {
            outcomes.set(u.id, { kind: 'refusal', reason: unitRefusal });
          } else {
            outcomes.set(u.id, { kind: 'candidate', text: txt });
          }
        }
      } catch (err) {
        if (!(err instanceof MalformedModelOutputError)) {
          throw err;
        }
        if (batch.length === 1) {
          outcomes.set(batch[0].id, {
            kind: 'error',
            reason: safeError(err, [key]),
          });
        }
      }
    }

    if (outcomes.size !== batch.length) {
      for (const unit of batch) {
        signal.throwIfAborted();
        try {
          const singleRes = await askWithDetails(
            tr,
            translationPrompt([unit], activeConfig, history, chapterSummary),
            SYSTEM,
            { purpose: 'translate', unit: unit.id },
          );
          const singleRefusal = detectRefusal(
            singleRes.finishReason,
            singleRes.text,
          );
          if (singleRefusal) {
            outcomes.set(unit.id, {
              kind: 'refusal',
              reason: singleRefusal,
            });
          } else {
            const mapped = parseBatchShape(singleRes.text, [unit]);
            const txt = mapped.get(unit.id)!;
            const unitRefusal = detectRefusal('stop', txt);
            if (unitRefusal) {
              outcomes.set(unit.id, {
                kind: 'refusal',
                reason: unitRefusal,
              });
            } else {
              outcomes.set(unit.id, { kind: 'candidate', text: txt });
            }
          }
        } catch (err) {
          if (!(err instanceof MalformedModelOutputError)) {
            throw err;
          }
          outcomes.set(unit.id, {
            kind: 'error',
            reason: safeError(err, [key]),
          });
        }
      }
    }

    for (const unit of batch) {
      signal.throwIfAborted();
      const outcome = outcomes.get(unit.id)!;
      const repairUsedBefore = unitStates.get(unit.id)?.repairUsed ?? 0;
      if (outcome.kind === 'refusal') {
        commitUnit(
          unit,
          unit.text,
          'skipped_refusal',
          repairUsedBefore,
          outcome.reason,
          [],
        );
        continue;
      }
      if (outcome.kind === 'error') {
        commitUnit(
          unit,
          unit.text,
          'source_preserved',
          repairUsedBefore,
          outcome.reason,
          [],
        );
        continue;
      }
      const qa = validateUnitTranslation({
        source: unit.text,
        translation: outcome.text,
        targetLanguage: effectiveConfig.language,
        ext: task.ext,
        glossary: getActiveGlossary(),
      });
      if (qa.hardErrors.length === 0) {
        commitUnit(
          unit,
          outcome.text,
          'translated',
          repairUsedBefore,
          '',
          qa.warnings,
        );
        continue;
      }
      if (repairUsedBefore >= 1) {
        commitUnit(
          unit,
          unit.text,
          'source_preserved',
          repairUsedBefore,
          qa.hardErrors.join('；'),
          qa.warnings,
        );
        continue;
      }
      const wfBeforeRepair = store.getWorkflowState(id) ?? wf;
      const limBeforeRepair = isLimitReached(store, id, wfBeforeRepair);
      if (limBeforeRepair.reached) {
        pauseForLimit(
          store,
          id,
          wfBeforeRepair,
          'translating',
          limBeforeRepair.reason,
        );
        return 'paused';
      }
      const pendingReason = '修复中：' + qa.hardErrors.join('；');
      store.saveUnitState(id, unit.id, {
        disposition: 'source_preserved',
        repairUsed: 1,
        reason: pendingReason,
        warnings: qa.warnings,
      });
      unitStates.set(unit.id, {
        task: id,
        unit: unit.id,
        disposition: 'source_preserved',
        repairUsed: 1,
        reason: pendingReason,
        warnings: qa.warnings,
        updatedAt: new Date().toISOString(),
      });
      let repairOutcome: {
        finalText: string;
        disposition: 'translated' | 'source_preserved' | 'skipped_refusal';
        reason: string;
        warnings: string[];
      };
      try {
        const repRes = await askWithDetails(
          tr,
          repairUnitPrompt(unit, outcome.text, qa.hardErrors, activeConfig),
          SYSTEM,
          { purpose: 'repair', unit: unit.id },
        );
        const repRefusal = detectRefusal(repRes.finishReason, repRes.text);
        if (repRefusal) {
          repairOutcome = {
            finalText: unit.text,
            disposition: 'skipped_refusal',
            reason: repRefusal,
            warnings: [],
          };
        } else {
          const repMapped = parseBatchShape(repRes.text, [unit]);
          const repText = repMapped.get(unit.id)!;
          const repTextRefusal = detectRefusal('stop', repText);
          if (repTextRefusal) {
            repairOutcome = {
              finalText: unit.text,
              disposition: 'skipped_refusal',
              reason: repTextRefusal,
              warnings: [],
            };
          } else {
            const repQa = validateUnitTranslation({
              source: unit.text,
              translation: repText,
              targetLanguage: effectiveConfig.language,
              ext: task.ext,
              glossary: getActiveGlossary(),
            });
            if (repQa.hardErrors.length === 0) {
              repairOutcome = {
                finalText: repText,
                disposition: 'translated',
                reason: '',
                warnings: repQa.warnings,
              };
            } else {
              repairOutcome = {
                finalText: unit.text,
                disposition: 'source_preserved',
                reason: repQa.hardErrors.join('；'),
                warnings: repQa.warnings,
              };
            }
          }
        }
      } catch (err) {
        if (!(err instanceof MalformedModelOutputError)) {
          throw err;
        }
        repairOutcome = {
          finalText: unit.text,
          disposition: 'source_preserved',
          reason: safeError(err, [key]),
          warnings: qa.warnings,
        };
      }
      commitUnit(
        unit,
        repairOutcome.finalText,
        repairOutcome.disposition,
        1,
        repairOutcome.reason,
        repairOutcome.warnings,
      );
    }
  }
  return 'ok';
}
