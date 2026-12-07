# Changelog

## 0.1.0

- Initial open-source release candidate
- Self-contained `standalone.html` with embedded runtime, tool UI, CSS and Three.js
- Low-memory sequential Blob script loading for the single-file build
- Browser-native agent workspace backed by IndexedDB
- Per-conversation browser workspaces so files and generated artifacts stay isolated
- File, ZIP and arbitrary binary tools
- Web search and URL reading proxy
- Image vision input
- Browser-side MediaRecorder/WebCodecs generator registry
- Canvas and Three.js MP4/WebM generation
- Generic isolated Worker generator for arbitrary extensions and bytes
- `HarnessArtifact` ZIP/image/text helpers for DOCX, XLSX, PPTX, EPUB and other containers
- Automatic artifact rescue with code validation and retry when the model only inspects capabilities
- Runtime-aware system prompt exposes actual browser APIs and lets the model choose its generation method
- MediaRecorder `canvas-video` is a fallback, not a mandatory video path
- Official DSH tool cards, ReadBlock and MessageImage integration
- Rebranded UI with upstream logos removed
