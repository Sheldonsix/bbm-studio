import { parseJson } from '../providers.js';
import type { Store } from '../store.js';
import type {
  CallPurpose,
  Translator,
  Unit,
  WorkflowPhase,
  WorkflowStateRecord,
} from '../types.js';

export const PARSER_VERSION = '1';
export const PROMPT_VERSION = 'workflow-v1';
export const PRE_READ_MAX_CHARS = 6000;
export const SAMPLE_UNIT_LIMIT = 3;
export const MAX_GLOSSARY_RULES = 50;
export const MAX_STYLE_NOTES = 12;

export class LimitReachedError extends Error {
  constructor(public readonly reason: string) {
    super(reason);
    this.name = 'LimitReachedError';
  }
}

export class MalformedModelOutputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MalformedModelOutputError';
  }
}

export class WorkflowConflictError extends Error {
  statusCode = 409;
  constructor(message: string) {
    super(message);
    this.name = 'WorkflowConflictError';
  }
}

export async function askWithDetails(
  tr: Translator,
  prompt: string,
  system: string,
  meta: { purpose: CallPurpose; unit?: string },
): Promise<{ text: string; finishReason?: string }> {
  if (tr.askDetailed) {
    const res = await tr.askDetailed(prompt, system, meta);
    return { text: res.text, finishReason: res.finishReason };
  }
  const text = await tr.ask(prompt, system, meta);
  return { text, finishReason: 'stop' };
}

export function parseBatchShape(
  rawText: string,
  units: Unit[],
): Map<string, string> {
  let parsed: { translations?: unknown };
  try {
    parsed = parseJson(rawText) as { translations?: unknown };
  } catch (err) {
    throw new MalformedModelOutputError(
      err instanceof Error ? err.message : '模型返回的 JSON 无法解析',
    );
  }
  const entries = parsed?.translations;
  if (!Array.isArray(entries) || entries.length !== units.length) {
    throw new MalformedModelOutputError('模型返回的片段数量不匹配');
  }
  const result = new Map<string, string>();
  for (const entry of entries) {
    const unit = units.find((u) => u.id === (entry as any)?.id);
    if (
      !unit ||
      result.has(unit.id) ||
      typeof (entry as any)?.text !== 'string' ||
      !(entry as any).text.trim()
    ) {
      throw new MalformedModelOutputError('模型返回的片段 ID 或译文无效');
    }
    result.set(unit.id, (entry as any).text.trim());
  }
  return result;
}

export function assertValidStructure(
  ext: string,
  values: Iterable<string>,
): void {
  if (![`.srt`, `.md`, `.markdown`].includes(ext)) {
    return;
  }
  for (const value of values) {
    if (
      value.includes(String.fromCharCode(10)) ||
      value.includes(String.fromCharCode(13))
    ) {
      throw new Error(`模型添加了原文没有的换行，已停止以保护文档结构，请重试`);
    }
  }
}

export function isLimitReached(
  store: Store,
  taskId: string,
  wf: WorkflowStateRecord,
): { reached: boolean; reason: string } {
  const summary = store.summarizeModelCalls(taskId);
  if (wf.callLimit !== null && summary.totalCalls >= wf.callLimit) {
    return {
      reached: true,
      reason: `已达到调用上限（${summary.totalCalls}/${wf.callLimit} 次），请调高限额后继续`,
    };
  }
  const totalTokens =
    summary.reportedInputTokens +
    summary.reportedOutputTokens +
    summary.estimatedInputTokens +
    summary.estimatedOutputTokens;
  if (wf.softTokenLimit !== null && totalTokens >= wf.softTokenLimit) {
    return {
      reached: true,
      reason: `已达到软用量阈值（约 ${totalTokens}/${wf.softTokenLimit} tokens），请调高阈值后继续`,
    };
  }
  return { reached: false, reason: '' };
}

export function pauseForLimit(
  store: Store,
  taskId: string,
  wf: WorkflowStateRecord,
  phase: WorkflowPhase,
  message: string,
): void {
  store.db.exec('BEGIN IMMEDIATE');
  try {
    store.saveWorkflowState(taskId, {
      ...wf,
      phase,
      waitReason: 'limit_reached',
      resumeStage: phase,
    });
    store.update(taskId, {
      status: 'waiting_for_user',
      stage: message,
      error: '',
    });
    store.db.exec('COMMIT');
  } catch (error) {
    store.db.exec('ROLLBACK');
    throw error;
  }
}
