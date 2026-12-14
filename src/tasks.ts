import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { Store } from './store.js';

export class TaskManager {
  private active?: { id: string; child: ChildProcess };
  private keys = new Map<string, string>();
  private closing = false;
  constructor(private store: Store) {}
  enqueue(id: string, key: string): void {
    if (this.closing) {
      throw new Error('程序正在退出');
    }
    const task = this.store.get(id);
    if (!task) {
      throw new Error('任务不存在');
    }
    if (task.status === 'running' || this.keys.has(id)) {
      throw new Error('任务已经在运行');
    }
    if (task.status === 'completed') {
      throw new Error('此任务已经完成');
    }
    if (task.status === 'waiting_for_user') {
      throw new Error('此任务正在等待人工确认，不能直接入队');
    }
    this.keys.set(id, key);
    this.store.update(id, { status: 'queued', stage: '等待翻译', error: '' });
    this.kick();
  }
  async awaitActiveExit(id: string): Promise<boolean> {
    if (this.active?.id !== id) {
      return true;
    }
    const task = this.store.get(id);
    if (task?.status === 'running' || task?.status === 'queued') {
      return false;
    }
    const child = this.active.child;
    const waitExit = (ms: number) =>
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, ms);
        timer.unref();
        void once(child, 'exit')
          .catch(() => {})
          .finally(() => {
            clearTimeout(timer);
            resolve();
          });
      });
    await waitExit(3000);
    if (this.active?.child === child) {
      child.kill('SIGTERM');
      await waitExit(2000);
    }
    return this.active?.id !== id;
  }
  isQueuedOrActive(id: string): boolean {
    return this.active?.id === id || this.keys.has(id);
  }
  private kick(): void {
    if (this.active || this.closing) {
      return;
    }
    const next = this.keys.entries().next().value;
    if (!next) {
      return;
    }
    const [id, key] = next;
    const ts = import.meta.url.endsWith('.ts');
    const child = fork(
      new URL(ts ? './worker.ts' : './worker.js', import.meta.url),
      [],
      {
        execArgv: ts ? ['--import', 'tsx'] : [],
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        windowsHide: true,
      },
    );
    this.active = { id, child };
    this.store.update(id, { status: 'running', stage: '正在启动翻译' });
    const finish = (): void => {
      if (this.active?.child !== child) {
        return;
      }
      const task = this.store.get(id);
      // Cleanly distinguish waiting_for_user exit, manual pause, and unexpected crash.
      if (task?.status === 'running' || task?.status === 'queued') {
        this.store.update(id, {
          status: 'failed',
          stage: '翻译进程意外退出，可以继续',
          error: '翻译进程提前结束，已完成的片段仍然保留',
        });
      }
      this.keys.delete(id);
      this.active = undefined;
      this.kick();
    };
    child.on('error', finish);
    child.on('exit', finish);
    child.send({ type: 'start', id, dir: this.store.dir, key });
  }
  async stop(id: string): Promise<void> {
    if (this.active?.id === id) {
      const child = this.active.child;
      const ended = once(child, 'exit').catch(() => {});
      this.store.update(id, { stage: '正在停止并保存进度' });
      if (child.connected) {
        child.send({ type: 'stop' });
      }
      const timer = setTimeout(() => child.kill('SIGTERM'), 5000);
      const force = setTimeout(() => child.kill('SIGKILL'), 8000);
      timer.unref();
      force.unref();
      await ended;
      clearTimeout(timer);
      clearTimeout(force);
      const task = this.store.get(id);
      if (
        task &&
        task.status !== 'completed' &&
        task.status !== 'waiting_for_user'
      ) {
        this.store.update(id, {
          status: 'paused',
          stage: '已停止，可以继续翻译',
          error: '',
        });
      }
    } else {
      const task = this.store.get(id);
      if (!task) {
        throw new Error('任务不存在');
      }
      this.keys.delete(id);
      if (task.status === 'queued') {
        this.store.update(id, {
          status: 'paused',
          stage: '已停止，可以继续翻译',
        });
      }
    }
  }
  async close(): Promise<void> {
    this.closing = true;
    for (const id of [...this.keys.keys()]) {
      await this.stop(id);
    }
  }
}
