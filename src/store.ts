import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, chmodSync } from 'node:fs';
import path from 'node:path';
import type { RunConfig, Task, TaskStatus } from './types.js';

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
    if (version.user_version > 1)
      throw new Error('任务库来自较新版本，请升级 BBM Studio');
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
    CREATE TABLE IF NOT EXISTS settings (id INTEGER PRIMARY KEY CHECK(id=1), value TEXT NOT NULL);
    PRAGMA user_version=1;`);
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
    if (!row) return undefined;
    const config: RunConfig = JSON.parse(row.config);
    const preview = this.db
      .prepare(
        'SELECT source, translation FROM results WHERE task=? ORDER BY rowid LIMIT ?',
      )
      .all(id, config.trial ? 5 : 4) as unknown as Task['preview'];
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
    if (!fields.length) return;
    const allowed = [
      'stage',
      'status',
      'total',
      'done',
      'error',
      'warnings',
      'hasOutput',
    ];
    if (fields.some(([key]) => !allowed.includes(key)))
      throw new Error('不支持的任务更新字段');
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
    this.db
      .prepare(
        "UPDATE tasks SET status='paused', stage='应用已重启，可以继续翻译', updatedAt=? WHERE status IN ('running','queued')",
      )
      .run(new Date().toISOString());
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
    if (!/^[a-f\d-]{36}$/.test(id)) throw new Error('任务 ID 无效');
    return path.join(this.dir, id);
  }
  sourcePath(id: string): string {
    return path.join(this.taskDir(id), 'source');
  }
  outputPath(id: string): string {
    return path.join(this.taskDir(id), 'output');
  }
}
export function terminal(status: TaskStatus): boolean {
  return ['paused', 'failed', 'completed'].includes(status);
}
