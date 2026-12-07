import {
  HarnessStorage,
  DEFAULT_WORKSPACE_ID,
  ensureSessionWorkspace,
} from "./idb.js";
import { BrowserHarnessRuntime } from "./runtime.js";
import {
  DEEPSEEK_SETTINGS_SCHEMA,
  LOCALE_SETTINGS_SCHEMA,
  THEME_SETTINGS_SCHEMA,
  WELCOME_SETTINGS_SCHEMA,
} from "./schemas.js";

const PROVIDER_ID = "deepseek-official";
const API_KEY_REF = "DS_BROWSER_HARNESS_API_KEY";
const SETTINGS_STORAGE_KEY = "browser-harness.settings";
const CREDENTIAL_STORAGE_PREFIX = "browser-harness.credential.";
const ARCHIVED_STORAGE_KEY = "browser-harness.archived-sessions";
const DB_SESSION_EVENT_FLUSH_MS = 120;

const DEFAULT_MODELS = [
  {
    id: "deepseek-flash",
    name: "DS Browser Harness Flash",
    description: "低延迟快速模型",
    contextWindow: 128000,
  },
  {
    id: "deepseek-v4-pro",
    name: "DS Browser Harness-V4-Pro",
    description: "深度推理模型",
    contextWindow: 128000,
  },
];

const LEGACY_MODEL_ALIASES = {
  "deepseek-v4-flash": "deepseek-flash",
  "deepseek-chat": "deepseek-flash",
  "deepseek-reasoner": "deepseek-v4-pro",
};

const normalizeModelId = (model) =>
  LEGACY_MODEL_ALIASES[model] || model || DEFAULT_MODELS[0].id;

const DEFAULT_SETTINGS = {
  apiKeyEnv: API_KEY_REF,
  baseURL: "https://api.deepseek.com",
  apiFormat: "openai",
  thinking: "disabled",
  reasoningEffort: "high",
  maxTokens: 8192,
  defaultContextWindow: 128000,
  models: DEFAULT_MODELS.map(({ description: _description, ...model }) => model),
  streamIdleTimeoutMs: 300000,
  welcomeNoticeVersion: "",
  revision: 0,
  theme: { preference: "system" },
  locale: {},
};

const clone = (value) => structuredClone(value);
const now = () => Date.now();
const uuid = () => crypto.randomUUID();
const rpcRequest = (payload) => ({ rpcId: uuid(), payload });
const okResponse = (value) => ({
  rpcId: uuid(),
  result: { ok: true, value },
});
const errorResponse = (code, message, details = {}) => ({
  rpcId: uuid(),
  result: {
    ok: false,
    error: {
      code,
      message,
      details,
    },
  },
});

const errorMessage = (error) =>
  error instanceof Error ? error.message : String(error);

const textOf = (content) => {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block) => block?.type === "text")
    .map((block) => block.text || "")
    .join("");
};

const estimateImageBytes = (data) =>
  Math.max(
    1,
    Math.floor(data.length * 0.75) -
      (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0)
  );

const usageToSessionUsage = (usage) => {
  if (!usage) return undefined;
  return {
    inputTokens: Number(
      usage.inputTokens ??
        usage.input_tokens ??
        usage.prompt_tokens ??
        0
    ),
    outputTokens: Number(
      usage.outputTokens ??
        usage.output_tokens ??
        usage.completion_tokens ??
        0
    ),
    cacheReadTokens: Number(
      usage.cacheReadTokens ??
        usage.cache_read_input_tokens ??
        0
    ),
    cacheWriteTokens: Number(
      usage.cacheWriteTokens ??
        usage.cache_creation_input_tokens ??
        0
    ),
    reasoningTokens: Number(usage.reasoningTokens ?? 0),
  };
};

const modelContent = (message) => {
  const content = [];
  if (message.reasoning) {
    content.push({ type: "reasoning", text: message.reasoning });
  }
  if (message.content) {
    content.push({ type: "text", text: message.content });
  }
  for (const call of message.toolCalls || []) {
    content.push({
      type: "tool-call",
      id: call.id,
      name: call.name,
      arguments: JSON.stringify(call.input || {}),
    });
  }
  return content;
};

const userMessageObject = (message, content) => ({
  id: message.id,
  role: "user",
  content,
  source: { kind: "user" },
});

const assistantMessageObject = (message, session) => ({
  id: message.id,
  role: "assistant",
  content: modelContent(message),
  source: {
    kind: "model",
    provider: PROVIDER_ID,
    model: normalizeModelId(session.model),
  },
});

const toolResultMessageObject = (message, call) => ({
  id: message.id,
  role: "user",
  content: [
    {
      type: "tool-result",
      toolCallId: call.id,
      content: [{ type: "text", text: String(message.content || "") }],
      isError: Boolean(message.isError),
    },
  ],
  source: { kind: "tool", callId: call.id },
});

class AsyncQueue {
  items = [];
  waiters = [];
  ended = false;

  push(value) {
    if (this.ended) return;
    const waiter = this.waiters.shift();
    if (waiter) waiter.resolve(value);
    else this.items.push(value);
  }

  end() {
    this.ended = true;
    for (const waiter of this.waiters.splice(0)) waiter.resolve(undefined);
  }

  next(signal) {
    if (signal.aborted) return Promise.reject(signal.reason);
    if (this.items.length > 0) return Promise.resolve(this.items.shift());
    if (this.ended) return Promise.resolve(undefined);
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject };
      this.waiters.push(waiter);
      signal.addEventListener(
        "abort",
        () => {
          const index = this.waiters.indexOf(waiter);
          if (index >= 0) this.waiters.splice(index, 1);
          reject(signal.reason || new DOMException("已取消", "AbortError"));
        },
        { once: true }
      );
    });
  }
}

export class BrowserHarnessIntegration {
  storage = new HarnessStorage();
  runtime = null;
  settings = clone(DEFAULT_SETTINGS);
  apiKey = "";
  archivedSessionIds = [];
  logs = new Map();
  pendingEvents = new Map();
  persistTimers = new Map();
  activeTurns = new Map();
  pendingUserContent = new Map();
  pendingHandles = new Map();
  attachments = new Map();
  titleBySession = new Map();
  muxListeners = new Set();
  hostListeners = new Set();
  readyPromise = null;

  async ready() {
    if (this.readyPromise) return this.readyPromise;
    this.readyPromise = this.initialize();
    return this.readyPromise;
  }

