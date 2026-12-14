import { cp, mkdir, writeFile, chmod, access } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const platform = process.platform,
  arch = process.arch;
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const name = `bbm-studio-${platform}-${arch}`;
const destination = path.join(root, 'release', `${name}-${stamp}`);
const appRoot =
  platform === 'darwin'
    ? path.join(destination, 'BBM Studio.app', 'Contents', 'Resources', 'app')
    : destination;
await mkdir(appRoot, { recursive: true });
for (const file of [
  'dist',
  'web-dist',
  'package.json',
  'package-lock.json',
  'README.md',
  'LICENSE',
  'NOTICE.md',
]) {
  await cp(path.join(root, file), path.join(appRoot, file), {
    recursive: true,
  });
}
await mkdir(path.join(appRoot, 'runtime'));
await cp(
  process.execPath,
  path.join(appRoot, 'runtime', platform === 'win32' ? 'node.exe' : 'node'),
);
const nodeLicense = path.resolve(process.execPath, '..', '..', 'LICENSE');
try {
  await access(nodeLicense);
  await cp(nodeLicense, path.join(appRoot, 'NODE-LICENSE'));
} catch {
  throw new Error(
    `未找到 Node.js 许可证：${nodeLicense}。请使用官方 Node.js 分发包构建。`,
  );
}
const npmCli = path.resolve(
  process.execPath,
  '..',
  'node_modules',
  'npm',
  'bin',
  'npm-cli.js',
);
const unixNpmCli = path.resolve(
  process.execPath,
  '..',
  '..',
  'lib',
  'node_modules',
  'npm',
  'bin',
  'npm-cli.js',
);
let cli = npmCli;
try {
  await access(cli);
} catch {
  cli = unixNpmCli;
}
execFileSync(
  process.execPath,
  [cli, 'ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'],
  { cwd: appRoot, stdio: 'inherit', env: process.env },
);
if (platform === 'win32') {
  await writeFile(
    path.join(destination, '启动 BBM Studio.vbs'),
    'Set shell = CreateObject("WScript.Shell")\r\nSet fso = CreateObject("Scripting.FileSystemObject")\r\nroot = fso.GetParentFolderName(WScript.ScriptFullName)\r\nshell.CurrentDirectory = root\r\nshell.Run Chr(34) & root & "\\runtime\\node.exe" & Chr(34) & " " & Chr(34) & root & "\\dist\\main.js" & Chr(34), 0, False\r\n',
  );
} else if (platform === 'darwin') {
  const contents = path.join(destination, 'BBM Studio.app', 'Contents');
  await mkdir(path.join(contents, 'MacOS'));
  await writeFile(
    path.join(contents, 'Info.plist'),
    '<?xml version="1.0"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict><key>CFBundleName</key><string>BBM Studio</string><key>CFBundleIdentifier</key><string>local.bbm.studio</string><key>CFBundleVersion</key><string>0.1.0</string><key>CFBundleExecutable</key><string>BBMStudio</string><key>LSUIElement</key><true/></dict></plist>',
  );
  const launcher = path.join(contents, 'MacOS', 'BBMStudio');
  await writeFile(
    launcher,
    '#!/bin/sh\nAPP_DIR="$(CDPATH= cd -- "$(dirname -- "$0")/../Resources/app" && pwd)"\nexec "$APP_DIR/runtime/node" "$APP_DIR/dist/main.js"\n',
  );
  await chmod(launcher, 0o755);
} else if (platform === 'linux') {
  const launcher = path.join(destination, '启动 BBM Studio.sh');
  await writeFile(
    launcher,
    '#!/bin/sh\nAPP_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"\nexec "$APP_DIR/runtime/node" "$APP_DIR/dist/main.js"\n',
  );
  await chmod(launcher, 0o755);
  const desktop = path.join(destination, 'BBM Studio.desktop');
  // The desktop entry uses a relative working directory only after installing; the shell launcher also works after moving the folder.
  await writeFile(
    desktop,
    `[Desktop Entry]\nType=Application\nName=BBM Studio\nComment=本地双语翻译工作台\nExec="${launcher}"\nPath=${destination}\nTerminal=false\nCategories=Office;Education;\n`,
  );
  await chmod(desktop, 0o755);
} else {
  throw new Error(`暂不支持为 ${platform} 生成启动器`);
}
await writeFile(
  path.join(destination, '开始使用.txt'),
  'BBM Studio\n\n先设置 BBM_ADMIN_USERNAME 和 BBM_ADMIN_PASSWORD 环境变量，再从该环境启动本目录的启动文件。程序会在浏览器打开管理员登录页。配置方式见 README.md；未配置账号密码时无法启动。\n无需安装 Node.js 或 Python。\n\nLinux：双击「启动 BBM Studio.sh」，文件管理器可能要求允许执行。\nWindows：双击「启动 BBM Studio.vbs」。\nmacOS：双击「BBM Studio.app」。\n\n默认地址：http://127.0.0.1:3268\n\n本地 agy / Codex 需自行安装并完成登录。\nAPI 方式填写提供商、密钥和模型即可。\n检测连接和翻译会消耗所选服务的额度。\n退出请使用页面左下角「退出」，进度会保留。\n\n请保持目录内文件完整；更多说明见 README.md。\n',
);
console.log(
  `\n分发包已生成：${destination}\n运行时：Node ${process.versions.node}（${platform}/${arch}）\n`,
);
