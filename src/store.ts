import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, chmodSync } from 'node:fs';
import path from 'node:path';
import type {
  CallFinishEvent,
  CallStartEvent,
  CallSummary,
  ChapterReviewIssue,
  ChapterReviewRecord,
  ChapterReviewStatus,
  ChapterWindowSummary,
  GlossaryRule,
  ModelCallRecord,
  RunConfig,
  Task,
  UnitDisposition,
  UnitStateRecord,
  WaitReason,
  WorkflowPhase,
  WorkflowPlan,
  WorkflowStateRecord,
} from './types.js';

const SCHEMA_VERSION = 3;

export class Store {
  db: DatabaseSync;
  constructor(readonly dir: string) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    this.db = new DatabaseSync(path.join(dir, 'studio.sqlite'));
    this.db.exec(
      'PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;',
    );
    const version = this.db.prepare('PRAGMA user_version').get() as {
      user_version: number;
    };
    if (version.user_version > SCHEMA_VERSION) {
      throw new Error('任务库来自较新版本，请升级 BBM Studio');
    }
    if (version.user_version < SCHEMA_VERSION) {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        if (version.user_version < 1) {
          this.db.exec(`CREATE TABLE IF NOT EXISTS tasks (
            id TEXT PRIMARY KEY, name TEXT NOT NULL, ext TEXT NOT NULL, config TEXT NOT NULL,
            status TEXT NOT NULL, stage TEXT NOT NULL, total INTEGER NOT NULL DEFAULT 0,
            done INTEGER NOT NULL DEFAULT 0, error TEXT NOT NULL DEFAULT '',
            warnings TEXT NOT NULL DEFAULT '[]', hasOutput INTEGER NOT NULL DEFAULT 0,
            createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS results (
            task TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
            unit TEXT NOT NULL, source TEXT NOT NULL, translation TEXT NOT NULL,
            PRIMARY KEY(task, unit)
          );
          CREATE TABLE IF NOT EXISTS decisions (
            task TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
            signature TEXT NOT NULL, action TEXT NOT NULL, PRIMARY KEY(task, signature)
          );
          CREATE TABLE IF NOT EXISTS settings (id INTEGER PRIMARY KEY CHECK(id=1), value TEXT NOT NULL);`);
        }
        if (version.user_version < 2) {
          this.db.exec(`CREATE TABLE IF NOT EXISTS workflow_state (
            task TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
            phase TEXT NOT NULL DEFAULT 'pre_reading',
            wait_reason TEXT NOT NULL DEFAULT '',
            resume_stage TEXT NOT NULL DEFAULT 'pre_reading',
            plan_version INTEGER NOT NULL DEFAULT 0,
            candidate_plan_json TEXT,
            approved_plan_json TEXT,
            reuse_fingerprint TEXT NOT NULL DEFAULT '',
            call_limit INTEGER,
            soft_token_limit INTEGER,
            updated_at TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS model_calls (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            task TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
            unit TEXT NOT NULL DEFAULT '',
            purpose TEXT NOT NULL,
            attempt INTEGER NOT NULL DEFAULT 1,
            provider TEXT NOT NULL,
            model TEXT NOT NULL DEFAULT '',
            status TEXT NOT NULL,
            latency_ms INTEGER NOT NULL DEFAULT 0,
            input_tokens INTEGER,
            output_tokens INTEGER,
            usage_source TEXT NOT NULL DEFAULT 'unknown',
            estimator_version TEXT NOT NULL DEFAULT '',
            finish_reason TEXT NOT NULL DEFAULT '',
            error_code TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_model_calls_task ON model_calls(task, id);
          CREATE TABLE IF NOT EXISTS unit_states (
            task TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
            unit TEXT NOT NULL,
            disposition TEXT NOT NULL DEFAULT 'translated',
            repair_used INTEGER NOT NULL DEFAULT 0,
            reason TEXT NOT NULL DEFAULT '',
            warnings_json TEXT NOT NULL DEFAULT '[]',
            updated_at TEXT NOT NULL,
            PRIMARY KEY(task, unit)
          );`);
        }

        if (version.user_version < 3) {
          this.db.exec(`CREATE TABLE IF NOT EXISTS chapter_reviews (
            task TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
            chapter_key TEXT NOT NULL,
            chapter_label TEXT NOT NULL DEFAULT '',
            status TEXT NOT NULL DEFAULT 'ok',
            summary TEXT NOT NULL DEFAULT '',
            window_summaries_json TEXT NOT NULL DEFAULT '[]',
            new_terms_json TEXT NOT NULL DEFAULT '[]',
            issues_json TEXT NOT NULL DEFAULT '[]',
            fixes_applied INTEGER NOT NULL DEFAULT 0,
            fixes_rejected INTEGER NOT NULL DEFAULT 0,
            reviewed_unit_ids_json TEXT NOT NULL DEFAULT '[]',
            updated_at TEXT NOT NULL,
            PRIMARY KEY(task, chapter_key)
          );`);
        }
        this.db.exec(`PRAGMA user_version=${SCHEMA_VERSION};`);
        this.db.exec('COMMIT');
      } catch (error) {
        this.db.exec('ROLLBACK');
        throw error;
      }
    }
  }
  close(): void {
    this.db.close();
  }
  create(id: string, name: string, ext: string, config: RunConfig): Task {
    const now = new Date().toISOString();
    this.db
      .prepare(
        'INSERT INTO tasks(id,name,ext,config,status,stage,createdAt,updatedAt) VALUES(?,?,?,?,?,?,?,?)',
      )
      .run(
        id,
        name,
        ext,
        JSON.stringify(config),
        'queued',
        '等待翻译',
        now,
        now,
      );
    return this.get(id)!;
  }
  get(id: string): Task | undefined {
    const row = this.db
      .prepare('SELECT * FROM tasks WHERE id=?')
      .get(id) as any;
    if (!row) {
      return undefined;
    }
    const config: RunConfig = JSON.parse(row.config);
    const preview = this.db
      .prepare(
        'SELECT source, translation FROM results WHERE task=? ORDER BY rowid LIMIT ?',
      )
      .all(id, config.trial ? 5 : 4) as unknown as Task['preview'];
    const wf = this.getWorkflowState(id);
    const preserved = (
      this.db
        .prepare(
          "SELECT COUNT(*) AS count FROM unit_states u JOIN results r ON r.task = u.task AND r.unit = u.unit WHERE u.task=? AND u.disposition IN ('source_preserved','skipped_refusal')",
        )
        .get(id) as { count: number }
    ).count;
    const callSummary = this.summarizeModelCalls(id);
    return {
      ...row,
      config,
      warnings: JSON.parse(row.warnings),
      hasOutput: Boolean(row.hasOutput),
      preview: config.trial
        ? preview
        : preview.map((p) => ({
            source: p.source.slice(0, 1200),
            translation: p.translation.slice(0, 1200),
          })),
      ...(wf ? { waitReason: wf.waitReason, planVersion: wf.planVersion } : {}),
      ...(preserved > 0 ? { sourcePreservedCount: preserved } : {}),
      ...(callSummary.totalCalls > 0 ? { callSummary } : {}),
    };
  }
  list(): Task[] {
    return (
      this.db.prepare('SELECT id FROM tasks ORDER BY createdAt DESC').all() as {
        id: string;
      }[]
    ).map((row) => this.get(row.id)!);
  }
  update(
    id: string,
    changes: Partial<
      Pick<
        Task,
        | 'stage'
        | 'status'
        | 'total'
        | 'done'
        | 'error'
        | 'warnings'
        | 'hasOutput'
      >
    >,
  ): void {
    const fields = Object.entries(changes);
    if (!fields.length) {
      return;
    }
    const allowed = [
      'stage',
      'status',
      'total',
      'done',
      'error',
      'warnings',
      'hasOutput',
    ];
    if (fields.some(([key]) => !allowed.includes(key))) {
      throw new Error('不支持的任务更新字段');
    }
    this.db
      .prepare(
        `UPDATE tasks SET ${fields.map(([key]) => `${key}=?`).join(',')}, updatedAt=? WHERE id=?`,
      )
      .run(
        ...fields.map(([key, value]) =>
          key === 'warnings'
            ? JSON.stringify(value)
            : typeof value === 'boolean'
              ? Number(value)
              : (value as string | number),
        ),
        new Date().toISOString(),
        id,
      );
  }
  recover(): void {
    const now = new Date().toISOString();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare(
          "UPDATE tasks SET status='paused', stage='应用已重启，可以继续翻译', updatedAt=? WHERE status IN ('running','queued')",
        )
        .run(now);
      this.db
        .prepare(
          "UPDATE model_calls SET status='unknown', usage_source='unknown', error_code='interrupted', updated_at=? WHERE status='pending'",
        )
        .run(now);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  results(id: string): Map<string, string> {
    const rows = this.db
      .prepare('SELECT unit, translation FROM results WHERE task=?')
      .all(id) as { unit: string; translation: string }[];
    return new Map(rows.map((row) => [row.unit, row.translation]));
  }
  saveResult(
    id: string,
    unit: string,
    source: string,
    translation: string,
  ): void {
    this.db
      .prepare(
        'INSERT INTO results(task,unit,source,translation) VALUES(?,?,?,?) ON CONFLICT(task,unit) DO UPDATE SET translation=excluded.translation',
      )
      .run(id, unit, source, translation);
  }
  decisions(id: string): Map<string, string> {
    return new Map(
      (
        this.db
          .prepare('SELECT signature,action FROM decisions WHERE task=?')
          .all(id) as { signature: string; action: string }[]
      ).map((row) => [row.signature, row.action]),
    );
  }
  saveDecision(id: string, signature: string, action: string): void {
    this.db
      .prepare(
        'INSERT INTO decisions VALUES(?,?,?) ON CONFLICT(task,signature) DO UPDATE SET action=excluded.action',
      )
      .run(id, signature, action);
  }
  getWorkflowState(id: string): WorkflowStateRecord | undefined {
    const row = this.db
      .prepare('SELECT * FROM workflow_state WHERE task=?')
      .get(id) as any;
    if (!row) {
      return undefined;
    }
    return {
      task: row.task,
      phase: row.phase as WorkflowPhase,
      waitReason: row.wait_reason as WaitReason,
      resumeStage: row.resume_stage as WorkflowPhase,
      planVersion: Number(row.plan_version),
      candidatePlan: row.candidate_plan_json
        ? (JSON.parse(row.candidate_plan_json) as WorkflowPlan)
        : null,
      approvedPlan: row.approved_plan_json
        ? (JSON.parse(row.approved_plan_json) as WorkflowPlan)
        : null,
      reuseFingerprint: row.reuse_fingerprint,
      callLimit: row.call_limit === null ? null : Number(row.call_limit),
      softTokenLimit:
        row.soft_token_limit === null ? null : Number(row.soft_token_limit),
      updatedAt: row.updated_at,
    };
  }
  saveWorkflowState(
    id: string,
    state: Omit<WorkflowStateRecord, 'task' | 'updatedAt'>,
  ): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO workflow_state(
          task, phase, wait_reason, resume_stage, plan_version,
          candidate_plan_json, approved_plan_json, reuse_fingerprint,
          call_limit, soft_token_limit, updated_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(task) DO UPDATE SET
          phase=excluded.phase,
          wait_reason=excluded.wait_reason,
          resume_stage=excluded.resume_stage,
          plan_version=excluded.plan_version,
          candidate_plan_json=excluded.candidate_plan_json,
          approved_plan_json=excluded.approved_plan_json,
          reuse_fingerprint=excluded.reuse_fingerprint,
          call_limit=excluded.call_limit,
          soft_token_limit=excluded.soft_token_limit,
          updated_at=excluded.updated_at`,
      )
      .run(
        id,
        state.phase,
        state.waitReason,
        state.resumeStage,
        state.planVersion,
        state.candidatePlan ? JSON.stringify(state.candidatePlan) : null,
        state.approvedPlan ? JSON.stringify(state.approvedPlan) : null,
        state.reuseFingerprint,
        state.callLimit,
        state.softTokenLimit,
        now,
      );
  }
  startModelCall(task: string, event: CallStartEvent): number {
    const now = new Date().toISOString();
    const info = this.db
      .prepare(
        `INSERT INTO model_calls(
          task, unit, purpose, attempt, provider, model, status,
          latency_ms, input_tokens, output_tokens, usage_source,
          estimator_version, finish_reason, error_code, created_at, updated_at
        ) VALUES(?,?,?,?,?,?, 'pending', 0, ?, NULL, 'estimated', '', '', '', ?, ?)`,
      )
      .run(
        task,
        event.unit,
        event.purpose,
        event.attempt,
        event.provider,
        event.model,
        event.estimatedInputTokens,
        now,
        now,
      );
    return Number(info.lastInsertRowid);
  }
  finishModelCall(callId: number, event: CallFinishEvent): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE model_calls SET
          status=?, latency_ms=?, input_tokens=?, output_tokens=?,
          usage_source=?, estimator_version=?,
          model=COALESCE(NULLIF(?, ''), model),
          finish_reason=?, error_code=?, updated_at=?
        WHERE id=?`,
      )
      .run(
        event.status,
        event.latencyMs,
        event.inputTokens,
        event.outputTokens,
        event.usageSource,
        event.estimatorVersion ?? '',
        event.model ?? '',
        event.finishReason,
        event.errorCode,
        now,
        callId,
      );
  }
  listModelCalls(task: string): ModelCallRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM model_calls WHERE task=? ORDER BY id ASC')
      .all(task) as any[];
    return rows.map((row) => ({
      id: Number(row.id),
      task: row.task,
      unit: row.unit,
      purpose: row.purpose,
      attempt: Number(row.attempt),
      provider: row.provider,
      model: row.model,
      status: row.status,
      latencyMs: Number(row.latency_ms),
      inputTokens: row.input_tokens === null ? null : Number(row.input_tokens),
      outputTokens:
        row.output_tokens === null ? null : Number(row.output_tokens),
      usageSource: row.usage_source,
      estimatorVersion: row.estimator_version || '',
      finishReason: row.finish_reason,
      errorCode: row.error_code,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));
  }
  summarizeModelCalls(task: string): CallSummary {
    const calls = this.listModelCalls(task);
    const summary: CallSummary = {
      totalCalls: calls.length,
      okCalls: 0,
      errorCalls: 0,
      unknownCalls: 0,
      pendingCalls: 0,
      reportedInputTokens: 0,
      reportedOutputTokens: 0,
      estimatedInputTokens: 0,
      estimatedOutputTokens: 0,
      partialUsageCalls: 0,
      unknownUsageCalls: 0,
      totalLatencyMs: 0,
      byPurpose: {},
    };
    for (const c of calls) {
      if (c.status === 'ok') {
        summary.okCalls++;
      } else if (c.status === 'error') {
        summary.errorCalls++;
      } else if (c.status === 'unknown') {
        summary.unknownCalls++;
      } else {
        summary.pendingCalls++;
      }
      summary.totalLatencyMs += c.latencyMs;
      summary.byPurpose[c.purpose] = (summary.byPurpose[c.purpose] || 0) + 1;
      if (c.usageSource === 'reported') {
        summary.reportedInputTokens += c.inputTokens ?? 0;
        summary.reportedOutputTokens += c.outputTokens ?? 0;
      } else if (c.usageSource === 'partial') {
        summary.partialUsageCalls++;
        summary.estimatedInputTokens += c.inputTokens ?? 0;
        summary.estimatedOutputTokens += c.outputTokens ?? 0;
      } else if (c.usageSource === 'estimated') {
        summary.estimatedInputTokens += c.inputTokens ?? 0;
        summary.estimatedOutputTokens += c.outputTokens ?? 0;
      } else {
        summary.unknownUsageCalls++;
      }
    }
    return summary;
  }
  unitStates(task: string): Map<string, UnitStateRecord> {
    const rows = this.db
      .prepare('SELECT * FROM unit_states WHERE task=?')
      .all(task) as any[];
    return new Map(
      rows.map((row) => [
        row.unit,
        {
          task: row.task,
          unit: row.unit,
          disposition: row.disposition as UnitDisposition,
          repairUsed: Number(row.repair_used),
          reason: row.reason,
          warnings: JSON.parse(row.warnings_json),
          updatedAt: row.updated_at,
        },
      ]),
    );
  }
  saveUnitState(
    task: string,
    unit: string,
    state: {
      disposition: UnitDisposition;
      repairUsed: number;
      reason?: string;
      warnings?: string[];
    },
  ): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO unit_states(task, unit, disposition, repair_used, reason, warnings_json, updated_at)
        VALUES(?,?,?,?,?,?,?)
        ON CONFLICT(task, unit) DO UPDATE SET
          disposition=excluded.disposition,
          repair_used=excluded.repair_used,
          reason=excluded.reason,
          warnings_json=excluded.warnings_json,
          updated_at=excluded.updated_at`,
      )
      .run(
        task,
        unit,
        state.disposition,
        state.repairUsed,
        state.reason || '',
        JSON.stringify(state.warnings || []),
        now,
      );
  }

  listChapterReviews(task: string): ChapterReviewRecord[] {
    const rows = this.db
      .prepare(
        'SELECT task, chapter_key, chapter_label, status, summary, window_summaries_json, new_terms_json, issues_json, fixes_applied, fixes_rejected, reviewed_unit_ids_json, updated_at FROM chapter_reviews WHERE task=? ORDER BY rowid ASC',
      )
      .all(task) as any[];
    return rows.map((row) => ({
      task: row.task,
      chapterKey: row.chapter_key,
      chapterLabel: row.chapter_label,
      status: row.status as ChapterReviewStatus,
      summary: row.summary,
      windowSummaries: (
        JSON.parse(row.window_summaries_json || '[]') as unknown[]
      ).filter(
        (x): x is ChapterWindowSummary =>
          Boolean(x) &&
          typeof x === 'object' &&
          typeof (x as any).firstUnitId === 'string' &&
          typeof (x as any).summary === 'string',
      ),
      newTerms: JSON.parse(row.new_terms_json || '[]') as GlossaryRule[],
      issues: JSON.parse(row.issues_json || '[]') as ChapterReviewIssue[],
      fixesApplied: Number(row.fixes_applied || 0),
      fixesRejected: Number(row.fixes_rejected || 0),
      reviewedUnitIds: (
        JSON.parse(row.reviewed_unit_ids_json || '[]') as unknown[]
      ).filter((x): x is string => typeof x === 'string'),
      updatedAt: row.updated_at,
    }));
  }
  saveChapterReview(
    task: string,
    record: {
      chapterKey: string;
      chapterLabel: string;
      status: ChapterReviewStatus;
      summary?: string;
      windowSummaries?: ChapterWindowSummary[];
      newTerms?: GlossaryRule[];
      issues?: ChapterReviewIssue[];
      fixesApplied?: number;
      fixesRejected?: number;
      reviewedUnitIds?: string[];
    },
  ): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO chapter_reviews(task, chapter_key, chapter_label, status, summary, window_summaries_json, new_terms_json, issues_json, fixes_applied, fixes_rejected, reviewed_unit_ids_json, updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(task, chapter_key) DO UPDATE SET
          chapter_label=excluded.chapter_label,
          status=excluded.status,
          summary=excluded.summary,
          window_summaries_json=excluded.window_summaries_json,
          new_terms_json=excluded.new_terms_json,
          issues_json=excluded.issues_json,
          fixes_applied=excluded.fixes_applied,
          fixes_rejected=excluded.fixes_rejected,
          reviewed_unit_ids_json=excluded.reviewed_unit_ids_json,
          updated_at=excluded.updated_at`,
      )
      .run(
        task,
        record.chapterKey,
        record.chapterLabel || '',
        record.status,
        record.summary || '',
        JSON.stringify(record.windowSummaries || []),
        JSON.stringify(record.newTerms || []),
        JSON.stringify(record.issues || []),
        record.fixesApplied ?? 0,
        record.fixesRejected ?? 0,
        JSON.stringify(record.reviewedUnitIds || []),
        now,
      );
  }
  settings(): unknown {
    const row = this.db
      .prepare('SELECT value FROM settings WHERE id=1')
      .get() as { value: string } | undefined;
    return row ? JSON.parse(row.value) : null;
  }
  saveSettings(value: unknown): void {
    this.db
      .prepare(
        'INSERT INTO settings VALUES(1,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value',
      )
      .run(JSON.stringify(value));
  }
  remove(id: string): void {
    this.db.prepare('DELETE FROM tasks WHERE id=?').run(id);
  }
  taskDir(id: string): string {
    if (!/^[a-f\d-]{36}$/.test(id)) {
      throw new Error('任务 ID 无效');
    }
    return path.join(this.dir, id);
  }
  sourcePath(id: string): string {
    return path.join(this.taskDir(id), 'source');
  }
  outputPath(id: string): string {
    return path.join(this.taskDir(id), 'output');
  }
}
