const DB_NAME = "dsh-browser-harness";
const DB_VERSION = 2;

export const DEFAULT_WORKSPACE_ID = "default-workspace";
export const SESSION_WORKSPACE_PREFIX = "session-";

export const sessionWorkspaceId = (sessionId) => {
  const id = String(sessionId || "").trim();
  if (!id) throw new Error("会话 ID 不能为空");
  return `${SESSION_WORKSPACE_PREFIX}${id}`;
};

export const ensureSessionWorkspace = async (
  storage,
  sessionId,
  { title = "新对话" } = {}
) => {
  const id = sessionWorkspaceId(sessionId);
  const existing = await storage.getWorkspace(id);
  if (existing) {
    const sessionIds = Array.isArray(existing.sessionIds)
      ? existing.sessionIds
      : [];
    if (sessionIds.includes(String(sessionId))) return existing;
    return storage.saveWorkspace({
      ...existing,
      sessionIds: [String(sessionId), ...sessionIds],
    });
  }
  return storage.saveWorkspace({
    id,
    name: title || "对话工作区",
    kind: "indexeddb",
    path: `/browser/${id}`,
    sessionIds: [String(sessionId)],
    createdAt: now(),
    updatedAt: now(),
  });
};

const requestAsPromise = (request) =>
  new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

const transactionAsPromise = (transaction) =>
  new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
  });

const now = () => Date.now();

export class HarnessStorage {
  constructor(name = DB_NAME) {
    this.name = name;
    this.database = null;
  }

