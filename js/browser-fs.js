const TEXT_EXTENSIONS = new Set([
  "txt",
  "md",
  "markdown",
  "html",
  "htm",
  "css",
  "js",
  "mjs",
  "cjs",
  "jsx",
  "ts",
  "tsx",
  "json",
  "jsonl",
  "yaml",
  "yml",
  "toml",
  "xml",
  "svg",
  "py",
  "java",
  "c",
  "h",
  "cpp",
  "hpp",
  "cs",
  "go",
  "rs",
  "rb",
  "php",
  "swift",
  "kt",
  "dart",
  "lua",
  "r",
  "sql",
  "sh",
  "bash",
  "zsh",
  "ps1",
  "ini",
  "graphql",
  "vue",
  "svelte",
]);

const MAX_SEARCH_FILE_BYTES = 2 * 1024 * 1024;
const MAX_LIST_ENTRIES = 5000;

const normalizePath = (value) => {
  const raw = String(value || "")
    .replaceAll("\\", "/")
    .trim();
  const parts = [];
  for (const part of raw.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (parts.length) parts.pop();
      continue;
    }
    parts.push(part);
  }
  return parts.join("/");
};

const extensionOf = (path) =>
  String(path || "").split(".").pop()?.toLowerCase() || "";

const isTextPath = (path) => TEXT_EXTENSIONS.has(extensionOf(path));

const formatBytes = (bytes) => {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
};

export class BrowserWorkspaceFS {
  constructor(storage, workspace) {
    this.storage = storage;
    this.setWorkspace(workspace);
    this.directoryHandle = null;
  }

  setWorkspace(workspace) {
    if (!workspace?.id) throw new Error("无效的工作区");
    this.workspace = workspace;
    this.directoryHandle = null;
  }

  get workspaceId() {
    return this.workspace.id;
  }

  get kind() {
    return this.workspace.kind || "indexeddb";
  }

  async ensureDirectoryPermission(handle = null) {
    const target =
      handle ||
      this.directoryHandle ||
      (await this.storage.getDirectoryHandle(this.workspaceId));
    if (!target) throw new Error("当前工作区没有挂载本地目录");
    this.directoryHandle = target;
    if (!target.queryPermission) return target;
    const current = await target.queryPermission({ mode: "readwrite" });
    if (current === "granted") return target;
    const requested = await target.requestPermission({ mode: "readwrite" });
    if (requested !== "granted") {
      throw new Error("没有获得本地文件夹的读写权限");
    }
    return target;
  }

  async mountDirectory() {
    if (!("showDirectoryPicker" in window)) {
      throw new Error("当前浏览器不支持 File System Access API，请使用 Chromium/Edge");
    }
    const handle = await window.showDirectoryPicker({ mode: "readwrite" });
    const workspace = await this.storage.saveWorkspace({
      ...this.workspace,
      name: handle.name,
      kind: "file-system-access",
      mountedAt: Date.now(),
    });
    await this.storage.saveDirectoryHandle(workspace.id, handle);
    this.workspace = workspace;
    this.directoryHandle = handle;
    return workspace;
  }

  async getRootHandle() {
    if (this.kind !== "file-system-access") return null;
    return this.ensureDirectoryPermission();
  }

  async getDirectoryHandle(path, { create = false } = {}) {
    const root = await this.getRootHandle();
    if (!root) return null;
    const normalized = normalizePath(path);
    if (!normalized) return root;
    let current = root;
    for (const segment of normalized.split("/")) {
      current = await current.getDirectoryHandle(segment, { create });
    }
    return current;
  }

  async getFileHandle(path, { create = false } = {}) {
    const normalized = normalizePath(path);
    if (!normalized) throw new Error("文件路径不能为空");
    const segments = normalized.split("/");
    const fileName = segments.pop();
    const parent = await this.getDirectoryHandle(segments.join("/"), {
      create,
    });
    if (!parent) throw new Error("当前工作区不是本地文件夹");
    return parent.getFileHandle(fileName, { create });
  }

  async list(path = "", { recursive = true } = {}) {
    const normalized = normalizePath(path);
    if (this.kind === "file-system-access") {
      const root = await this.getRootHandle();
      const directory = normalized
        ? await this.getDirectoryHandle(normalized, { create: false })
        : root;
      const output = [];
      const walk = async (directoryHandle, prefix) => {
        for await (const [name, handle] of directoryHandle.entries()) {
          if (output.length >= MAX_LIST_ENTRIES) return;
          const entryPath = prefix ? `${prefix}/${name}` : name;
          if (handle.kind === "directory") {
            output.push({
              path: entryPath,
              name,
              kind: "directory",
              size: 0,
            });
            if (recursive) await walk(handle, entryPath);
          } else {
            const file = await handle.getFile();
            output.push({
              path: entryPath,
              name,
              kind: "file",
              size: file.size,
              mime: file.type,
              modifiedAt: file.lastModified,
            });
          }
        }
      };
      await walk(directory, normalized);
      return output;
    }

    const records = await this.storage.listVirtualFiles(
      this.workspaceId,
      normalized
    );
    const direct = recursive
      ? records
      : records.filter(
          (record) => record.path.slice(normalized.length + 1).indexOf("/") < 0
        );
    return direct.map((record) => ({
      path: record.path,
      name: record.name,
      kind: "file",
      size: record.size,
      mime: record.mime,
      modifiedAt: record.updatedAt,
    }));
  }

