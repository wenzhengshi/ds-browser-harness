# DS Browser Harness

> A zero-install, browser-native AI agent workbench for local files, web research, vision, and artifact generation.

DS Browser Harness 是一个运行在浏览器中的 AI Agent 工作台。它使用 IndexedDB 保存会话、附件和工作区文件，工具执行与产物生成尽量留在浏览器内完成。

当前版本：`0.1.0`

## 上游项目与二开说明

本项目是独立二次开发项目，不是任何模型提供商或上游项目的官方发行版。

本项目直接二开或复用的主要上游项目：

- [DeepSeek Chat Demo](https://github.com/deepseek-ai/chat-demo)，MIT License，参考版本 `0.1.4`。
  - 直接二开来源：本项目聊天前端、侧栏、设置、消息流、附件上传/粘贴/拖拽、语音输入/朗读、Markdown/代码高亮/KaTeX/Mermaid、历史导入导出等 UI 与交互基础来自该项目
  - 在此基础上完成重新品牌化、登录页移除、API Key 直连、Harness Runtime 与浏览器工具融合
- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)，MIT License。参考版本为 `0.1.0-rc.5`。
  - 复用 `@deepseek-ai/dsh-client-ui-tool` 的工具卡
  - 复用 `@deepseek-ai/dsh-client-ui-primitives` 的按钮、ReadBlock 等基础组件
  - 复用 `@deepseek-ai/dsh-client-ui-attachment` 的图片与灯箱组件
  - 参考 DSH Browser Runtime 的会话、工具、工作区和事件契约
- [Cordis](https://github.com/cordiverse/cordis)，MIT License。通过 DeepSeek Harness 间接使用。
- [Three.js](https://github.com/mrdoob/three.js)，MIT License。用于浏览器内 Three.js 视频生成。

DS Browser Harness 的主要二开内容：

- 将 Harness Runtime 映射为纯浏览器 Runtime
- IndexedDB 会话、附件和文件工作区
- 浏览器文件、搜索、识图与任意二进制工具
- 浏览器端生成器注册表
- Canvas/Three.js MediaRecorder 视频生成
- API Key 直连和本地搜索代理
- chat-demo 界面的本地适配与重新品牌化

其他依赖和完整许可证清单见 `THIRD_PARTY_NOTICES.md`。上游版权声明分别保留在 `UPSTREAM_CHAT_DEMO_LICENSE` 和 `UPSTREAM_LICENSE`，MIT 许可要求不得删除。

## 单文件版本

直接双击：

```text
standalone.html
```

运行时模块、工具卡 UI、CSS 和 Three.js 已全部内嵌，不依赖本地静态服务。API Key 在“设置”中填写。

联网搜索和网页读取受浏览器跨域限制；需要这两项时再启动 `server.mjs`。

`app.html` 是需要本地服务版本的入口，不能在没有启动 `server.mjs` 时直接双击。出现 `Failed to fetch dynamically imported module .../js/idb.js` 时，应改用 `standalone.html`，或先运行 `start.cmd`。

## 功能

- 浏览器聊天界面与会话持久化
- 低内存脚本加载，避免移动端和后台标签页因巨型 data URL 脚本卡死
- 每个对话独立的 IndexedDB 文件工作区，附件与生成文件不会跨对话混入
- IndexedDB 虚拟文件工作区
- 手机和电脑统一导入多个文件或文件夹到当前对话虚拟工作区
- 文本文件、二进制文件、ZIP 和任意字节写入
- PNG/JPEG/WebP/GIF/SVG 图片预览与下载
- 浏览器内图片识别
- 天气、新闻和公开网页搜索代理
- 浏览器内 Canvas/Three.js 动画生成 MP4/WebM
- 隔离 Worker 生成任意扩展名和任意字节，支持 PDF、Office、EPUB、图片、音频、字体、WASM 与自定义格式
- `HarnessArtifact.utf8/json/concat/zip/image/dataUrl` 辅助模型直接在浏览器内构造二进制产物
- 模型只检查能力却没有生成时，自动请求可执行代码、校验、执行、重试并写入工作区
- 系统提示词动态注入浏览器 API、编码器、Worker、WASM、设备和网络边界，由模型自主选择视频或其他产物的生成方法
- `canvas-video` 是稳定的 MediaRecorder 兜底，不是视频生成的唯一允许方案
- DSH 官方工具卡、文件预览和图片灯箱组件

## 启动

要求：Node.js 22.19+ 或 24+，以及 Chromium/Edge。

Windows：

```powershell
.\start.cmd
```

或手动启动：

```powershell
node server.mjs 8899
```

然后打开：

```text
http://127.0.0.1:8899/app.html
```

## API Key

进入侧栏“设置”，在通用设置中填写 API Key。Key 仅保存在当前浏览器的 IndexedDB/localStorage 中。

也可以通过环境变量在启动前提供：

```powershell
$env:DS_BROWSER_HARNESS_API_KEY="your-key"
.\start.cmd
```

## 浏览器要求

- Chromium 或 Edge
- MP4 生成依赖浏览器的 MediaRecorder/WebCodecs 支持
- 若不支持 MP4，可使用 WebM
- 文件导入使用浏览器文件选择器；文件夹选择能力取决于手机浏览器

## 安全

- 不做云端数据同步
- API Key 不写入 HTML 源码
- 模型生成的 JavaScript 在 Worker 或受限上下文中执行
- 不提供宿主机 Shell、Python、Node 或 ffmpeg 执行接口
- 不请求真实本地目录的读写权限，只处理导入后的虚拟工作区副本
- 浏览器服务默认仅监听 `127.0.0.1`

## 开发说明

本版本是发布候选结构，运行时不需要 npm 依赖。浏览器生成器插件入口：

```js
window.browserHarnessGenerators.registerBrowserGenerator(
  "my-generator",
  {
    description: "My browser-native generator",
    formats: ["myext"],
    engines: ["worker"],
    run: async (options) => new Blob([]),
  }
)
```

## 许可证与商标

项目代码采用 MIT License。上游 MIT 版权声明和第三方依赖声明分别保存在 `UPSTREAM_CHAT_DEMO_LICENSE`、`UPSTREAM_LICENSE`、`THIRD_PARTY_NOTICES.md`。

本项目与任何模型提供商均无官方关联。发布版 UI 已移除官方 Logo 和产品名称；技术 API 域名、模型标识及许可证中的第三方名称仅用于兼容和合规。

详见 `TRADEMARKS.md`。