  async open() {
    if (this.database) return this;
    this.database = await new Promise((resolve, reject) => {
      const request = indexedDB.open(this.name, DB_VERSION);
      request.onupgradeneeded = () => {
        const database = request.result;

        if (!database.objectStoreNames.contains("settings")) {
          database.createObjectStore("settings", { keyPath: "key" });
        }

        if (!database.objectStoreNames.contains("sessions")) {
          const store = database.createObjectStore("sessions", {
            keyPath: "id",
          });
          store.createIndex("updatedAt", "updatedAt");
          store.createIndex("workspaceId", "workspaceId");
        }

        if (!database.objectStoreNames.contains("messages")) {
          const store = database.createObjectStore("messages", {
            keyPath: "id",
          });
          store.createIndex("sessionId", "sessionId");
          store.createIndex("sessionSequence", ["sessionId", "sequence"]);
        }

        if (!database.objectStoreNames.contains("checkpoints")) {
          const store = database.createObjectStore("checkpoints", {
            keyPath: "id",
          });
          store.createIndex("sessionId", "sessionId");
          store.createIndex("createdAt", "createdAt");
        }

        if (!database.objectStoreNames.contains("workspaces")) {
          database.createObjectStore("workspaces", { keyPath: "id" });
        }

        if (!database.objectStoreNames.contains("files")) {
          const store = database.createObjectStore("files", {
            keyPath: "id",
          });
          store.createIndex("workspaceId", "workspaceId");
          store.createIndex("workspacePath", ["workspaceId", "path"]);
        }

        if (!database.objectStoreNames.contains("directoryHandles")) {
          database.createObjectStore("directoryHandles", {
            keyPath: "workspaceId",
          });
        }

        if (!database.objectStoreNames.contains("sessionEvents")) {
          const store = database.createObjectStore("sessionEvents", {
            keyPath: "id",
          });
          store.createIndex("sessionId", "sessionId");
          store.createIndex("sessionSequence", ["sessionId", "seq"]);
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });

    const workspaces = await this.listWorkspaces();
    if (!workspaces.length) {
      await this.saveWorkspace({
        id: DEFAULT_WORKSPACE_ID,
        name: "默认虚拟工作区",
        kind: "indexeddb",
        createdAt: now(),
        updatedAt: now(),
      });
    }
    return this;
  }

  close() {
    this.database?.close();
    this.database = null;
  }

  store(name, mode = "readonly") {
    if (!this.database) throw new Error("IndexedDB is not open");
    return this.database.transaction(name, mode).objectStore(name);
  }

  async getSetting(key, fallback = null) {
    const record = await requestAsPromise(this.store("settings").get(key));
    return record ? record.value : fallback;
  }

  async setSetting(key, value) {
    const store = this.store("settings", "readwrite");
    await requestAsPromise(store.put({ key, value, updatedAt: now() }));
  }

  async listWorkspaces() {
    const records = await requestAsPromise(this.store("workspaces").getAll());
    return records.sort((left, right) => left.createdAt - right.createdAt);
  }

  async getWorkspace(id) {
    return requestAsPromise(this.store("workspaces").get(id));
  }

  async saveWorkspace(workspace) {
    const value = {
      ...workspace,
      createdAt: workspace.createdAt || now(),
      updatedAt: now(),
    };
    await requestAsPromise(this.store("workspaces", "readwrite").put(value));
    return value;
  }

  async deleteWorkspace(id) {
    if (id === DEFAULT_WORKSPACE_ID) {
      throw new Error("默认工作区不能删除");
    }
    const database = this.database;
    const transaction = database.transaction(
      ["workspaces", "files", "directoryHandles"],
      "readwrite"
    );
    transaction.objectStore("workspaces").delete(id);
    transaction.objectStore("directoryHandles").delete(id);
    const fileStore = transaction.objectStore("files");
    const index = fileStore.index("workspaceId");
    const files = await requestAsPromise(index.getAllKeys(id));
    for (const key of files) fileStore.delete(key);
    await transactionAsPromise(transaction);
  }

  async saveDirectoryHandle(workspaceId, handle) {
    await requestAsPromise(
      this.store("directoryHandles", "readwrite").put({
        workspaceId,
        handle,
        updatedAt: now(),
      })
    );
  }

  async getDirectoryHandle(workspaceId) {
    const record = await requestAsPromise(
      this.store("directoryHandles").get(workspaceId)
    );
    return record?.handle || null;
  }

  async listSessions() {
    const records = await requestAsPromise(this.store("sessions").getAll());
    return records.sort((left, right) => right.updatedAt - left.updatedAt);
  }

  async getSession(id) {
    return requestAsPromise(this.store("sessions").get(id));
  }

  async saveSession(session) {
    const value = { ...session, updatedAt: session.updatedAt || now() };
    await requestAsPromise(this.store("sessions", "readwrite").put(value));
    return value;
  }

  async deleteSession(id) {
    const transaction = this.database.transaction(
      ["sessions", "messages", "checkpoints", "sessionEvents"],
      "readwrite"
    );
    transaction.objectStore("sessions").delete(id);
    const messageStore = transaction.objectStore("messages");
    const checkpointStore = transaction.objectStore("checkpoints");
    const eventStore = transaction.objectStore("sessionEvents");
    const messageKeys = await requestAsPromise(
      messageStore.index("sessionId").getAllKeys(id)
    );
    const checkpointKeys = await requestAsPromise(
      checkpointStore.index("sessionId").getAllKeys(id)
    );
    const eventKeys = await requestAsPromise(
      eventStore.index("sessionId").getAllKeys(id)
    );
    for (const key of messageKeys) messageStore.delete(key);
    for (const key of checkpointKeys) checkpointStore.delete(key);
    for (const key of eventKeys) eventStore.delete(key);
    await transactionAsPromise(transaction);
  }

  async saveMessage(message) {
    const value = { ...message, persistedAt: now() };
    await requestAsPromise(this.store("messages", "readwrite").put(value));
    return value;
  }

  async saveMessages(messages) {
    if (!messages.length) return;
    const transaction = this.database.transaction("messages", "readwrite");
    const store = transaction.objectStore("messages");
    for (const message of messages) {
      store.put({ ...message, persistedAt: now() });
    }
    await transactionAsPromise(transaction);
  }

  async listMessages(sessionId) {
    const records = await requestAsPromise(
      this.store("messages").index("sessionId").getAll(sessionId)
    );
    return records.sort((left, right) => left.sequence - right.sequence);
  }

  async deleteMessage(id) {
    await requestAsPromise(this.store("messages", "readwrite").delete(id));
  }

  async saveCheckpoint(sessionId, label, messages) {
    const checkpoint = {
      id: crypto.randomUUID(),
      sessionId,
      label,
      messages: structuredClone(messages),
      createdAt: now(),
    };
    await requestAsPromise(
      this.store("checkpoints", "readwrite").put(checkpoint)
    );
    return checkpoint;
  }

  async listCheckpoints(sessionId) {
    const records = await requestAsPromise(
      this.store("checkpoints").index("sessionId").getAll(sessionId)
    );
    return records.sort((left, right) => right.createdAt - left.createdAt);
  }

  sessionEventId(sessionId, seq) {
    return `${sessionId}:${String(seq).padStart(16, "0")}`;
  }

  async saveSessionEvents(sessionId, events) {
    if (!events.length) return;
    const transaction = this.database.transaction(
      "sessionEvents",
      "readwrite"
    );
    const store = transaction.objectStore("sessionEvents");
    for (const event of events) {
      store.put({
        id: this.sessionEventId(sessionId, event.seq),
        sessionId,
        seq: event.seq,
        event,
        persistedAt: now(),
      });
    }
    await transactionAsPromise(transaction);
  }

  async listSessionEvents(sessionId) {
    const records = await requestAsPromise(
      this.store("sessionEvents").index("sessionId").getAll(sessionId)
    );
    return records
      .sort((left, right) => left.seq - right.seq)
      .map((record) => record.event);
  }

  async clearSessionEvents(sessionId) {
    const store = this.store("sessionEvents", "readwrite");
    const keys = await requestAsPromise(
      store.index("sessionId").getAllKeys(sessionId)
    );
    for (const key of keys) store.delete(key);
  }

  fileRecordId(workspaceId, path) {
    return `${workspaceId}:${path}`;
  }

  async putVirtualFile(workspaceId, path, data, metadata = {}) {
    const blob =
      data instanceof Blob
        ? data
        : new Blob([String(data)], {
            type: metadata.mime || "text/plain;charset=utf-8",
          });
    const record = {
      id: this.fileRecordId(workspaceId, path),
      workspaceId,
      path,
      name: path.split("/").at(-1) || path,
      kind: metadata.kind || (blob.type.startsWith("text/") ? "text" : "binary"),
      mime: metadata.mime || blob.type || "application/octet-stream",
      size: blob.size,
      blob,
      createdAt: metadata.createdAt || now(),
      updatedAt: now(),
    };
    await requestAsPromise(this.store("files", "readwrite").put(record));
    return record;
  }

  async getVirtualFile(workspaceId, path) {
    return requestAsPromise(
      this.store("files").get(this.fileRecordId(workspaceId, path))
    );
  }

  async listVirtualFiles(workspaceId, prefix = "") {
    const records = await requestAsPromise(
      this.store("files").index("workspaceId").getAll(workspaceId)
    );
    const normalized = prefix.replace(/^\/+|\/+$/g, "");
    return records
      .filter(
        (record) =>
          !normalized ||
          record.path === normalized ||
          record.path.startsWith(`${normalized}/`)
      )
      .sort((left, right) => left.path.localeCompare(right.path, "zh-CN"));
  }

  async deleteVirtualFile(workspaceId, path) {
    await requestAsPromise(
      this.store("files", "readwrite").delete(
        this.fileRecordId(workspaceId, path)
      )
    );
  }

  async clearVirtualWorkspace(workspaceId) {
    const fileStore = this.store("files", "readwrite");
    const keys = await requestAsPromise(
      fileStore.index("workspaceId").getAllKeys(workspaceId)
    );
    for (const key of keys) fileStore.delete(key);
  }

  async estimateUsage() {
    if (!navigator.storage?.estimate) return null;
    return navigator.storage.estimate();
  }
}
