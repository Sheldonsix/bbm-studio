# BBM Studio

本地运行的双语翻译工作台。前端为 React + TypeScript + Twind + Vite，后端为 Node.js + TypeScript + Fastify。界面无需访问 CDN，也不依赖 Python。

支持 EPUB、UTF-8 TXT、Markdown（`.md` / `.markdown`）、SRT 字幕。不包含 PDF、OCR、ASS、VTT 或 MDX 编译功能。

## 普通用户

使用为当前操作系统生成的分发目录，先设置下方说明中的管理员环境变量，再启动文件。程序自动打开 `http://127.0.0.1:3268`，无需安装 Node.js / Python。网页仅允许管理员登录。

1. 选择文件。
2. 选择本地 Codex、agy / Antigravity，或 API 提供商。
3. 本地程序可填命令名或完整路径，需已安装并登录；API 填地址、密钥和模型 ID。检测连接会发送一条短请求，消耗少量额度。
4. 选择目标语言与双语 / 仅译文。建议先试译 5 个片段，网页可完整查看五个片段的原文和译文；满意后点任务上的「继续翻译全书」，试译内容会直接复用。
5. 在任务卡片查看进度、预览和下载结果。关闭网页不停止后台翻译；左下角「退出」会停止并保留进度。

API 预设包括 OpenAI、Anthropic、DeepSeek、OpenRouter、硅基流动、Gemini / 通义千问兼容接口、Ollama，以及自定义地址。模型由用户填写，不假定所有提供商支持同名模型。

API 任务卡片显示原有地址和模型；「配置此任务的 API」可填回该配置，切换提供商时会清空当前密钥。模型 ID 请从提供商控制台复制；切换提供商后需重新填写。Ollama 和自定义免密接口允许不填密钥。

在 Windows 浏览器中访问 WSL 启动的程序时，本地程序路径应填写 WSL 内的命令或 Linux 路径。

API 密钥仅在当前页面和任务进程的内存中使用，不保存到配置或任务库。重启后继续 API 任务时需重新填写密钥。其他设置保存在本机。书籍由本机解析，待译正文和可选的前文上下文会发送到所选服务。

## 开发

要求 Node.js 24 或更新的受支持版本。启动前必须在运行程序的环境中设置管理员账号和密码：

```sh
export BBM_ADMIN_USERNAME='admin'
export BBM_ADMIN_PASSWORD='替换为随机长密码'
```

PowerShell 使用 `$env:BBM_ADMIN_USERNAME='admin'` 和 `$env:BBM_ADMIN_PASSWORD='替换为随机长密码'`。这些变量也适用于分发包；从设置好变量的终端启动启动器，或为启动器配置可继承的用户环境变量。程序不自动读取 `.env` 文件，也没有默认账号或密码；缺少任一变量会拒绝启动。账号最多 256 字符，密码最多 1024 字符，不会自动去除密码中的空格。

使用上述账号密码登录。管理员凭据只在服务端校验，不返回前端或保存到任务库。登录后会话有效期为 8 小时；退出登录会立即使当前会话失效，重启服务会清除所有会话。更新环境变量后需重启服务才能更换账号密码。每分钟最多接受 10 次登录尝试。页面的「退出登录」保留后台任务运行，左下角「退出」会关闭程序并保存进度。

```sh
npm ci
npm run build
npm start
```

开发时运行 `npm run dev`，它先构建前端，再监视后端代码。需要前端热更新时，另开一个终端运行 `npm run dev:web`，访问 Vite 输出的本地地址；它将 `/api` 转发到默认的 Fastify 端口 3268。

样式使用 Twind（`@twind/core` + Tailwind 工具类预设），组件直接调用 `tw()`；`web/twind.ts` 管理颜色、断点和共用按钮样式，`web/style.css` 仅保留基础规则。样式写入浏览器构造样式表，不使用 CDN，也无需放宽服务端 CSP。界面要求支持 `adoptedStyleSheets` 的现代浏览器。Twind 声明的 TypeScript peer 版本较旧，使用 npm overrides 对齐本项目 TypeScript，并以类型检查和浏览器测试验证兼容性。

`npm run build` 同时构建后端 `dist/` 和前端 `web-dist/`。正式运行只启动 Fastify，由它提供已编译的 React 页面，普通用户不需要启动 Vite。`BBM_NO_OPEN=1` 或 `--no-open` 禁止自动打开浏览器；`BBM_PORT` 修改默认端口。

```sh
npm run check
npm test
npm run test:ui
```

