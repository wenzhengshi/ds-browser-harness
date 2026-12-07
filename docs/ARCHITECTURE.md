# Architecture

- `app.html`: browser application bundle
- `app-chunks/`: sequentially loaded application scripts for low browser heap usage
- `server.mjs`: local static server and web-search/read proxy
- `js/idb.js`: IndexedDB persistence and per-conversation workspace allocation
- `js/browser-fs.js`: IndexedDB-backed virtual file workspace
- `js/tools.js`: browser tools
- `js/browser-generators.js`: browser-native generator registry
- `js/llm.js`: OpenAI/Anthropic-compatible streaming adapters
- `js/runtime.js`: standalone runtime
- `chat-demo-ui`: compiled DSH UI bridge
- `vendor/three.min.js`: local Three.js runtime

The host process serves files and proxies public web requests. It does not execute model-provided Python, Node, Shell, or ffmpeg commands.
