import { Store } from './store.js';
import { runTask } from './engine.js';

const controller = new AbortController();
let busy = false;
process.on('message', async (message: any) => {
  if (message?.type === 'stop') {
    controller.abort();
    return;
  }
  if (message?.type !== 'start' || busy) {
    return;
  }
  busy = true;
  const store = new Store(message.dir);
  try {
    await runTask(store, message.id, message.key || '', controller.signal);
  } finally {
    store.close();
    process.disconnect?.();
  }
});
process.on('disconnect', () => controller.abort());
process.on('SIGTERM', () => controller.abort());