浏览器测试首次需运行 `npx playwright install chromium`。所有自动测试使用本机模拟提供商，不调用付费模型。

## 构建分发目录

```sh
npm run package
```

生成于 `release/`，包含当前操作系统 / 架构的 Node.js、生产依赖、网页和启动器。普通用户无需先安装运行时。构建时会运行 `npm ci --omit=dev --ignore-scripts`，因此需能访问 npm，或已有完整缓存。

分别在 Windows、macOS、Linux 上构建与验证。程序使用本机默认浏览器，不捆绑 Chromium。macOS 应用签名与公证、Windows 签名不包含在此脚本中。

Linux 直接执行 `.sh` 启动器可在移动分发目录后继续使用。`.desktop` 快捷方式包含构建时的绝对路径；移动目录后应调整快捷方式，或直接运行 `.sh`。桌面环境可能要求将启动器标记为可信。

## 数据与恢复

默认任务目录：

- Linux：`$XDG_DATA_HOME/bbm-studio`，通常为 `~/.local/share/bbm-studio`。
- macOS：`~/Library/Application Support/BBM Studio`。
- Windows：`%LOCALAPPDATA%/BBMStudio`。

可用 `BBM_DATA_DIR` 指定其他目录。请勿同时启动多个实例使用同一个任务目录。默认固定端口可防止通常的重复启动。

任务库使用 Node 内置 SQLite、WAL 和事务，每个成功批次保存译文。任务运行在独立子进程中，每次只运行一个，其他任务排队。停止、程序重启或失败后，已完成批次不会重译；中断时尚未保存的批次可能重新请求。Node 24 的 SQLite 可能打印实验性 API 提示。

生成文件只写入任务目录，用户输入的原文件不会被修改。删除任务会删除它的上传副本、续译记录和成品。当前状态格式不导入 Python 版 `.temp.bin` 缓存。

## 格式行为

- **EPUB**：读取 manifest / spine，保留目录与资源，保护行内标签、链接、脚注引用、代码和图像，避免克隆重复 ID。按标签签名由模型判断正文与机械性内容；低于 50% 正文覆盖会停止，可关闭自动分类后新建任务。固定版式会提示检查排版。生成新书籍标识符时重新处理 IDPF / Adobe 字体混淆，拒绝 DRM。试译文件保留其他未翻译章节。目录标签保持原文。
- **Markdown**：用 remark 语法树定位原文片段，保护代码、front matter、图片路径和链接目标，再按位置回填。原生 HTML 块保持原样。双语标题同行展示，表格单元格使用 `<br />`；列表和引用保留缩进。
- **SRT**：翻译正文并保留序号、时间轴、换行和标签；双语内容放在同一条字幕中。
- **TXT**：保留原文分隔和 UTF-8 BOM，按段落和长度分片。

模型必须返回对应片段 ID 和完整格式标记。批次返回格式异常时拆为单片段重试；标记丢失或错序会停止，防止损坏文档。HTTP 429 / 暂时性服务错误会有限重试。

## 本地程序与安全边界

- Codex：使用 `app-server` 的 stdio JSON-RPC，初始化后禁用并验证工具、hooks、MCP 等能力，再建立只读、无需审批的临时会话。
- agy：使用 ACP stdio，严格权限、沙箱、空 MCP 列表和独立临时工作目录。
- 程序名称 / 路径通过独立参数调用，不拼接用户输入为 shell 命令。
- Web 服务只监听 `127.0.0.1`，仅允许环境变量配置的管理员登录；所有工作台 API（包括配置读取、任务下载和关闭程序）都要求登录。校验 Host、Origin、HttpOnly / SameSite Cookie 和独立请求令牌，不提供远程共享模式。
- 限制上传大小、压缩包展开大小与条目数，拒绝资源越界路径。文档仅作为文本预览，不在界面执行书籍 HTML。

这些接口依赖用户安装的 CLI 版本。程序更新或企业管理策略可能导致启动校验失败，此时会显示错误，不降级开放工具权限。

## 架构

架构上，这是 LLM 驱动的翻译工作流：解析、分类、翻译、校验和回填由代码编排，模型提供文本判断与译文。本地 Codex / agy 只作为受限模型通道使用，应用不让模型自主调用工具或规划执行步骤。

## 来源

基于 bilingual_book_maker 的翻译工作流重新实现，保留其 MIT 许可声明。详见 [NOTICE.md](NOTICE.md) 和 [LICENSE](LICENSE)。
