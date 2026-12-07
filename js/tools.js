import {
  getBrowserGeneratorCapabilities,
  runBrowserGenerator,
} from "./browser-generators.js";

const TOOL_OUTPUT_LIMIT = 64000;

const truncate = (value, limit = TOOL_OUTPUT_LIMIT) => {
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}\n\n[输出已截断，原长度 ${text.length} 字符]`;
};

const requireString = (value, name) => {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${name} 必须是非空字符串`);
  }
  return value;
};

const decodeBase64 = (value) => {
  const text = String(value || "").replace(/\s+/g, "");
  if (!text || !/^[A-Za-z0-9+/]*={0,2}$/.test(text)) {
    throw new Error("base64 内容无效");
  }
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
};

const textFileExtensions = new Set([
  "txt", "md", "markdown", "html", "htm", "json", "jsonl", "js", "mjs",
  "cjs", "jsx", "ts", "tsx", "css", "scss", "sass", "less", "py", "java",
  "kt", "kts", "c", "h", "cpp", "hpp", "cs", "go", "rs", "rb", "php",
  "swift", "dart", "lua", "r", "sql", "sh", "bash", "ps1", "bat", "cmd",
  "xml", "yaml", "yml", "toml", "ini", "conf", "log", "csv", "tsv",
  "svg", "rtf",
]);

const binaryMimeByExtension = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  pdf: "application/pdf",
  zip: "application/zip",
  docx:
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx:
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx:
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  odt: "application/vnd.oasis.opendocument.text",
  ods: "application/vnd.oasis.opendocument.spreadsheet",
  odp: "application/vnd.oasis.opendocument.presentation",
  epub: "application/epub+zip",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  mp4: "video/mp4",
  webm: "video/webm",
  glb: "model/gltf-binary",
};

const extensionOf = (path) => {
  const name = String(path || "");
  const dot = name.lastIndexOf(".");
  return dot >= 0 ? name.slice(dot + 1).toLowerCase() : "";
};

const decodeContentAsBinary = (path, content, mime) => {
  const text = String(content ?? "").trim();
  const dataUrl = text.match(
    /^data:([^;,]+)?;base64,([\s\S]+)$/i
  );
  if (dataUrl) {
    return {
      bytes: decodeBase64(dataUrl[2]),
      mime: mime || dataUrl[1] || "application/octet-stream",
    };
  }
  const extension = extensionOf(path);
  if (textFileExtensions.has(extension)) return null;
  const compact = text.replace(/\s+/g, "");
  if (
    compact.length < 16 ||
    !/^[A-Za-z0-9+/]*={0,2}$/.test(compact)
  ) {
    return null;
  }
  try {
    return {
      bytes: decodeBase64(compact),
      mime:
        mime ||
        binaryMimeByExtension[extension] ||
        "application/octet-stream",
    };
  } catch {
    return null;
  }
};

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value =
        value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

const crc32 = (bytes) => {
  let value = 0xffffffff;
  for (const byte of bytes) {
    value = CRC32_TABLE[(value ^ byte) & 0xff] ^ (value >>> 8);
  }
  return (value ^ 0xffffffff) >>> 0;
};

const concatBytes = (chunks) => {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.length;
  }
  return output;
};

