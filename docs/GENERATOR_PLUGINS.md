# Generator Plugins

Built-in generators:

- `canvas-video`: Worker OffscreenCanvas + main-thread MediaRecorder
- `worker-binary`: isolated Worker returning arbitrary bytes for any extension

`worker-binary` provides `HarnessArtifact.utf8/json/concat/zip/image/dataUrl`. ZIP-based formats such as DOCX, XLSX, PPTX, ODT, ODS, ODP and EPUB can therefore be assembled directly in the browser.

Register a generator:

```js
window.browserHarnessGenerators.registerBrowserGenerator("name", {
  description: "description",
  formats: ["ext"],
  engines: ["worker"],
  async run(options) {
    return new Blob([new Uint8Array([1, 2, 3])]);
  },
})
```

The `browser_generate` tool writes the returned Blob into the browser workspace.