  async initialize() {
    await this.storage.open();
    this.settings = {
      ...DEFAULT_SETTINGS,
      ...(await this.storage.getSetting(SETTINGS_STORAGE_KEY, {})),
    };
    const storedModels = Array.isArray(this.settings.models)
      ? this.settings.models
      : [];
    const migratedModels = [];
    const seenModels = new Set();
    for (const model of storedModels) {
      const id = normalizeModelId(model.id);
      if (!id || seenModels.has(id)) continue;
      const known = DEFAULT_MODELS.find((candidate) => candidate.id === id);
      seenModels.add(id);
      migratedModels.push({
        ...model,
        id,
        name: known?.name || model.name || id,
        contextWindow:
          Number(model.contextWindow) ||
          known?.contextWindow ||
          DEFAULT_SETTINGS.defaultContextWindow,
      });
    }
    if (migratedModels.length === 0) {
      migratedModels.push(...DEFAULT_SETTINGS.models);
    }
    this.settings.models = migratedModels;
    this.settings.theme = {
      ...DEFAULT_SETTINGS.theme,
      ...(this.settings.theme || {}),
    };
    this.settings.locale = this.settings.locale || {};
    const credentialSetting = `${CREDENTIAL_STORAGE_PREFIX}${API_KEY_REF}`;
    this.apiKey = String(
      (await this.storage.getSetting(credentialSetting, "")) || ""
    );
    const bootApiKey = String(
      globalThis.__BROWSER_HARNESS_BOOT_API_KEY__ || ""
    ).trim();
    if (!this.apiKey && bootApiKey) {
      this.apiKey = bootApiKey;
      await this.storage.setSetting(credentialSetting, bootApiKey);
    }
    if (!this.apiKey) {
      try {
        const serverBase =
          globalThis.__BROWSER_HARNESS_SERVER_URL__ || location.origin;
        const response = await fetch(
          new URL("/__browser-harness/credential", serverBase),
          {
            cache: "no-store",
            headers: {
              "x-browser-harness-bootstrap": "1",
            },
          }
        );
        if (response.ok) {
          const bootstrap = await response.json();
          if (
            bootstrap?.ref === API_KEY_REF &&
            bootstrap?.configured === true &&
            typeof bootstrap.value === "string" &&
            bootstrap.value.trim()
          ) {
            this.apiKey = bootstrap.value.trim();
            await this.storage.setSetting(credentialSetting, this.apiKey);
          }
        }
      } catch {
        // A plain static host has no credential bridge; manual settings remain available.
      }
    }
    this.archivedSessionIds = await this.storage.getSetting(
      ARCHIVED_STORAGE_KEY,
      []
    );
    await this.storage.setSetting(SETTINGS_STORAGE_KEY, this.settings);
    const storedSessions = await this.storage.listSessions();
    for (const session of storedSessions) {
      let changed = false;
      const normalized = normalizeModelId(session.model);
      if (normalized !== session.model) {
        session.model = normalized;
        changed = true;
      }
      if (
        !session.workspaceId ||
        session.workspaceId === DEFAULT_WORKSPACE_ID
      ) {
        const workspace = await ensureSessionWorkspace(
          this.storage,
          session.id,
          { title: session.title }
        );
        session.workspaceId = workspace.id;
        changed = true;
      }
      if (changed) {
        session.updatedAt = Date.now();
        await this.storage.saveSession(session);
      }
    }
    this.runtime = new BrowserHarnessRuntime(this.storage, {
      apiFormat: this.settings.apiFormat || "openai",
      baseUrl: this.settings.baseURL,
      model: this.settings.models?.[0]?.id || DEFAULT_MODELS[0].id,
      maxTokens: this.settings.maxTokens,
      thinking: this.settings.thinking === "enabled",
      permissionMode: "workspace-write",
    });
    this.runtime.setApiKey(this.apiKey);
    this.runtime.subscribe((notification) => {
      void this.onRuntimeNotification(notification);
    });
    await this.runtime.initialize();
    this.installLifecyclePersistence();
    return this;
  }