const zipStore = (files) => {
  const encoder = new TextEncoder();
  const now = new Date();
  const dosTime =
    (now.getHours() << 11) |
    (now.getMinutes() << 5) |
    Math.floor(now.getSeconds() / 2);
  const dosDate =
    ((Math.max(1980, now.getFullYear()) - 1980) << 9) |
    ((now.getMonth() + 1) << 5) |
    now.getDate();
  const localChunks = [];
  const centralChunks = [];
  let localOffset = 0;

  for (const file of files) {
    const name = encoder.encode(
      String(file.path || "file")
        .replaceAll("\\", "/")
        .replace(/^\/+/, "")
    );
    const data =
      file.data instanceof Uint8Array
        ? file.data
        : new Uint8Array(file.data || []);
    const checksum = crc32(data);
    const localHeader = new Uint8Array(30 + name.length);
    const localView = new DataView(localHeader.buffer);
    localView.setUint32(0, 0x04034b50, true);
    localView.setUint16(4, 20, true);
    localView.setUint16(6, 0x0800, true);
    localView.setUint16(8, 0, true);
    localView.setUint16(10, dosTime, true);
    localView.setUint16(12, dosDate, true);
    localView.setUint32(14, checksum, true);
    localView.setUint32(18, data.length, true);
    localView.setUint32(22, data.length, true);
    localView.setUint16(26, name.length, true);
    localView.setUint16(28, 0, true);
    localHeader.set(name, 30);
    localChunks.push(localHeader, data);

    const centralHeader = new Uint8Array(46 + name.length);
    const centralView = new DataView(centralHeader.buffer);
    centralView.setUint32(0, 0x02014b50, true);
    centralView.setUint16(4, 20, true);
    centralView.setUint16(6, 20, true);
    centralView.setUint16(8, 0x0800, true);
    centralView.setUint16(10, 0, true);
    centralView.setUint16(12, dosTime, true);
    centralView.setUint16(14, dosDate, true);
    centralView.setUint32(16, checksum, true);
    centralView.setUint32(20, data.length, true);
    centralView.setUint32(24, data.length, true);
    centralView.setUint16(28, name.length, true);
    centralView.setUint16(30, 0, true);
    centralView.setUint16(32, 0, true);
    centralView.setUint16(34, 0, true);
    centralView.setUint16(36, 0, true);
    centralView.setUint32(38, 0, true);
    centralView.setUint32(42, localOffset, true);
    centralHeader.set(name, 46);
    centralChunks.push(centralHeader);
    localOffset += localHeader.length + data.length;
  }

  const centralDirectory = concatBytes(centralChunks);
  const eocd = new Uint8Array(22);
  const eocdView = new DataView(eocd.buffer);
  eocdView.setUint32(0, 0x06054b50, true);
  eocdView.setUint16(4, 0, true);
  eocdView.setUint16(6, 0, true);
  eocdView.setUint16(8, files.length, true);
  eocdView.setUint16(10, files.length, true);
  eocdView.setUint32(12, centralDirectory.length, true);
  eocdView.setUint32(16, localOffset, true);
  eocdView.setUint16(20, 0, true);
  return concatBytes([...localChunks, centralDirectory, eocd]);
};

const runJavaScriptInWorker = (code, timeoutMs = 5000) =>
  new Promise((resolve, reject) => {
    const workerSource = `
      const stringify = (value) => {
        if (typeof value === "string") return value;
        try { return JSON.stringify(value, null, 2); }
        catch { return String(value); }
      };
      self.onmessage = async (event) => {
        const { code, limit } = event.data;
        const logs = [];
        const consoleProxy = {};
        for (const level of ["log", "info", "warn", "error"]) {
          consoleProxy[level] = (...args) => {
            logs.push(args.map(stringify).join(" "));
            if (logs.length > 200) logs.shift();
          };
        }
        try {
          const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
          const fn = new AsyncFunction("console", code);
          const value = await fn(consoleProxy);
          self.postMessage({ ok: true, value: stringify(value), logs });
        } catch (error) {
          const message =
            error?.message || String(error);
          self.postMessage({
            ok: false,
            error: /Maximum call stack size exceeded/i.test(message)
              ? "JavaScript 调用栈溢出。处理大型 Uint8Array 时请分块转换，不要一次性展开全部字节。"
              : error?.stack || message,
            logs,
          });
        }
      };
    `;
    const workerUrl = URL.createObjectURL(
      new Blob([workerSource], { type: "text/javascript" })
    );
    const worker = new Worker(workerUrl);
    const timer = window.setTimeout(() => {
      worker.terminate();
      URL.revokeObjectURL(workerUrl);
      reject(new Error(`JavaScript 执行超过 ${timeoutMs}ms`));
    }, timeoutMs);
    worker.onmessage = (event) => {
      window.clearTimeout(timer);
      worker.terminate();
      URL.revokeObjectURL(workerUrl);
      if (event.data.ok) resolve(event.data);
      else reject(new Error(event.data.error));
    };
    worker.onerror = (event) => {
      window.clearTimeout(timer);
      worker.terminate();
      URL.revokeObjectURL(workerUrl);
      reject(new Error(event.message || "Worker 执行失败"));
    };
    worker.postMessage({ code, limit: TOOL_OUTPUT_LIMIT });
  });