  async readFile(path) {
    const normalized = normalizePath(path);
    if (this.kind === "file-system-access") {
      const handle = await this.getFileHandle(normalized);
      return handle.getFile();
    }
    const record = await this.storage.getVirtualFile(
      this.workspaceId,
      normalized
    );
    if (!record) throw new Error(`文件不存在：${normalized}`);
    return record.blob;
  }

  async readText(path) {
    const normalized = normalizePath(path);
    if (this.kind === "file-system-access") {
      const file = await this.readFile(normalized);
      return file.text();
    }
    const record = await this.storage.getVirtualFile(
      this.workspaceId,
      normalized
    );
    if (!record) throw new Error(`文件不存在：${normalized}`);
    return record.blob.text();
  }

  async writeFile(path, content, options = {}) {
    const normalized = normalizePath(path);
    if (!normalized) throw new Error("文件路径不能为空");
    const blob =
      content instanceof Blob
        ? content
        : new Blob([String(content)], {
            type: options.mime || "text/plain;charset=utf-8",
          });
    if (this.kind === "file-system-access") {
      const handle = await this.getFileHandle(normalized, { create: true });
      const writable = await handle.createWritable();
      try {
        await writable.write(blob);
      } finally {
        await writable.close();
      }
      return {
        path: normalized,
        size: blob.size,
        mime: blob.type,
      };
    }
    const record = await this.storage.putVirtualFile(
      this.workspaceId,
      normalized,
      blob,
      {
        mime: options.mime || blob.type || "text/plain",
        kind: options.kind || (isTextPath(normalized) ? "text" : "binary"),
      }
    );
    return {
      path: normalized,
      size: record.size,
      mime: record.mime,
    };
  }

  async exists(path) {
    try {
      await this.readFile(path);
      return true;
    } catch {
      return false;
    }
  }

  async deleteFile(path) {
    const normalized = normalizePath(path);
    if (this.kind === "file-system-access") {
      const segments = normalized.split("/");
      const name = segments.pop();
      const parent = await this.getDirectoryHandle(segments.join("/"), {
        create: false,
      });
      await parent.removeEntry(name, { recursive: false });
      return;
    }
    await this.storage.deleteVirtualFile(this.workspaceId, normalized);
  }

  async search(query, { path = "", maxResults = 100 } = {}) {
    const needle = String(query || "").trim();
    if (!needle) return [];
    const files = await this.list(path, { recursive: true });
    const results = [];
    for (const entry of files) {
      if (results.length >= maxResults) break;
      if (entry.kind !== "file" || !entry.name.includes(needle)) {
        if (entry.kind !== "file" || !isTextPath(entry.path)) continue;
        if (entry.size > MAX_SEARCH_FILE_BYTES) continue;
        let text = "";
        try {
          text = await this.readText(entry.path);
        } catch {
          continue;
        }
        const lines = text.split(/\r\n|\r|\n/);
        for (let index = 0; index < lines.length; index += 1) {
          if (!lines[index].includes(needle)) continue;
          results.push({
            path: entry.path,
            line: index + 1,
            text: lines[index].slice(0, 500),
          });
          if (results.length >= maxResults) break;
        }
      } else {
        results.push({
          path: entry.path,
          line: 0,
          text: "文件名匹配",
        });
      }
    }
    return results;
  }

  async importFiles(fileList, basePath = "imports") {
    const imported = [];
    for (const file of fileList) {
      const relative = String(
        file.webkitRelativePath || file.name || "unnamed"
      ).replace(/^\/+/, "");
      const path = normalizePath(`${basePath}/${relative}`);
      await this.writeFile(path, file, {
        mime: file.type || "application/octet-stream",
        kind: file.type.startsWith("text/") || isTextPath(path) ? "text" : "binary",
      });
      imported.push({
        path,
        size: file.size,
        displaySize: formatBytes(file.size),
      });
    }
    return imported;
  }

  async readWorkspaceInstructions(maxBytes = 32768) {
    for (const path of ["AGENTS.md", "README.md", "README.zh.md"]) {
      try {
        const text = await this.readText(path);
        if (text) return text.slice(0, maxBytes);
      } catch {
        // Try the next conventional instruction file.
      }
    }
    return "";
  }
}

export { formatBytes, isTextPath, normalizePath };