  installLifecyclePersistence() {
    const flush = () => {
      for (const sessionId of this.pendingEvents.keys()) {
        void this.flushEvents(sessionId);
      }
    };
    window.addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") flush();
    });
  }

  publishMux(frame) {
    for (const listener of this.muxListeners) listener.push(frame);
  }

  publishHost(frame) {
    for (const listener of this.hostListeners) listener.push(frame);
  }

  currentConfig() {
    return {
      apiFormat: this.settings.apiFormat || "openai",
      baseUrl: this.settings.baseURL,
      model: this.settings.models?.[0]?.id || DEFAULT_MODELS[0].id,
      maxTokens: Number(this.settings.maxTokens) || 8192,
      thinking: this.settings.thinking === "enabled",
    };
  }

  async saveSettings() {
    await this.storage.setSetting(SETTINGS_STORAGE_KEY, this.settings);
    if (this.runtime) {
      this.runtime.updateConfig(this.currentConfig());
      this.runtime.setApiKey(this.apiKey);
    }
  }

  workspaceViewOf(workspace, sessions = []) {
    const sessionIds = Array.isArray(workspace.sessionIds)
      ? workspace.sessionIds
      : sessions
          .filter((session) => session.workspaceId === workspace.id)
          .sort((left, right) => right.updatedAt - left.updatedAt)
          .map((session) => session.id);
    return {
      workspaceId: workspace.id,
      path:
        workspace.path ||
        (workspace.id === DEFAULT_WORKSPACE_ID
          ? `/browser/${DEFAULT_WORKSPACE_ID}`
          : `/browser/${workspace.id}`),
      title: workspace.name || workspace.title || "浏览器工作区",
      sessionIds,
      createdAt: new Date(workspace.createdAt || now()).toISOString(),
      updatedAt: new Date(workspace.updatedAt || now()).toISOString(),
    };
  }

  async workspaceList() {
    await this.ready();
    const [workspaces, sessions] = await Promise.all([
      this.storage.listWorkspaces(),
      this.storage.listSessions(),
    ]);
    const ordered = [...workspaces].sort((left, right) => {
      const leftOrder = Number(left.sortOrder ?? left.createdAt ?? 0);
      const rightOrder = Number(right.sortOrder ?? right.createdAt ?? 0);
      return leftOrder - rightOrder;
    });
    return ordered.map((workspace) =>
      this.workspaceViewOf(workspace, sessions)
    );
  }

  async ensureWorkspaceRecord(workspaceId) {
    const existing = await this.storage.getWorkspace(workspaceId);
    if (existing) return existing;
    return this.storage.saveWorkspace({
      id: workspaceId,
      name: "浏览器工作区",
      kind: "indexeddb",
      path: `/browser/${workspaceId}`,
      createdAt: now(),
      updatedAt: now(),
    });
  }

  async loadLog(sessionId) {
    const cached = this.logs.get(sessionId);
    if (cached) return cached;
    let events = await this.storage.listSessionEvents(sessionId);
    if (events.length === 0) {
      events = await this.reconstructEvents(sessionId);
      if (events.length > 0) {
        await this.storage.saveSessionEvents(sessionId, events);
      }
    }
    this.logs.set(sessionId, events);
    return events;
  }

  async reconstructEvents(sessionId) {
    const session = await this.storage.getSession(sessionId);
    if (!session) return [];
    const messages = await this.storage.listMessages(sessionId);
    const events = [];
    let turn = 0;
    let step = -1;
    let turnOpen = false;
    let stepOpen = false;
    let pendingCalls = new Set();
    const push = (data) => {
      const event = { ...data, seq: events.length, time: now() };
      events.push(event);
      return event;
    };
    const closeStep = () => {
      if (!stepOpen) return;
      push({ type: "step/end", data: { turn, step } });
      stepOpen = false;
      pendingCalls = new Set();
    };
    const closeTurn = (reason = { kind: "completed" }) => {
      closeStep();
      if (!turnOpen) return;
      push({ type: "turn/end", data: { turn, reason } });
      turnOpen = false;
    };

    for (const message of messages) {
      if (message.role === "user") {
        closeTurn();
        turn += 1;
        step = -1;
        turnOpen = true;
        push({ type: "turn/start", data: { turn } });
        push({
          type: "user/message",
          surfaceOp: "append",
          data: userMessageObject(message, [
            { type: "text", text: String(message.content || "") },
          ]),
        });
        continue;
      }
      if (message.role === "assistant") {
        if (!turnOpen) {
          turn += 1;
          turnOpen = true;
          push({ type: "turn/start", data: { turn } });
        }
        closeStep();
        step += 1;
        stepOpen = true;
        push({ type: "step/start", data: { turn, step } });
        if (message.reasoning) {
          push({
            type: "assistant/chunk",
            data: {
              turn,
              step,
              chunk: {
                type: "block-end",
                index: 0,
                block: { type: "reasoning", text: message.reasoning },
              },
            },
          });
        }
        if (message.content) {
          push({
            type: "assistant/chunk",
            data: {
              turn,
              step,
              chunk: {
                type: "block-end",
                index: message.reasoning ? 1 : 0,
                block: { type: "text", text: message.content },
              },
            },
          });
        }
        push({
          type: "assistant/message",
          surfaceOp: "append",
          data: {
            turn,
            step,
            message: assistantMessageObject(message, session),
            ...(message.usage
              ? { usage: usageToSessionUsage(message.usage) }
              : {}),
          },
        });
        for (const call of message.toolCalls || []) {
          pendingCalls.add(call.id);
          push({
            type: "tool/call",
            data: {
              turn,
              step,
              callId: call.id,
              name: call.name,
              arguments: JSON.stringify(call.input || {}),
            },
          });
        }
        if (pendingCalls.size === 0) closeStep();
        continue;
      }
      if (message.role === "tool") {
        const call = {
          id: message.toolCallId,
          name: message.name,
        };
        push({
          type: "tool/result",
          surfaceOp: "append",
          data: {
            turn,
            step,
            message: toolResultMessageObject(message, call),
          },
        });
        pendingCalls.delete(call.id);
        if (pendingCalls.size === 0) closeStep();
      }
    }
    closeTurn({ kind: "aborted", reason: { kind: "user" } });
    return events;
  }

  appendEvent(sessionId, data, { immediate = false } = {}) {
    const log = this.logs.get(sessionId);
    if (!log) {
      throw new Error(`会话 ${sessionId} 的事件日志尚未加载`);
    }
    const event = { ...data, seq: log.length, time: now() };
    log.push(event);
    const pending = this.pendingEvents.get(sessionId) || [];
    pending.push(event);
    this.pendingEvents.set(sessionId, pending);
    this.publishMux({ type: "session/event", sessionId, event });
    if (event.type === "session/title") {
      this.publishMux({
        type: "session/projection",
        sessionId,
        key: "title",
        value: event.data.title,
        seq: event.seq,
      });
    }
    if (immediate) void this.flushEvents(sessionId);
    else this.scheduleEventFlush(sessionId);
    return event;
  }

  scheduleEventFlush(sessionId) {
    if (this.persistTimers.has(sessionId)) return;
    const timer = window.setTimeout(() => {
      this.persistTimers.delete(sessionId);
      void this.flushEvents(sessionId);
    }, DB_SESSION_EVENT_FLUSH_MS);
    this.persistTimers.set(sessionId, timer);
  }

  async flushEvents(sessionId) {
    const timer = this.persistTimers.get(sessionId);
    if (timer) window.clearTimeout(timer);
    this.persistTimers.delete(sessionId);
    const pending = this.pendingEvents.get(sessionId) || [];
    if (pending.length === 0) return;
    this.pendingEvents.delete(sessionId);
    try {
      await this.storage.saveSessionEvents(sessionId, pending);
    } catch (error) {
      console.error("保存会话事件失败", error);
      const retry = this.pendingEvents.get(sessionId) || [];
      this.pendingEvents.set(sessionId, [...pending, ...retry]);
    }
  }

  async ensureTitle(sessionId, session, sourceKind = "fallback") {
    const log = await this.loadLog(sessionId);
    const latestTitle = [...log]
      .reverse()
      .find((event) => event.type === "session/title")?.data?.title;
    const desired = String(session?.title || "").trim();
    if (!desired || desired === latestTitle) return latestTitle;
    const messageSeqs = log
      .filter((event) => event.type === "user/message")
      .map((event) => event.seq);
    const event = this.appendEvent(sessionId, {
      type: "session/title",
      data: {
        title: desired,
        messageSeqs: sourceKind === "user" ? [] : messageSeqs.slice(-1),
        source:
          sourceKind === "user"
            ? { kind: "user" }
            : { kind: "fallback" },
      },
    });
    this.titleBySession.set(sessionId, desired);
    return event.data.title;
  }

  async projectionValues(sessionId, session) {
    const log = await this.loadLog(sessionId);
    const title =
      [...log]
        .reverse()
        .find((event) => event.type === "session/title")?.data?.title ||
      session?.title ||
      null;
    const usage = { inputTokens: 0, outputTokens: 0 };
    let turns = 0;
    let steps = 0;
    let lastTurn = -1;
    let lastContextWindow = this.settings.defaultContextWindow || 128000;
    for (const event of log) {
      if (event.type === "assistant/message" && event.data.usage) {
        usage.inputTokens += event.data.usage.inputTokens || 0;
        usage.outputTokens += event.data.usage.outputTokens || 0;
      }
      if (event.type === "step/end") {
        steps += 1;
        if (lastTurn !== event.data.turn) {
          turns += 1;
          lastTurn = event.data.turn;
        }
      }
      if (
        event.type === "request/context" &&
        Number(event.data.contextWindow) > 0
      ) {
        lastContextWindow = event.data.contextWindow;
      }
    }
    return {
      title,
      todos: null,
      permissions: {
        options: [{ value: "workspace-write", name: "workspace-write" }],
        currentValue: "workspace-write",
      },
      plan: { active: false, pending: null },
      goal: null,
      tokenUsage: {
        uncachedInputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      },
      contextPressure: {
        pressureTokens: usage.inputTokens + usage.outputTokens,
        contextWindow: lastContextWindow,
      },
      contextBreakdown: {
        systemTokens: 0,
        toolsTokens: 0,
        messageTokens: usage.inputTokens,
      },
      sessionStats: {
        turns,
        steps,
        llmMs: 0,
        toolMs: 0,
        ttftMs: 0,
        ttftSteps: 0,
        decodeMs: 0,
        decodeTokens: usage.outputTokens,
      },
      imageLimits: {
        maxImageBytes: 8 * 1024 * 1024,
        maxImagesPerMessage: 20,
        maxMessageImageBytes: 64 * 1024 * 1024,
        maxImagePixels: 40000000,
        mediaTypes: ["image/png", "image/jpeg", "image/webp", "image/gif"],
      },
    };
  }

  async sessionSummary(session) {
    const log = await this.loadLog(session.id);
    const values = await this.projectionValues(session.id, session);
    const blank = !log.some(
      (event) =>
        event.type === "turn/start" ||
        (event.type === "user/message" &&
          event.data?.source?.kind === "user")
    );
    const workspace = await this.ensureWorkspaceRecord(
      session.workspaceId || DEFAULT_WORKSPACE_ID
    );
    return {
      sessionId: session.id,
      updatedAt: session.updatedAt || session.createdAt || now(),
      running: session.status === "running",
      blank,
      cwd: this.workspaceViewOf(workspace).path,
      agentPreset: "browser",
      projections: {
        asOfSeq: Math.max(0, log.length - 1),
        values,
      },
    };
  }

  async startTurn(sessionId, session) {
    const log = await this.loadLog(sessionId);
    let turn = 0;
    for (const event of log) {
      if (typeof event.data?.turn === "number") {
        turn = Math.max(turn, event.data.turn + 1);
      }
    }
    const active = {
      turn,
      step: -1,
      currentAssistantId: null,
      pendingTools: 0,
      blocks: new Map(),
      anyCancelled: false,
    };
    this.activeTurns.set(sessionId, active);
    this.appendEvent(sessionId, { type: "turn/start", data: { turn } });
    this.appendEvent(sessionId, {
      type: "request/context",
      data: {
        provider: PROVIDER_ID,
        model: normalizeModelId(session.model || this.currentConfig().model),
        contextWindow: this.settings.defaultContextWindow || 128000,
      },
    });
    return active;
  }

  async onRuntimeNotification(notification) {
    try {
      const params = notification.params || {};
      if (notification.method === "session.created") {
        const session = params.session;
        if (session) {
          this.publishHost({
            type: "host/session-added",
            sessionId: session.id,
            blank: true,
            cwd: `/browser/${session.workspaceId || DEFAULT_WORKSPACE_ID}`,
            agentPreset: "browser",
          });
        }
        return;
      }
      if (notification.method === "session.deleted") {
        this.publishHost({
          type: "host/session-removed",
          sessionId: params.sessionId,
        });
        return;
      }
      if (notification.method === "session.updated") {
        const session = params.session;
        if (!session) return;
        await this.loadLog(session.id);
        await this.ensureTitle(session.id, session, "fallback");
        return;
      }
      if (notification.method === "session.status") {
        const sessionId = params.sessionId;
        const running = params.status === "running";
        this.publishHost({
          type: "host/session-status",
          sessionId,
          running,
        });
        if (!running) {
          const log = await this.loadLog(sessionId);
          const active = this.activeTurns.get(sessionId);
          if (active) {
            if (active.step >= 0) {
              const stepAlreadyClosed = [...log]
                .reverse()
                .find(
                  (event) =>
                    event.type === "step/start" ||
                    event.type === "step/end"
                );
              if (
                stepAlreadyClosed?.type !== "step/end" ||
                stepAlreadyClosed.data?.step !== active.step
              ) {
                this.appendEvent(sessionId, {
                  type: "step/end",
                  data: { turn: active.turn, step: active.step },
                });
              }
            }
            this.appendEvent(
              sessionId,
              {
                type: "turn/end",
                data: {
                  turn: active.turn,
                  reason: active.anyCancelled
                    ? {
                        kind: "aborted",
                        reason: { kind: "user" },
                      }
                    : { kind: "completed" },
                },
              },
              { immediate: true }
            );
            this.activeTurns.delete(sessionId);
          }
        }
        return;
      }
      if (notification.method === "workspace.changed") {
        const workspace = await this.ensureWorkspaceRecord(
          params.workspaceId || DEFAULT_WORKSPACE_ID
        );
        this.publishHost({
          type: "host/workspace-changed",
          workspace: this.workspaceViewOf(workspace),
        });
        return;
      }
      if (notification.method !== "session.event") return;

      const sessionId = params.sessionId;
      const event = params.event;
      if (!sessionId || !event) return;
      await this.loadLog(sessionId);
      const session = await this.storage.getSession(sessionId);
      if (!session) return;
      if (event.type === "message.created") {
        if (event.message?.role === "user") {
          const content =
            this.pendingUserContent.get(sessionId) || [
              {
                type: "text",
                text: String(event.message.content || ""),
              },
            ];
          this.pendingUserContent.delete(sessionId);
          this.appendEvent(sessionId, {
            type: "user/message",
            surfaceOp: "append",
            data: userMessageObject(event.message, content),
          });
          return;
        }
        if (event.message?.role === "assistant") {
          let active = this.activeTurns.get(sessionId);
          if (!active) {
            active = {
              turn: 1,
              step: -1,
              currentAssistantId: null,
              pendingTools: 0,
              blocks: new Map(),
              anyCancelled: false,
            };
            this.activeTurns.set(sessionId, active);
          }
          active.step += 1;
          active.currentAssistantId = event.message.id;
          active.blocks = new Map();
          active.pendingTools = 0;
          this.appendEvent(sessionId, {
            type: "step/start",
            data: { turn: active.turn, step: active.step },
          });
          return;
        }
      }
      if (event.type === "message.delta") {
        const active = this.activeTurns.get(sessionId);
        if (!active) return;
        const isThinking = event.kind === "thinking";
        const key = isThinking ? "reasoning" : "text";
        if (!active.blocks.has(key)) {
          const index =
            key === "reasoning"
              ? 0
              : active.blocks.has("reasoning")
                ? 1
                : 0;
          active.blocks.set(key, { index, text: "" });
          this.appendEvent(sessionId, {
            type: "assistant/chunk",
            data: {
              turn: active.turn,
              step: active.step,
              chunk: {
                type: "block-start",
                index,
                blockType: key,
              },
            },
          });
        }
        const block = active.blocks.get(key);
        block.text += event.delta;
        this.appendEvent(sessionId, {
          type: "assistant/chunk",
          data: {
            turn: active.turn,
            step: active.step,
            chunk: {
              type: key === "reasoning" ? "reasoning-delta" : "text-delta",
              index: block.index,
              text: event.delta,
            },
          },
        });
        return;
      }
      if (event.type === "message.completed") {
        const active = this.activeTurns.get(sessionId);
        if (!active) return;
        const message = event.message;
        if (message.status === "cancelled") active.anyCancelled = true;
        if (!active.blocks.has("text") && (message.content || message.toolCalls?.length)) {
          const index = active.blocks.has("reasoning") ? 1 : 0;
          active.blocks.set("text", { index, text: "" });
          this.appendEvent(sessionId, {
            type: "assistant/chunk",
            data: {
              turn: active.turn,
              step: active.step,
              chunk: {
                type: "block-start",
                index,
                blockType: "text",
              },
            },
          });
        }
        for (const [kind, block] of active.blocks) {
          const finalText =
            kind === "reasoning" ? message.reasoning || block.text : message.content || block.text;
          this.appendEvent(sessionId, {
            type: "assistant/chunk",
            data: {
              turn: active.turn,
              step: active.step,
              chunk: {
                type: "block-end",
                index: block.index,
                block: {
                  type: kind,
                  text: finalText,
                },
              },
            },
          });
        }
        this.appendEvent(
          sessionId,
          {
            type: "assistant/message",
            surfaceOp: "append",
            data: {
              turn: active.turn,
              step: active.step,
              message: assistantMessageObject(message, session),
              ...(message.usage
                ? { usage: usageToSessionUsage(message.usage) }
                : {}),
            },
          },
          { immediate: message.status !== "streaming" }
        );
        active.pendingTools = (message.toolCalls || []).length;
        if (active.pendingTools === 0) {
          this.appendEvent(sessionId, {
            type: "step/end",
            data: { turn: active.turn, step: active.step },
          });
        }
        if (message.status === "error" && message.error) {
          this.publishHost({
            type: "host/agent-error",
            sessionId,
            message: message.error,
          });
        }
        return;
      }
      if (event.type === "tool.started") {
        const active = this.activeTurns.get(sessionId);
        if (!active) return;
        this.appendEvent(sessionId, {
          type: "tool/call",
          data: {
            turn: active.turn,
            step: active.step,
            callId: event.call.id,
            name: event.call.name,
            arguments: JSON.stringify(event.call.input || {}),
          },
        });
        return;
      }
      if (event.type === "tool.finished") {
        const active = this.activeTurns.get(sessionId);
        if (!active) return;
        this.appendEvent(sessionId, {
          type: "tool/result",
          surfaceOp: "append",
          data: {
            turn: active.turn,
            step: active.step,
            message: toolResultMessageObject(
              event.toolMessage,
              event.call
            ),
            ...(event.isError
              ? { error: { name: "ToolError", code: "tool-failed" } }
              : {}),
          },
        });
        active.pendingTools = Math.max(0, active.pendingTools - 1);
        if (active.pendingTools === 0) {
          this.appendEvent(sessionId, {
            type: "step/end",
            data: { turn: active.turn, step: active.step },
          });
        }
        return;
      }
      if (event.type === "runtime.error") {
        this.publishHost({
          type: "host/agent-error",
          sessionId,
          message: event.message,
        });
      }
    } catch (error) {
      console.error("浏览器 Harness 运行时事件适配失败", error);
    }
  }

  promptContentForRuntime(content) {
    const text = content
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .join("");
    const imageCount = content.filter((part) => part.type === "image").length;
    return text || (imageCount > 0 ? `[已附加 ${imageCount} 张图片]` : "");
  }

  durablePromptContent(content, sessionId) {
    return content.map((part) => {
      if (part.type === "text") return { type: "text", text: part.text };
      const attachmentId = `browser-image:${uuid()}`;
      const attachment = {
        attachmentId,
        mediaType: part.mediaType,
        bytes: estimateImageBytes(part.data),
        width: 1,
        height: 1,
        ...(part.name ? { name: part.name } : {}),
      };
      this.attachments.set(attachmentId, {
        sessionId,
        attachment,
        data: part.data,
      });
      return { type: "image", attachment };
    });
  }

  settingsView(ns) {
    const common = {
      ns,
      applies: "live",
      secrets: [],
      revision: Number(this.settings.revision || 0),
    };
    if (ns === "llm-deepseek") {
      return {
        ...common,
        schema: DEEPSEEK_SETTINGS_SCHEMA,
        value: {
          ...this.settings,
          models: this.settings.models || DEFAULT_SETTINGS.models,
        },
        base: {
          apiKeyEnv: API_KEY_REF,
          baseURL: DEFAULT_SETTINGS.baseURL,
          models: DEFAULT_SETTINGS.models,
        },
        user: this.settings,
        secrets: [{ path: ["apiKey"], set: Boolean(this.apiKey) }],
      };
    }
    if (ns === "ui-onboarding") {
      return {
        ...common,
        schema: WELCOME_SETTINGS_SCHEMA,
        value: {
          welcomeNoticeVersion: this.settings.welcomeNoticeVersion || "",
        },
        base: {},
        user: {
          welcomeNoticeVersion: this.settings.welcomeNoticeVersion || "",
        },
      };
    }
    if (ns === "ui-theme") {
      return {
        ...common,
        schema: THEME_SETTINGS_SCHEMA,
        value: this.settings.theme || { preference: "system" },
        base: { preference: "system" },
        user: this.settings.theme || {},
      };
    }
    if (ns === "ui-locale") {
      return {
        ...common,
        schema: LOCALE_SETTINGS_SCHEMA,
        value: this.settings.locale || {},
        base: {},
        user: this.settings.locale || {},
      };
    }
    return undefined;
  }

  allSettingsViews() {
    return ["llm-deepseek", "ui-onboarding", "ui-theme", "ui-locale"]
      .map((ns) => this.settingsView(ns))
      .filter(Boolean);
  }

  applySettingsPatch(ns, patch) {
    if (!patch || typeof patch !== "object") return;
    if (ns === "llm-deepseek") {
      const next = { ...this.settings, ...patch };
      next.apiKeyEnv = API_KEY_REF;
      this.settings = next;
      return;
    }
    if (ns === "ui-onboarding") {
      if ("welcomeNoticeVersion" in patch) {
        this.settings.welcomeNoticeVersion =
          patch.welcomeNoticeVersion || "";
      }
      return;
    }
    if (ns === "ui-theme") {
      this.settings.theme = { ...this.settings.theme, ...patch };
      return;
    }
    if (ns === "ui-locale") {
      this.settings.locale = { ...this.settings.locale, ...patch };
    }
  }

  applyPathOps(ns, ops) {
    const view = this.settingsView(ns);
    if (!view) throw new Error(`未知设置命名空间：${ns}`);
    const root = clone(
      ns === "ui-theme"
        ? this.settings.theme || {}
        : ns === "ui-locale"
          ? this.settings.locale || {}
          : ns === "ui-onboarding"
            ? {
                welcomeNoticeVersion:
                  this.settings.welcomeNoticeVersion || "",
              }
            : this.settings
    );
    for (const operation of ops) {
      let target = root;
      for (const segment of operation.path.slice(0, -1)) {
        if (!target[segment] || typeof target[segment] !== "object") {
          target[segment] = {};
        }
        target = target[segment];
      }
      const key = operation.path.at(-1);
      if (operation.op === "set") {
        if (operation.path.length === 0) {
          Object.assign(root, operation.value);
        } else {
          target[key] = operation.value;
        }
      } else if (operation.path.length === 0) {
        for (const property of Object.keys(root)) delete root[property];
      } else {
        delete target[key];
      }
    }
    this.applySettingsPatch(ns, root);
  }

  modelGroups() {
    return [
      {
        id: PROVIDER_ID,
        name: "DS Browser Harness",
        models: (this.settings.models || DEFAULT_SETTINGS.models).map(
          (model) => ({
            id: model.id,
            name: model.name || model.id,
            ...(model.description
              ? { description: model.description }
              : {}),
            reasoning: {
              efforts: [
                { id: "off", name: "关闭" },
                { id: "high", name: "高" },
                { id: "max", name: "最大" },
              ],
              defaultEffort: this.settings.reasoningEffort || "high",
            },
          })
        ),
      },
    ];
  }

  api = {
    sessions: {
      list: async () => {
        try {
          await this.ready();
          const sessions = await this.storage.listSessions();
          const items = await Promise.all(
            sessions
              .filter((session) => !this.archivedSessionIds.includes(session.id))
              .map((session) => this.sessionSummary(session))
          );
          return okResponse({
            items: items.sort((left, right) => right.updatedAt - left.updatedAt),
          });
        } catch (error) {
          return errorResponse("internal", errorMessage(error));
        }
      },
      search: async (payload, signal) => {
        try {
          await this.ready();
          if (signal?.aborted) {
            return errorResponse("cancelled", "搜索已取消");
          }
          const query = String(payload?.query || "").trim();
          if (!query) return okResponse({ items: [], hasMore: false });
          const sessions = await this.storage.listSessions();
          const items = [];
          for (const session of sessions) {
            const messages = await this.storage.listMessages(session.id);
            const matched = messages.find((message) =>
              String(message.content || "")
                .toLowerCase()
                .includes(query.toLowerCase())
            );
            if (!matched) continue;
            const source = String(matched.content || "");
            const index = source.toLowerCase().indexOf(query.toLowerCase());
            items.push({
              sessionId: session.id,
              snippet: source.slice(
                Math.max(0, index - 40),
                Math.min(source.length, index + query.length + 80)
              ),
            });
            if (items.length >= 20) break;
          }
          return okResponse({ items, hasMore: items.length >= 20 });
        } catch (error) {
          return errorResponse("internal", errorMessage(error));
        }
      },
      create: async (payload) => {
        try {
          await this.ready();
          const sessionId = payload?.sessionId || uuid();
          let requestedWorkspace = payload?.workspaceId
            ? await this.storage.getWorkspace(payload.workspaceId)
            : undefined;
          if (!requestedWorkspace) {
            requestedWorkspace = await ensureSessionWorkspace(
              this.storage,
              sessionId,
              { title: "新对话" }
            );
          }
          const session = await this.runtime.createSession({
            id: sessionId,
            title: "新对话",
            workspaceId: requestedWorkspace.id,
          });
          const workspace = await this.storage.getWorkspace(
            requestedWorkspace.id
          );
          const sessionIds = Array.isArray(workspace.sessionIds)
            ? workspace.sessionIds
            : [];
          const attachedWorkspace = await this.storage.saveWorkspace({
            ...workspace,
            path:
              workspace.path ||
              `/browser/${workspace.id || DEFAULT_WORKSPACE_ID}`,
            sessionIds: [
              session.id,
              ...sessionIds.filter((id) => id !== session.id),
            ],
          });
          this.publishHost({
            type: "host/workspace-changed",
            workspace: this.workspaceViewOf(attachedWorkspace),
          });
          await this.loadLog(session.id);
          return okResponse({
            sessionId: session.id,
            agentPreset: "browser",
          });
        } catch (error) {
          return errorResponse("internal", errorMessage(error));
        }
      },
      history: async (payload) => {
        try {
          await this.ready();
          const sessionId = payload?.sessionId;
          const session = await this.storage.getSession(sessionId);
          if (!session) {
            return errorResponse(
              "session-not-found",
              `找不到会话 ${sessionId}`,
              { sessionId }
            );
          }
          const log = await this.loadLog(sessionId);
          const maxMessages = Math.max(1, Number(payload?.maxMessages) || 50);
          const beforeSeq =
            typeof payload?.beforeSeq === "number"
              ? payload.beforeSeq
              : log.length;
          let start = Math.max(0, beforeSeq - maxMessages * 4);
          while (
            start > 0 &&
            log[start]?.type !== "turn/start"
          ) {
            start -= 1;
          }
          const events = log.slice(start, beforeSeq).map((event) => ({
            event,
          }));
          const projections =
            payload?.beforeSeq === undefined
              ? {
                  asOfSeq: Math.max(0, log.length - 1),
                  values: await this.projectionValues(sessionId, session),
                }
              : undefined;
          return okResponse({
            events,
            hasMore: start > 0,
            ...(projections ? { projections } : {}),
          });
        } catch (error) {
          return errorResponse("internal", errorMessage(error));
        }
      },
      models: async (payload) => {
        try {
          await this.ready();
          const session = await this.storage.getSession(payload?.sessionId);
          const model = normalizeModelId(
            session?.model ||
              this.settings.models?.[0]?.id ||
              DEFAULT_MODELS[0].id
          );
          return okResponse({
            current: { provider: PROVIDER_ID, model },
            routable: true,
            groups: this.modelGroups(),
            failures: [],
          });
        } catch (error) {
          return errorResponse("internal", errorMessage(error));
        }
      },
      selectModel: async (payload) => {
        try {
          await this.ready();
          if (payload?.provider !== PROVIDER_ID) {
            return errorResponse(
              "model-unavailable",
              "浏览器 Harness 当前只提供 DS Browser Harness 路由"
            );
          }
          const session = await this.storage.getSession(payload.sessionId);
          if (!session) {
            return errorResponse(
              "session-not-found",
              `找不到会话 ${payload.sessionId}`
            );
          }
          const selectedModel = normalizeModelId(payload.model);
          session.model = selectedModel;
          session.provider = PROVIDER_ID;
          session.updatedAt = now();
          await this.storage.saveSession(session);
          if (this.runtime) {
            this.runtime.updateConfig({
              model: selectedModel,
              apiFormat: this.settings.apiFormat || "openai",
            });
          }
          return okResponse({
            selected: {
              provider: PROVIDER_ID,
              model: selectedModel,
              ...(payload.reasoningEffort
                ? { reasoningEffort: payload.reasoningEffort }
                : {}),
            },
          });
        } catch (error) {
          return errorResponse("internal", errorMessage(error));
        }
      },
      rename: async (payload) => {
        try {
          await this.ready();
          const title = String(payload?.title || "").trim();
          if (!title) {
            return errorResponse("title-invalid", "标题不能为空");
          }
          const session = await this.runtime.renameSession(
            payload.sessionId,
            title
          );
          await this.loadLog(payload.sessionId);
          const event = await this.ensureTitle(
            payload.sessionId,
            session,
            "user"
          );
          return okResponse({
            title: event?.title || title,
            seq: Math.max(
              0,
              (this.logs.get(payload.sessionId)?.length || 1) - 1
            ),
          });
        } catch (error) {
          return errorResponse("internal", errorMessage(error));
        }
      },
      fork: async () =>
        errorResponse("fork-unavailable", "浏览器 Harness 暂未启用会话分叉"),
      prompt: async (payload) => {
        try {
          await this.ready();
          const sessionId = payload?.sessionId;
          const session = await this.storage.getSession(sessionId);
          if (!session) {
            return errorResponse(
              "session-not-found",
              `找不到会话 ${sessionId}`,
              { sessionId }
            );
          }
          if (this.runtime.activeRuns.has(sessionId)) {
            return errorResponse(
              "agent-busy",
              "当前会话仍在生成，请稍后或先停止",
              { reason: "browser-runtime-busy" }
            );
          }
          await this.loadLog(sessionId);
          const content = Array.isArray(payload?.content)
            ? payload.content
            : [];
          const runtimeText = this.promptContentForRuntime(content);
          if (!runtimeText.trim()) {
            return errorResponse("prompt-invalid", "消息不能为空");
          }
          this.pendingUserContent.set(
            sessionId,
            this.durablePromptContent(content, sessionId)
          );
          await this.startTurn(sessionId, session);
          const selectedModel = normalizeModelId(
            session.model ||
              this.settings.models?.[0]?.id ||
              DEFAULT_MODELS[0].id
          );
          if (session.model !== selectedModel) {
            session.model = selectedModel;
            session.updatedAt = Date.now();
            await this.storage.saveSession(session);
          }
          this.runtime.updateConfig({
            model: selectedModel,
            apiFormat: this.settings.apiFormat || "openai",
            baseUrl: this.settings.baseURL,
            maxTokens: this.settings.maxTokens,
          });
          if (session.workspaceId) {
            await this.runtime.setWorkspace(session.workspaceId);
          }
          await this.runtime.prompt({
            sessionId,
            contentBlocks: [{ type: "text", text: runtimeText }],
          });
          return okResponse({ accepted: true });
        } catch (error) {
          const sessionId = payload?.sessionId;
          this.pendingUserContent.delete(sessionId);
          const log = this.logs.get(sessionId);
          const active = this.activeTurns.get(sessionId);
          if (log && active) {
            if (
              active.step >= 0 &&
              [...log].reverse().find((event) => event.type === "step/start")?.type ===
                "step/start"
            ) {
              this.appendEvent(sessionId, {
                type: "step/end",
                data: { turn: active.turn, step: active.step },
              });
            }
            this.appendEvent(
              sessionId,
              {
                type: "turn/end",
                data: {
                  turn: active.turn,
                  reason: {
                    kind: "aborted",
                    reason: { kind: "user" },
                  },
                },
              },
              { immediate: true }
            );
            this.activeTurns.delete(sessionId);
          }
          return errorResponse("prompt-rejected", errorMessage(error));
        }
      },
      attachment: async (payload) => {
        const stored = this.attachments.get(payload?.attachmentId);
        if (!stored || stored.sessionId !== payload?.sessionId) {
          return errorResponse(
            "attachment-error",
            "图片附件不存在或不属于当前会话"
          );
        }
        return okResponse({
          attachment: stored.attachment,
          data: stored.data,
        });
      },
      updateQueue: async () =>
        errorResponse("queue-item-not-found", "没有可修改的排队消息"),
      cancel: async (payload) => {
        try {
          await this.ready();
          const cancelled = this.runtime.cancelSession(payload?.sessionId);
          return okResponse({ accepted: Boolean(cancelled) });
        } catch (error) {
          return errorResponse("internal", errorMessage(error));
        }
      },
    },
    subagents: {
      list: async () =>
        okResponse({ entries: [], parentAvailable: false }),
      history: async () =>
        okResponse({ events: [], hasMore: false }),
      prompt: async () =>
        errorResponse("subagent-unavailable", "浏览器 Harness 暂无子代理"),
      interrupt: async () =>
        errorResponse("subagent-unavailable", "浏览器 Harness 暂无子代理"),
    },
    host: {
      describe: async () => {
        await this.ready();
        const sessions = await this.storage.listSessions();
        return okResponse({
          version: "browser-harness-0.1.0",
          cwd: "/browser/default-workspace",
          provider: PROVIDER_ID,
          model:
            this.settings.models?.[0]?.id || DEFAULT_MODELS[0].id,
          attachedSessions: sessions.filter(
            (session) => session.status === "running"
          ).length,
          canOpenPath: false,
        });
      },
      pickDirectory: async () => {
        if (!("showDirectoryPicker" in window)) {
          return errorResponse(
            "directory-unreadable",
            "当前浏览器不支持 File System Access API，请使用 Chromium 或 Edge"
          );
        }
        try {
          const handle = await window.showDirectoryPicker({
            mode: "readwrite",
          });
          const path = `/browser/${handle.name}`;
          this.pendingHandles.set(path, handle);
          return okResponse({ path });
        } catch (error) {
          if (error?.name === "AbortError") return okResponse({ path: null });
          return errorResponse("directory-unreadable", errorMessage(error));
        }
      },
      listDirectory: async (payload) => {
        const path = payload?.path || "/browser";
        if (path !== "/browser") {
          return errorResponse(
            "directory-unreadable",
            "浏览器 Harness 只列出已创建的工作区"
          );
        }
        const workspaces = await this.workspaceList();
        return okResponse({
          path,
          home: "/browser",
          crumbs: [{ name: "Browser Harness", path, hidden: false }],
          entries: workspaces.map((workspace) => ({
            name: workspace.title,
            path: workspace.path,
            hidden: false,
          })),
          truncated: false,
        });
      },
      createDirectory: async (payload) => {
        const parent = String(payload?.path || "/browser").replace(/\/+$/, "");
        const target = `${parent}/${payload?.name || "新建文件夹"}`;
        return okResponse({ path: target });
      },
      openPath: async () => okResponse({ opened: true }),
    },
    workspace: {
      list: async () => {
        try {
          await this.ready();
          return okResponse({
            items: await this.workspaceList(),
            archivedSessionIds: [...this.archivedSessionIds],
          });
        } catch (error) {
          return errorResponse("internal", errorMessage(error));
        }
      },
      create: async (payload) => {
        try {
          await this.ready();
          const path = String(payload?.path || "/browser/workspace");
          const workspaces = await this.storage.listWorkspaces();
          const existing = workspaces.find(
            (workspace) => this.workspaceViewOf(workspace).path === path
          );
          if (existing) {
            const pendingHandle = this.pendingHandles.get(path);
            if (pendingHandle) {
              existing.kind = "file-system-access";
              existing.name = pendingHandle.name || existing.name;
              existing.path = path;
              existing.mountedAt = now();
              await this.storage.saveWorkspace(existing);
              await this.storage.saveDirectoryHandle(
                existing.id,
                pendingHandle
              );
              this.pendingHandles.delete(path);
            }
            return okResponse({
              workspace: this.workspaceViewOf(existing),
              created: false,
            });
          }
          const pendingHandle = this.pendingHandles.get(path);
          const workspace = await this.storage.saveWorkspace({
            id: uuid(),
            name:
              pendingHandle?.name ||
              path.split("/").filter(Boolean).at(-1) ||
              "浏览器工作区",
            path,
            kind: pendingHandle ? "file-system-access" : "indexeddb",
            sessionIds: [],
            createdAt: now(),
            updatedAt: now(),
          });
          if (pendingHandle) {
            await this.storage.saveDirectoryHandle(workspace.id, pendingHandle);
            this.pendingHandles.delete(path);
          }
          const view = this.workspaceViewOf(workspace);
          this.publishHost({
            type: "host/workspace-changed",
            workspace: view,
          });
          return okResponse({ workspace: view, created: true });
        } catch (error) {
          return errorResponse("workspace-create-failed", errorMessage(error));
        }
      },
      rename: async (payload) => {
        try {
          const workspace = await this.storage.getWorkspace(
            payload?.workspaceId
          );
          if (!workspace) {
            return errorResponse("workspace-not-found", "工作区不存在");
          }
          workspace.name = String(payload?.title || "").trim();
          workspace.updatedAt = now();
          await this.storage.saveWorkspace(workspace);
          const view = this.workspaceViewOf(workspace);
          this.publishHost({
            type: "host/workspace-changed",
            workspace: view,
          });
          return okResponse({ workspace: view });
        } catch (error) {
          return errorResponse("internal", errorMessage(error));
        }
      },
      delete: async (payload) => {
        try {
          await this.storage.deleteWorkspace(payload?.workspaceId);
          this.publishHost({
            type: "host/workspace-removed",
            workspaceId: payload.workspaceId,
          });
          return okResponse({ deleted: true });
        } catch (error) {
          return errorResponse("workspace-delete-failed", errorMessage(error));
        }
      },
      insertBefore: async (payload) => {
        try {
          const workspaces = await this.storage.listWorkspaces();
          const sourceIndex = workspaces.findIndex(
            (workspace) => workspace.id === payload?.workspaceId
          );
          if (sourceIndex < 0) {
            return errorResponse("workspace-not-found", "工作区不存在");
          }
          const [source] = workspaces.splice(sourceIndex, 1);
          const targetIndex = payload?.beforeWorkspaceId
            ? workspaces.findIndex(
                (workspace) =>
                  workspace.id === payload.beforeWorkspaceId
              )
            : workspaces.length;
          workspaces.splice(
            targetIndex < 0 ? workspaces.length : targetIndex,
            0,
            source
          );
          for (let index = 0; index < workspaces.length; index += 1) {
            workspaces[index].sortOrder = index;
            await this.storage.saveWorkspace(workspaces[index]);
          }
          const workspaceIds = workspaces.map((workspace) => workspace.id);
          this.publishHost({
            type: "host/workspace-order-changed",
            workspaceIds,
          });
          return okResponse({ workspaceIds });
        } catch (error) {
          return errorResponse("internal", errorMessage(error));
        }
      },
      insertSessionBefore: async (payload) => {
        try {
          const workspace = await this.storage.getWorkspace(
            payload?.workspaceId
          );
          if (!workspace) {
            return errorResponse("workspace-not-found", "工作区不存在");
          }
          const sessionIds = Array.isArray(workspace.sessionIds)
            ? [...workspace.sessionIds]
            : [];
          const without = sessionIds.filter(
            (id) => id !== payload.sessionId
          );
          if (!sessionIds.includes(payload.sessionId)) {
            return errorResponse(
              "workspace-move-invalid",
              "会话不属于该工作区"
            );
          }
          const at = payload.beforeSessionId
            ? without.indexOf(payload.beforeSessionId)
            : without.length;
          without.splice(at < 0 ? without.length : at, 0, payload.sessionId);
          workspace.sessionIds = without;
          workspace.updatedAt = now();
          await this.storage.saveWorkspace(workspace);
          const view = this.workspaceViewOf(workspace);
          this.publishHost({
            type: "host/workspace-changed",
            workspace: view,
          });
          return okResponse({ workspace: view });
        } catch (error) {
          return errorResponse("internal", errorMessage(error));
        }
      },
      archiveSession: async (payload) => {
        if (!this.archivedSessionIds.includes(payload?.sessionId)) {
          this.archivedSessionIds.push(payload.sessionId);
          await this.storage.setSetting(
            ARCHIVED_STORAGE_KEY,
            this.archivedSessionIds
          );
          this.publishHost({
            type: "host/archived-sessions-changed",
            archivedSessionIds: [...this.archivedSessionIds],
          });
        }
        return okResponse({
          archivedSessionIds: [...this.archivedSessionIds],
        });
      },
    },
    skills: {
      list: async () => okResponse({ skills: [] }),
    },
    agentPresets: {
      list: async () =>
        okResponse({
          presets: [
            {
              id: "browser",
              trust: "system",
              isDefault: true,
            },
          ],
          authorable: false,
          hasDocument: false,
        }),
      select: async (payload) =>
        okResponse({ agentPreset: payload?.agentPreset || "browser" }),
      read: async () =>
        okResponse({
          agentPreset: "browser",
          trust: "system",
          content: "浏览器内置 Agent",
        }),
      copy: async () =>
        errorResponse("agent-preset-read-only", "浏览器内置预设为只读"),
      openDocument: async () =>
        errorResponse("agent-preset-read-only", "浏览器内置预设为只读"),
      remove: async () =>
        errorResponse("agent-preset-read-only", "浏览器内置预设为只读"),
    },
    goals: {
      create: async () =>
        errorResponse("goal-unavailable", "浏览器 Harness 暂未启用目标"),
      edit: async () =>
        errorResponse("goal-unavailable", "浏览器 Harness 暂未启用目标"),
      pause: async () =>
        errorResponse("goal-unavailable", "浏览器 Harness 暂未启用目标"),
      resume: async () =>
        errorResponse("goal-unavailable", "浏览器 Harness 暂未启用目标"),
      complete: async () =>
        errorResponse("goal-unavailable", "浏览器 Harness 暂未启用目标"),
      clear: async () =>
        errorResponse("goal-unavailable", "浏览器 Harness 暂未启用目标"),
    },
    settings: {
      describe: async () => {
        try {
          await this.ready();
          return okResponse({
            writable: true,
            hasDocument: false,
            namespaces: this.allSettingsViews(),
          });
        } catch (error) {
          return errorResponse("settings-rejected", errorMessage(error));
        }
      },
      openDocument: async () => okResponse({ opened: true }),
      update: async (payload) => {
        try {
          if (!this.settingsView(payload?.ns)) {
            return errorResponse(
              "settings-rejected",
              `未知设置命名空间：${payload?.ns}`
            );
          }
          this.applySettingsPatch(payload.ns, payload.patch);
          this.settings.revision = Number(this.settings.revision || 0) + 1;
          await this.saveSettings();
          return okResponse(this.settingsView(payload.ns));
        } catch (error) {
          return errorResponse("settings-rejected", errorMessage(error));
        }
      },
      replace: async (payload) => {
        try {
          if (!this.settingsView(payload?.ns)) {
            return errorResponse(
              "settings-rejected",
              `未知设置命名空间：${payload?.ns}`
            );
          }
          if (payload.ns === "llm-deepseek") {
            this.settings = {
              ...DEFAULT_SETTINGS,
              ...payload.section,
              apiKeyEnv: API_KEY_REF,
              revision: Number(this.settings.revision || 0) + 1,
              theme: this.settings.theme,
              locale: this.settings.locale,
            };
          } else {
            this.applySettingsPatch(payload.ns, payload.section || {});
          }
          await this.saveSettings();
          return okResponse(this.settingsView(payload.ns));
        } catch (error) {
          return errorResponse("settings-rejected", errorMessage(error));
        }
      },
      mutate: async (payload) => {
        try {
          if (!this.settingsView(payload?.ns)) {
            return errorResponse(
              "settings-rejected",
              `未知设置命名空间：${payload?.ns}`
            );
          }
          this.applyPathOps(payload.ns, payload.ops || []);
          this.settings.revision = Number(this.settings.revision || 0) + 1;
          await this.saveSettings();
          return okResponse(this.settingsView(payload.ns));
        } catch (error) {
          return errorResponse("settings-rejected", errorMessage(error));
        }
      },
    },
    credentials: {
      describe: async (payload) => {
        await this.ready();
        const credentials = {};
        for (const ref of payload?.refs || []) {
          const configured =
            ref === API_KEY_REF
              ? Boolean(this.apiKey)
              : Boolean(
                  await this.storage.getSetting(
                    `${CREDENTIAL_STORAGE_PREFIX}${ref}`,
                    ""
                  )
                );
          credentials[ref] = {
            configured,
            ...(configured ? { source: "browser" } : {}),
            writable: true,
          };
        }
        return okResponse({ credentials });
      },
      set: async (payload) => {
        try {
          const ref = String(payload?.ref || "");
          if (!ref) {
            return errorResponse("bad-request", "凭据名称不能为空");
          }
          const value = String(payload?.value || "");
          await this.storage.setSetting(
            `${CREDENTIAL_STORAGE_PREFIX}${ref}`,
            value
          );
          if (ref === API_KEY_REF) {
            this.apiKey = value;
            this.runtime.setApiKey(value);
          }
          return okResponse({});
        } catch (error) {
          return errorResponse("credential-rejected", errorMessage(error));
        }
      },
      unset: async (payload) => {
        try {
          const ref = String(payload?.ref || "");
          await this.storage.setSetting(
            `${CREDENTIAL_STORAGE_PREFIX}${ref}`,
            ""
          );
          if (ref === API_KEY_REF) {
            this.apiKey = "";
            this.runtime.setApiKey("");
          }
          return okResponse({});
        } catch (error) {
          return errorResponse("credential-rejected", errorMessage(error));
        }
      },
    },
    llm: {
      providers: async () => {
        await this.ready();
        return okResponse({
          providers: [
            {
              provider: PROVIDER_ID,
              displayName: "DS Browser Harness",
              settingsNs: "llm-deepseek",
              settingsPath: [],
              active: true,
            },
          ],
        });
      },
      models: async () =>
        okResponse({ groups: this.modelGroups(), failures: [] }),
      discoverModels: async (payload, signal) => {
        try {
          const baseURL = String(
            payload?.baseURL || this.settings.baseURL || ""
          ).replace(/\/+$/, "");
          const apiKey = payload?.apiKey || this.apiKey;
          if (!baseURL) return okResponse({ models: DEFAULT_MODELS });
          const response = await fetch(
            baseURL.endsWith("/v1")
              ? `${baseURL}/models`
              : `${baseURL}/models`,
            {
              headers: apiKey
                ? { authorization: `Bearer ${apiKey}` }
                : {},
              signal,
            }
          );
          if (!response.ok) {
            return errorResponse(
              "model-discovery-failed",
              `模型列表请求失败（HTTP ${response.status}）`
            );
          }
          const body = await response.json();
          const models = (body.data || body.models || [])
            .map((model) => ({
              id: model.id || model.name,
              name: model.name || model.id,
            }))
            .filter((model) => model.id);
          return okResponse({
            models: models.length ? models : DEFAULT_MODELS,
          });
        } catch (error) {
          return errorResponse(
            "model-discovery-failed",
            errorMessage(error)
          );
        }
      },
    },
    events: {
      mux: async function* (_payload, signal, onOpen) {
        const integration = browserHarnessIntegration;
        await integration.ready();
        const queue = new AsyncQueue();
        integration.muxListeners.add(queue);
        const sessions = await integration.storage.listSessions();
        for (const session of sessions) {
          if (session.status !== "running") continue;
          const log = await integration.loadLog(session.id);
          queue.push({
            type: "session/subscribed",
            sessionId: session.id,
            lastSeq: Math.max(0, log.length - 1),
          });
        }
        onOpen?.();
        try {
          while (!signal.aborted) {
            const frame = await queue.next(signal);
            if (!frame) return;
            yield rpcRequest(frame);
          }
        } catch (error) {
          if (!signal.aborted) throw error;
        } finally {
          queue.end();
          integration.muxListeners.delete(queue);
        }
      },
      host: async function* (_payload, signal, onOpen) {
        const integration = browserHarnessIntegration;
        await integration.ready();
        const queue = new AsyncQueue();
        integration.hostListeners.add(queue);
        onOpen?.();
        try {
          while (!signal.aborted) {
            const frame = await queue.next(signal);
            if (!frame) return;
            yield rpcRequest(frame);
          }
        } catch (error) {
          if (!signal.aborted) throw error;
        } finally {
          queue.end();
          integration.hostListeners.delete(queue);
        }
      },
    },
    respond: async () => ({ accepted: false, reason: "not-pending" }),
  };

  rpc = {
    call: async (channel, endpoint) => {
      if (channel !== "/api") {
        return {
          ok: false,
          error: {
            code: "internal",
            message: `浏览器 Harness 不支持 RPC 通道 ${channel}`,
            details: {},
          },
        };
      }
      if (endpoint === "commands/list") {
        return { ok: true, value: { commands: [] } };
      }
      return {
        ok: false,
        error: {
          code: "internal",
          message: `浏览器 Harness 尚未实现 RPC 端点 ${endpoint}`,
          details: { endpoint },
        },
      };
    },
  };
}

let browserHarnessIntegration;

export async function createBrowserHarnessIntegration() {
  if (!browserHarnessIntegration) {
    browserHarnessIntegration = new BrowserHarnessIntegration();
  }
  await browserHarnessIntegration.ready();
  return {
    integration: browserHarnessIntegration,
    api: browserHarnessIntegration.api,
    rpc: browserHarnessIntegration.rpc,
  };
}

export { BrowserHarnessIntegration as BrowserHarnessApiClient };