export const createBrowserTools = ({ fs, runtime, config }) => {
  const webToolRequest = async (path, payload) => {
    const base =
      config?.serverUrl ||
      (window.location.protocol === "http:"
        ? `${window.location.origin}/`
        : "");
    if (!base) throw new Error("联网工具需要通过本地 Harness 服务运行");
    const response = await fetch(new URL(path, base), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-browser-harness-web-tool": "1",
      },
      body: JSON.stringify(payload),
    });
    const value = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(
        value?.error || `联网工具请求失败（HTTP ${response.status}）`
      );
    }
    return value;
  };

  const definitions = [
    {
      name: "list_files",
      description:
        "列出当前浏览器工作区中的文件。默认递归列出，工作区可以是 IndexedDB 虚拟目录或用户挂载的本地文件夹。",
      input_schema: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "相对工作区根目录的路径，留空表示根目录。",
          },
          recursive: {
            type: "boolean",
            description: "是否递归列出子目录，默认 true。",
          },
        },
      },
      mutates: false,
    },
    {
      name: "read_file",
      description: "读取工作区中的一个文本文件，可指定起止行。",
      input_schema: {
        type: "object",
        properties: {
          path: { type: "string" },
          start_line: { type: "integer", minimum: 1 },
          end_line: { type: "integer", minimum: 1 },
        },
        required: ["path"],
      },
      mutates: false,
    },
    {
      name: "write_file",
      description:
        "创建或覆盖工作区文件。非文本格式的 content 若是 base64 或 data URL 会自动解码为二进制；Office Open XML 等 ZIP 容器也可先用 create_zip 生成。",
      input_schema: {
        type: "object",
        properties: {
          path: { type: "string" },
          content: { type: "string" },
          mime: { type: "string" },
        },
        required: ["path", "content"],
      },
      mutates: true,
    },
    {
      name: "replace_in_file",
      description:
        "在文本文件中进行精确字符串替换。默认只替换第一处，replace_all=true 时替换全部。",
      input_schema: {
        type: "object",
        properties: {
          path: { type: "string" },
          old_text: { type: "string" },
          new_text: { type: "string" },
          replace_all: { type: "boolean" },
        },
        required: ["path", "old_text", "new_text"],
      },
      mutates: true,
    },
    {
      name: "search_files",
      description:
        "按文件名和文本内容搜索工作区。返回匹配路径、行号和短文本摘录。",
      input_schema: {
        type: "object",
        properties: {
          query: { type: "string" },
          path: { type: "string" },
          max_results: { type: "integer", minimum: 1, maximum: 500 },
        },
        required: ["query"],
      },
      mutates: false,
    },
    {
      name: "delete_file",
      description: "删除工作区中的单个文件。执行前必须确认路径。",
      input_schema: {
        type: "object",
        properties: {
          path: { type: "string" },
        },
        required: ["path"],
      },
      mutates: true,
    },
    {
      name: "write_binary_file",
      description:
        "将 base64 内容解码为二进制并写入工作区。适合图片、压缩包、PDF、音视频或其他非文本文件。",
      input_schema: {
        type: "object",
        properties: {
          path: { type: "string" },
          base64: { type: "string" },
          mime: { type: "string" },
        },
        required: ["path", "base64"],
      },
      mutates: true,
    },
    {
      name: "create_zip",
      description:
        "在工作区生成 ZIP。可直接读取现有工作区文件作为源文件，无需模型传输 base64；也可加入内联文本或 base64 条目。",
      input_schema: {
        type: "object",
        properties: {
          path: { type: "string" },
          sources: {
            type: "array",
            items: {
              type: "object",
              properties: {
                path: { type: "string" },
                source_path: { type: "string" },
              },
              required: ["source_path"],
            },
          },
          entries: {
            type: "array",
            items: {
              type: "object",
              properties: {
                path: { type: "string" },
                content: { type: "string" },
                encoding: {
                  type: "string",
                  enum: ["utf8", "base64"],
                },
              },
              required: ["path", "content"],
            },
          },
        },
        required: ["path"],
      },
      mutates: true,
    },
    {
      name: "web_search",
      description:
        "联网搜索实时网页和新闻。返回标题、链接、摘要与发布时间。需要最新信息、新闻、价格、版本或外部资料时必须使用。",
      input_schema: {
        type: "object",
        properties: {
          query: { type: "string" },
          max_results: {
            type: "integer",
            minimum: 1,
            maximum: 10,
          },
        },
        required: ["query"],
      },
      mutates: false,
    },
    {
      name: "read_url",
      description:
        "读取公开网页并提取正文。通常先使用 web_search 找到链接，再用 read_url 核对正文。",
      input_schema: {
        type: "object",
        properties: {
          url: { type: "string" },
        },
        required: ["url"],
      },
      mutates: false,
    },
    {
      name: "browser_generator_capabilities",
      description:
        "列出浏览器内可用的文件生成器及 MediaRecorder/WebCodecs 能力。canvas-video 输出 MP4/WebM，worker-binary 可输出任意扩展名和任意二进制内容。生成复杂格式前先调用；全部能力在浏览器页面中运行。",
      input_schema: {
        type: "object",
        properties: {},
      },
      mutates: false,
    },
    {
      name: "browser_generate",
      description:
        "运行浏览器内生成器并把 Blob 写入工作区。canvas-video 用 OffscreenCanvas、Three.js 和 MediaRecorder 生成 MP4/WebM，audio.enabled=true 时合成配乐；worker-binary 在隔离 Worker 中执行 code，可返回任意 Uint8Array、ArrayBuffer、Blob、data URL 或字符串，用于图片、音频、PDF、Office、ZIP、字体及其他任意扩展名。worker-binary 中可使用 HarnessArtifact.utf8/json/concat/zip/image/dataUrl 辅助函数。不调用宿主 Python、Node 或 ffmpeg。",
      input_schema: {
        type: "object",
        properties: {
          generator: {
            type: "string",
            enum: ["canvas-video", "worker-binary"],
          },
          output_path: {
            type: "string",
            description:
              "包含目标扩展名的工作区路径，例如 report.pdf、sheet.xlsx、scene.blend。",
          },
          options: {
            type: "object",
            properties: {
              format: {
                type: "string",
                description:
                  "目标扩展名，不限于内置列表；例如 png、pdf、docx、xlsx、epub、wasm。",
              },
              engine: { type: "string" },
              width: { type: "integer" },
              height: { type: "integer" },
              fps: { type: "integer" },
              duration: { type: "number" },
              code: { type: "string" },
              audio: {
                type: "object",
                description:
                  "视频配乐设置。用户要求音乐时必须传 enabled=true。",
                properties: {
                  enabled: { type: "boolean" },
                  style: { type: "string" },
                  bpm: {
                    type: "number",
                    minimum: 60,
                    maximum: 180,
                  },
                  volume: {
                    type: "number",
                    minimum: 0.05,
                    maximum: 0.8,
                  },
                },
              },
              mime: { type: "string" },
              timeout_ms: { type: "integer" },
            },
            required: ["code"],
          },
        },
        required: ["generator", "output_path", "options"],
      },
      mutates: true,
    },
    {
      name: "run_javascript",
      description:
        "在隔离 Web Worker 中运行 JavaScript。没有 DOM、IndexedDB 和工作区文件访问权；可以计算、处理字符串或数据。",
      input_schema: {
        type: "object",
        properties: {
          code: { type: "string" },
          timeout_ms: {
            type: "integer",
            minimum: 100,
            maximum: 15000,
          },
        },
        required: ["code"],
      },
      mutates: false,
    },
  ];

  const run = async (name, input) => {
    const args = input && typeof input === "object" ? input : {};
    const definition = definitions.find((item) => item.name === name);
    if (!definition) throw new Error(`未知工具：${name}`);
    if (
      definition.mutates &&
      config.permissionMode === "read-only"
    ) {
      throw new Error("当前权限为只读，禁止修改工作区文件");
    }

    switch (name) {
      case "list_files": {
        const entries = await fs.list(args.path || "", {
          recursive: args.recursive !== false,
        });
        if (!entries.length) return "工作区为空。";
        const lines = entries.slice(0, 1000).map((entry) => {
          if (entry.kind === "directory") return `[dir]  ${entry.path}/`;
          return `[file] ${entry.path}  ${entry.size} bytes`;
        });
        if (entries.length > 1000) {
          lines.push(`... 其余 ${entries.length - 1000} 项未显示`);
        }
        return truncate(lines.join("\n"));
      }
      case "read_file": {
        const path = requireString(args.path, "path");
        const text = await fs.readText(path);
        const lines = text.split(/\r\n|\r|\n/);
        const start = Math.max(1, Number(args.start_line) || 1);
        const end = Math.min(
          lines.length,
          Number(args.end_line) || start + 399
        );
        return truncate(
          lines
            .slice(start - 1, end)
            .map((line, index) => `${start + index}: ${line}`)
            .join("\n")
        );
      }
      case "write_file": {
        const path = requireString(args.path, "path");
        const content = String(args.content ?? "");
        const binary = decodeContentAsBinary(
          path,
          content,
          args.mime
        );
        const result = binary
          ? await fs.writeFile(
              path,
              new Blob([binary.bytes], { type: binary.mime }),
              {
                mime: binary.mime,
                kind: "binary",
              }
            )
          : await fs.writeFile(path, content, {
              mime: args.mime || "text/plain;charset=utf-8",
            });
        runtime?.emitWorkspaceChanged?.();
        return truncate(`已写入 ${result.path}（${result.size} bytes）`);
      }
      case "replace_in_file": {
        const path = requireString(args.path, "path");
        const oldText = requireString(args.old_text, "old_text");
        const newText = String(args.new_text ?? "");
        const content = await fs.readText(path);
        if (!content.includes(oldText)) {
          throw new Error(`没有找到要替换的文本：${oldText.slice(0, 120)}`);
        }
        const updated = args.replace_all
          ? content.split(oldText).join(newText)
          : content.replace(oldText, newText);
        await fs.writeFile(path, updated, {
          mime: "text/plain;charset=utf-8",
        });
        runtime?.emitWorkspaceChanged?.();
        const count = args.replace_all
          ? content.split(oldText).length - 1
          : 1;
        return truncate(`已替换 ${count} 处：${path}`);
      }
      case "search_files": {
        const query = requireString(args.query, "query");
        const results = await fs.search(query, {
          path: args.path || "",
          maxResults: Math.min(500, Number(args.max_results) || 100),
        });
        if (!results.length) return "没有找到匹配内容。";
        return truncate(
          results
            .map(
              (item) =>
                `${item.path}:${item.line}\n${item.text.replace(/\s+/g, " ")}`
            )
            .join("\n\n")
        );
      }
      case "delete_file": {
        const path = requireString(args.path, "path");
        await fs.deleteFile(path);
        runtime?.emitWorkspaceChanged?.();
        return truncate(`已删除 ${path}`);
      }
      case "write_binary_file": {
        const path = requireString(args.path, "path");
        const bytes = decodeBase64(args.base64);
        const result = await fs.writeFile(
          path,
          new Blob([bytes], {
            type: args.mime || "application/octet-stream",
          }),
          {
            mime: args.mime || "application/octet-stream",
            kind: "binary",
          }
        );
        runtime?.emitWorkspaceChanged?.();
        return `已写入二进制文件 ${result.path}（${result.size} bytes）`;
      }
      case "create_zip": {
        const path = requireString(args.path, "path");
        const filesByPath = new Map();
        for (const source of Array.isArray(args.sources)
          ? args.sources
          : []) {
          const sourcePath = requireString(
            source?.source_path,
            "sources.source_path"
          );
          const blob = await fs.readFile(sourcePath);
          filesByPath.set(
            String(source.path || sourcePath)
              .replaceAll("\\", "/")
              .replace(/^\/+/, ""),
            new Uint8Array(await blob.arrayBuffer())
          );
        }
        const encoder = new TextEncoder();
        for (const entry of Array.isArray(args.entries)
          ? args.entries
          : []) {
          const entryPath = requireString(
            entry?.path,
            "entries.path"
          );
          const content = String(entry?.content ?? "");
          filesByPath.set(
            entryPath.replaceAll("\\", "/").replace(/^\/+/, ""),
            entry?.encoding === "base64"
              ? decodeBase64(content)
              : encoder.encode(content)
          );
        }
        const files = [...filesByPath].map(([filePath, data]) => ({
          path: filePath,
          data,
        }));
        if (files.length === 0) {
          throw new Error(
            "ZIP 至少需要一个 sources 或 entries 条目"
          );
        }
        const zip = zipStore(files);
        await fs.writeFile(
          path,
          new Blob([zip], { type: "application/zip" }),
          { mime: "application/zip", kind: "binary" }
        );
        runtime?.emitWorkspaceChanged?.();
        return `已生成 ${path}：${files.length} 个文件，${zip.length} bytes`;
      }
      case "web_search": {
        const query = requireString(args.query, "query");
        const payload = await webToolRequest(
          "__browser-harness/web-search",
          {
            query,
            max_results: Math.min(
              10,
              Math.max(1, Number(args.max_results) || 6)
            ),
          }
        );
        if (!payload.results?.length) {
          return `没有找到“${query}”的搜索结果。`;
        }
        return truncate(
          [
            `搜索：${query}`,
            `来源：${payload.provider || "Bing RSS"}`,
            "",
            ...payload.results.map(
              (item, index) =>
                `${index + 1}. ${item.title}\nURL: ${item.url}\n摘要: ${item.snippet || "无"}${
                  item.publishedAt
                    ? `\n发布时间: ${item.publishedAt}`
                    : ""
                }`
            ),
          ].join("\n")
        );
      }
      case "read_url": {
        const url = requireString(args.url, "url");
        const payload = await webToolRequest(
          "__browser-harness/web-read",
          { url }
        );
        return truncate(
          [
            `标题：${payload.title || "未命名网页"}`,
            `URL：${payload.url || url}`,
            payload.truncated ? "注意：网页内容已截断。" : "",
            "",
            payload.text || "没有提取到正文。",
          ]
            .filter(Boolean)
            .join("\n")
        );
      }
      case "browser_generator_capabilities": {
        const capabilities = getBrowserGeneratorCapabilities();
        return truncate(
          [
            "运行环境：浏览器主线程 + 隔离 Worker；没有宿主机 Shell、Python、Node、ffmpeg。",
            `页面源：${capabilities.runtime.origin || "未知"}`,
            `浏览器 API：Web Worker=${capabilities.runtime.webWorkers ? "可用" : "不可用"}，OffscreenCanvas=${capabilities.runtime.offscreenCanvas ? "可用" : "不可用"}，WebAssembly=${capabilities.runtime.webAssembly ? "可用" : "不可用"}，CompressionStream=${capabilities.runtime.compressionStream ? "可用" : "不可用"}，IndexedDB=${capabilities.runtime.indexedDB ? "可用" : "不可用"}`,
            `设备信息：CPU 逻辑线程=${capabilities.runtime.hardwareConcurrency || "未知"}，deviceMemory=${capabilities.runtime.deviceMemory || "未知"}`,
            "",
            "浏览器内生成器：",
            ...capabilities.generators.map(
              (generator) =>
                `- ${generator.name}: ${generator.description}\n  格式：${generator.formats.join(", ")}\n  引擎：${(generator.engines || []).join(", ")}`
            ),
            "",
            `MediaRecorder MP4：${capabilities.mediaRecorder.mp4 || "不支持"}`,
            `MediaRecorder WebM：${capabilities.mediaRecorder.webm || "不支持"}`,
            `带音频 MP4：${capabilities.mediaRecorder.mp4WithAudio || "不支持"}`,
            `带音频 WebM：${capabilities.mediaRecorder.webmWithAudio || "不支持"}`,
            `WebCodecs VideoEncoder：${capabilities.webCodecs.videoEncoder ? "可用" : "不可用"}`,
            `WebCodecs AudioEncoder：${capabilities.webCodecs.audioEncoder ? "可用" : "不可用"}`,
            "方法选择：由模型根据任务和以上实机能力选择 canvas-video、worker-binary、WebCodecs、WebAssembly 或其他浏览器方案；canvas-video 只是稳定的 MediaRecorder 兜底，不是唯一方式。",
          ].join("\n")
        );
      }
      case "browser_generate": {
        const generator = requireString(
          args.generator,
          "generator"
        );
        const path = requireString(
          args.output_path,
          "output_path"
        );
        const blob = await runBrowserGenerator(
          generator,
          args.options || {}
        );
        if (!(blob instanceof Blob)) {
          throw new Error("浏览器生成器没有返回 Blob");
        }
        const extension = extensionOf(path);
        const mime =
          blob.type ||
          binaryMimeByExtension[extension] ||
          "application/octet-stream";
        const result = await fs.writeFile(
          path,
          blob.type === mime
            ? blob
            : new Blob([blob], { type: mime }),
          { mime, kind: "binary" }
        );
        runtime?.emitWorkspaceChanged?.();
        const saved = [
          {
            path: result.path,
            size: result.size,
            mime,
          },
        ];
        return truncate(
          [
            `浏览器生成器：${generator}`,
            `已写入 ${result.path}（${result.size} bytes，${mime}）`,
            `[HARNESS_GENERATED_FILES]${JSON.stringify(
              saved
            )}[/HARNESS_GENERATED_FILES]`,
          ].join("\n\n")
        );
      }
      case "run_javascript": {
        const code = requireString(args.code, "code");
        const timeout = Math.min(
          15000,
          Math.max(100, Number(args.timeout_ms) || 5000)
        );
        const result = await runJavaScriptInWorker(code, timeout);
        const sections = [];
        if (result.logs?.length) {
          sections.push(`console:\n${result.logs.join("\n")}`);
        }
        sections.push(
          `return:\n${result.value === "undefined" ? "undefined" : result.value}`
        );
        return truncate(sections.join("\n\n"));
      }
      default:
        throw new Error(`工具未实现：${name}`);
    }
  };

  return { definitions, run };
};

export { truncate as truncateToolOutput };
