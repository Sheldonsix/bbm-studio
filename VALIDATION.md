# 交付验证

验证环境：Linux x64、Node.js 24.12.0。

- `npm run build`：通过。
- `npm test`：22 项通过，0 跳过。覆盖格式保留、EPUB 字体重键与分类、API 协议、本地程序模拟协议、上传下载、鉴权、停止续译、重启恢复、试译转全书与进度复用。
- `npm run test:ui`：3 项通过。Chromium 中验证 React 桌面完整操作、预览与表单草稿保留、删除取消与确认、密钥不持久化，以及手机布局；页面无 JavaScript 异常，无横向溢出。
- React / TypeScript / Vite 前端与后端类型检查通过；依赖审计为 0 个已知漏洞。
- 分发包验收：独立启动器在其他工作目录启动，使用包内 Node.js 与生产依赖，完成模拟 API 翻译、SQLite 保存、双语下载与正常退出。
- 本机已有 Codex、agy：协议握手通过，未进行真实模型推理。
- 三本 EPUB 样本：Liber Esther（385 片段）、Animal Farm（384 片段）、lemo（43 片段）完成模拟译文回填，未新增重复 ID，生成的 XML 文档通过独立解析检查。原文件未修改，样本不随仓库分发。

所有自动翻译测试使用模拟提供商，仅验证流程与文档结构，不证明模型译文质量。未调用真实付费 API。未在 Windows/macOS 上实机验证分发包；当前交付的可运行包为 Linux x64。Claude Code、PDF 和其他字幕格式不在本版范围内。

界面截图见 [docs/workspace.png](docs/workspace.png)。
