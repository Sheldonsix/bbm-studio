import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import path from 'node:path';
import { buildServer } from './server.js';

function dataDirectory(): string {
  if (process.env.BBM_DATA_DIR) {
    return path.resolve(process.env.BBM_DATA_DIR);
  }
  if (process.platform === 'win32') {
    return path.join(
      process.env.LOCALAPPDATA || path.join(homedir(), 'AppData', 'Local'),
      'BBMStudio',
    );
  }
  if (process.platform === 'darwin') {
    return path.join(homedir(), 'Library', 'Application Support', 'BBM Studio');
  }
  return path.join(
    process.env.XDG_DATA_HOME || path.join(homedir(), '.local', 'share'),
    'bbm-studio',
  );
}
function openBrowser(url: string): void {
  const [command, args] =
    process.platform === 'win32'
      ? ['rundll32', ['url.dll,FileProtocolHandler', url]]
      : process.platform === 'darwin'
        ? ['open', [url]]
        : ['xdg-open', [url]];
  const child = spawn(command, args, {
    stdio: 'ignore',
    detached: true,
    windowsHide: true,
  });
  child.on('error', () => console.log(`请在浏览器打开 ${url}`));
  child.unref();
}
let shuttingDown = false;
const app = await buildServer({
  dataDir: dataDirectory(),
  onShutdown: () => void shutdown(),
});
async function shutdown(): Promise<void> {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  await app.close();
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
const port = Number(process.env.BBM_PORT || 3268);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error('BBM_PORT 必须在 1–65535 之间');
}
try {
  const url = await app.listen({ host: '127.0.0.1', port });
  console.log(`BBM Studio 已启动：${url}`);
  if (process.env.BBM_NO_OPEN !== '1' && !process.argv.includes('--no-open')) {
    openBrowser(url);
  }
} catch (error) {
  await app.close();
  console.error(
    (error as NodeJS.ErrnoException).code === 'EADDRINUSE'
      ? `端口 ${port} 已被占用，BBM Studio 可能已经启动。请打开 http://127.0.0.1:${port}`
      : (error as Error).message,
  );
  process.exitCode = 1;
}
