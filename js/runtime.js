import { BrowserWorkspaceFS } from "./browser-fs.js";
import { LLMClient } from "./llm.js";
import { createBrowserTools } from "./tools.js";
import { ensureSessionWorkspace } from "./idb.js";

const DEFAULT_CONFIG = {
  apiFormat: "anthropic",
  baseUrl: "https://api.deepseek.com",
  model: "deepseek-flash",
  maxTokens: 4096,
  maxSteps: 8,
  maxContextMessages: 100,
  permissionMode: "workspace-write",
  thinking: false,
  temperature: 0.7,
  systemPrompt:
    "你是运行在浏览器里的 DS Browser Harness Harness。你可以通过提供的工具读取和修改当前工作区。必须先调用工具核实文件内容，不能凭空声称已经读写。回答要简洁、可执行，并说明实际完成的改动。",
};

const clone = (value) => structuredClone(value);

const messageText = (content) => {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block) => block?.type === "text")
    .map((block) => block.text || "")
    .join("");
};

const contextMessages = (messages, limit) =>
  messages
    .filter(
      (message) =>
        message.status !== "deleted" &&
        (message.role === "user" ||
          message.role === "assistant" ||
          message.role === "tool") &&
        !(
          message.role === "assistant" &&
          !message.content &&
          !message.reasoning &&
          !message.toolCalls?.length
        )
    )
    .slice(-limit)
    .map((message) => ({
      role: message.role,
      content: message.content || "",
      toolCalls: message.toolCalls || [],
      toolCallId: message.toolCallId,
      name: message.name,
      isError: message.isError,
    }));

export class BrowserHarnessRuntime {
  constructor(storage, config = {}) {
    this.storage = storage;
    this.config = { ...DEFAULT_CONFIG, ...config };
    this.listeners = new Set();
    this.activeRuns = new Map();
    this.sessionMessages = new Map();
    this.currentSessionId = null;
    this.fs = null;
    this.workspace = null;
    this.tools = null;
    this.initialized = false;
    this.closed = false;
  }

  async initialize(params = {}) {
    if (this.initialized) return this.serverInfo;
    this.config = {
      ...this.config,
      ...(params.model ? { model: params.model } : {}),
      ...(params.provider ? { apiFormat: params.provider } : {}),
      ...(params.maxTokens ? { maxTokens: params.maxTokens } : {}),
    };
    if (params.workspaceId) await this.setWorkspace(params.workspaceId);
    else {
      const workspaces = await this.storage.listWorkspaces();
      await this.setWorkspace(workspaces[0]?.id);
    }
    this.serverInfo = {
      name: "deepseek-harness-browser-runtime",
      version: "0.1.0",
    };
    this.initialized = true;
    return clone(this.serverInfo);
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  notify(method, params) {
    const notification = { jsonrpc: "2.0", method, params };
    for (const listener of this.listeners) {
      try {
        listener(clone(notification));
      } catch (error) {
        console.error("Harness notification listener failed", error);
      }
    }
  }

  notifySession(sessionId, event) {
    this.notify("session.event", { sessionId, event });
  }

  notifyStatus(sessionId, status) {
    this.notify("session.status", { sessionId, status });
  }

  emitWorkspaceChanged(workspaceId = this.workspace?.id) {
    this.notify("workspace.changed", {
      workspaceId,
      revision: Date.now(),
    });
  }

  updateConfig(config) {
    this.config = { ...this.config, ...config };
    if (this.fs) this.rebuildTools();
    return clone(this.config);
  }

  getConfig() {
    return clone(this.config);
  }

  async setWorkspace(workspaceId) {
    const workspace =
      (workspaceId && (await this.storage.getWorkspace(workspaceId))) ||
      (await this.storage.getWorkspace("default-workspace"));
    if (!workspace) throw new Error("找不到工作区");
    this.workspace = workspace;
    this.fs = new BrowserWorkspaceFS(this.storage, workspace);
    this.rebuildTools();
    return clone(workspace);
  }

  rebuildTools() {
    this.tools = createBrowserTools({
      fs: this.fs,
      runtime: this,
      config: this.config,
    });
  }

  async createSession({
    id = crypto.randomUUID(),
    title = "新对话",
    workspaceId,
  } = {}) {
    const sessionWorkspace = workspaceId
      ? null
      : await ensureSessionWorkspace(this.storage, id, { title });
    const session = {
      id,
      title,
      workspaceId: workspaceId || sessionWorkspace.id,
      status: "idle",
      createdAt: Date.now(),
      updatedAt: Date.now(),
      sequence: 0,
      model: this.config.model,
      provider: this.config.apiFormat,
      totalUsage: {
        inputTokens: 0,
        outputTokens: 0,
      },
    };
    await this.storage.saveSession(session);
    this.sessionMessages.set(id, []);
    this.notify("session.created", { session });
    return clone(session);
  }

  async listSessions() {
    return clone(await this.storage.listSessions());
  }

  async getSession(sessionId) {
    return clone(await this.storage.getSession(sessionId));
  }

  async deleteSession(sessionId) {
    this.cancelSession(sessionId);
    await this.storage.deleteSession(sessionId);
    this.sessionMessages.delete(sessionId);
    this.notify("session.deleted", { sessionId });
  }

  async loadMessages(sessionId, { recover = true } = {}) {
    const messages = await this.storage.listMessages(sessionId);
    if (recover) {
      for (const message of messages) {
        if (message.status !== "streaming" && message.status !== "tool-use") {
          continue;
        }
        message.status = "incomplete";
        message.error = "页面刷新或运行时关闭导致本轮中断";
        await this.storage.saveMessage(message);
      }
      const session = await this.storage.getSession(sessionId);
      if (session?.status === "running") {
        session.status = "idle";
        session.interrupted = true;
        session.updatedAt = Date.now();
        await this.storage.saveSession(session);
      }
    }
    this.sessionMessages.set(sessionId, messages);
    return clone(messages);
  }

  async renameSession(sessionId, title) {
    const session = await this.storage.getSession(sessionId);
    if (!session) throw new Error("会话不存在");
    session.title = String(title || "").trim() || "新对话";
    session.updatedAt = Date.now();
    await this.storage.saveSession(session);
    this.notify("session.updated", { session });
    return clone(session);
  }

  async nextSequence(session) {
    session.sequence = Number(session.sequence || 0) + 1;
    return session.sequence;
  }

  async appendMessage(session, data) {
    const message = {
      id: data.id || crypto.randomUUID(),
      sessionId: session.id,
      sequence: await this.nextSequence(session),
      role: data.role,
      content: data.content || "",
      reasoning: data.reasoning || "",
      status: data.status || "finished",
      createdAt: Date.now(),
      updatedAt: Date.now(),
      ...(data.toolCalls ? { toolCalls: data.toolCalls } : {}),
      ...(data.toolCallId ? { toolCallId: data.toolCallId } : {}),
      ...(data.toolInput ? { toolInput: clone(data.toolInput) } : {}),
      ...(data.name ? { name: data.name } : {}),
      ...(data.isError ? { isError: true } : {}),
      ...(data.error ? { error: data.error } : {}),
    };
    const messages = this.sessionMessages.get(session.id) || [];
    messages.push(message);
    this.sessionMessages.set(session.id, messages);
    await this.storage.saveSession(session);
    await this.storage.saveMessage(message);
    this.notifySession(session.id, {
      type: "message.created",
      message,
    });
    return message;
  }

  async updateMessage(session, message, patch, { persist = true } = {}) {
    Object.assign(message, patch, { updatedAt: Date.now() });
    session.updatedAt = Date.now();
    if (persist) {
      await this.storage.saveMessage(message);
      await this.storage.saveSession(session);
    }
    return message;
  }

  buildSystemPrompt(workspaceInstructions = "") {
    return [
      this.config.systemPrompt,
      `浏览器运行时：${this.serverInfo?.name || "deepseek-harness-browser-runtime"}`,
      `当前工作区：${this.workspace?.name || "默认工作区"} (${this.workspace?.kind || "indexeddb"})`,
      `当前时间：${new Date().toLocaleString("zh-CN", { hour12: false })}`,
      "你可以使用 list_files、read_file、write_file、write_binary_file、create_zip、replace_in_file、search_files、delete_file、web_search、read_url 和 run_javascript。",
      "需要实时新闻、最新网页信息或外部资料时必须使用 web_search；需要核对网页正文时使用 read_url。",
      "需要生成 ZIP、图片、PDF 或其他二进制产物时，必须使用 create_zip 或 write_binary_file，不能声称浏览器工具只能写文本。",
      "文件工具只允许访问当前工作区。run_javascript 运行在隔离 Worker 中，没有 DOM 和工作区文件访问权。",
      workspaceInstructions
        ? `工作区指令（来自 AGENTS.md/README.md）：\n${workspaceInstructions}`
        : "",
    ]
      .filter(Boolean)
      .join("\n\n");
  }

  async prompt(params) {
    const sessionId = String(params.sessionId || "");
    const session = await this.storage.getSession(sessionId);
    if (!session) throw new Error(`会话不存在：${sessionId}`);
    if (this.activeRuns.has(sessionId)) {
      throw new Error("该会话正在运行");
    }
    if (session.workspaceId && session.workspaceId !== this.workspace?.id) {
      await this.setWorkspace(session.workspaceId);
    }
    const text = Array.isArray(params.contentBlocks)
      ? messageText(params.contentBlocks)
      : String(params.content || params.text || "");
    if (!text.trim()) throw new Error("消息不能为空");

    const messages = await this.loadMessages(sessionId, { recover: false });
    this.sessionMessages.set(sessionId, messages);
    const userMessage = await this.appendMessage(session, {
      role: "user",
      content: text,
      status: "finished",
    });
    if (!session.title || session.title === "新对话") {
      session.title = text.replace(/\s+/g, " ").trim().slice(0, 28) || "新对话";
      await this.storage.saveSession(session);
      this.notify("session.updated", { session });
    }
    await this.storage.saveCheckpoint(sessionId, "user-message", [
      ...messages,
    ]);
    const controller = new AbortController();
    const run = this.runSession(session, controller).finally(() => {
      this.activeRuns.delete(sessionId);
    });
    this.activeRuns.set(sessionId, { controller, run });
    return { messageId: userMessage.id };
  }

  async runSession(session, controller) {
    let activeAssistant = null;
    session.status = "running";
    session.updatedAt = Date.now();
    await this.storage.saveSession(session);
    this.notifyStatus(session.id, "running");
    try {
      const workspaceInstructions = await this.fs
        .readWorkspaceInstructions()
        .catch(() => "");
      const system = this.buildSystemPrompt(workspaceInstructions);
      let step = 0;
      while (step < this.config.maxSteps) {
        if (controller.signal.aborted) break;
        step += 1;
        const messages = this.sessionMessages.get(session.id) || [];
        const requestMessages = contextMessages(
          messages,
          this.config.maxContextMessages
        );
        const llm = new LLMClient({
          ...this.config,
          apiKey: this.apiKey,
        });
        const assistant = await this.appendMessage(session, {
          role: "assistant",
          content: "",
          reasoning: "",
          status: "streaming",
          toolCalls: [],
        });
        activeAssistant = assistant;
        let finalEvent = null;
        let persistTimer = 0;
        let lastPersistAt = 0;
        const persistStreaming = async (force = false) => {
          const at = performance.now();
          if (!force && at - lastPersistAt < 180) return;
          lastPersistAt = at;
          await this.storage.saveMessage(assistant);
        };
        try {
          for await (const event of llm.stream({
            system,
            messages: requestMessages,
            tools: this.tools.definitions,
            signal: controller.signal,
          })) {
            if (event.type === "text_delta") {
              assistant.content += event.text;
              assistant.updatedAt = Date.now();
              this.notifySession(session.id, {
                type: "message.delta",
                messageId: assistant.id,
                kind: "text",
                delta: event.text,
              });
              if (!persistTimer) {
                persistTimer = window.setTimeout(() => {
                  persistTimer = 0;
                  void persistStreaming();
                }, 200);
              }
            } else if (event.type === "thinking_delta") {
              assistant.reasoning += event.text;
              this.notifySession(session.id, {
                type: "message.delta",
                messageId: assistant.id,
                kind: "thinking",
                delta: event.text,
              });
            } else if (event.type === "usage") {
              assistant.usage = event.usage;
            } else if (event.type === "done") {
              finalEvent = event;
              if (!assistant.content && event.text) {
                assistant.content = event.text;
              }
              if (!assistant.reasoning && event.thinking) {
                assistant.reasoning = event.thinking;
              }
            }
          }
        } finally {
          if (persistTimer) window.clearTimeout(persistTimer);
        }

        if (controller.signal.aborted) {
          await this.updateMessage(session, assistant, {
            status: "cancelled",
            error: "用户停止生成",
          });
          this.notifySession(session.id, {
            type: "message.completed",
            message: assistant,
          });
          break;
        }
        if (!finalEvent) {
          throw new Error("模型流结束，但没有收到完成事件");
        }

        const toolCalls = finalEvent.toolCalls || [];
        const usage = finalEvent.usage || assistant.usage;
        const inputTokens =
          Number(usage?.input_tokens || usage?.prompt_tokens || 0) +
          Number(usage?.cache_read_input_tokens || 0) +
          Number(usage?.cache_creation_input_tokens || 0);
        const outputTokens = Number(
          usage?.output_tokens || usage?.completion_tokens || 0
        );
        session.totalUsage.inputTokens += inputTokens;
        session.totalUsage.outputTokens += outputTokens;
        await this.updateMessage(session, assistant, {
          content: assistant.content,
          reasoning: assistant.reasoning,
          usage,
          toolCalls,
          status: toolCalls.length ? "tool-use" : "finished",
          stopReason: finalEvent.stopReason,
        });
        this.notifySession(session.id, {
          type: "message.completed",
          message: assistant,
        });

        if (!toolCalls.length) {
          await this.storage.saveSession(session);
          await this.storage.saveCheckpoint(
            session.id,
            "assistant-finished",
            this.sessionMessages.get(session.id) || []
          );
          break;
        }

        for (const call of toolCalls) {
          if (controller.signal.aborted) break;
          this.notifySession(session.id, {
            type: "tool.started",
            messageId: assistant.id,
            call,
          });
          let toolResult;
          let isError = false;
          try {
            const result = await this.tools.run(call.name, call.input);
            toolResult = String(result ?? "");
          } catch (error) {
            isError = true;
            toolResult = `${error?.name || "Error"}: ${error?.message || error}`;
          }
          const toolMessage = await this.appendMessage(session, {
            role: "tool",
            content: toolResult,
            toolCallId: call.id,
            toolInput: call.input,
            name: call.name,
            isError,
            status: isError ? "error" : "finished",
          });
          this.notifySession(session.id, {
            type: "tool.finished",
            messageId: assistant.id,
            call,
            toolMessage,
            isError,
          });
          await this.storage.saveCheckpoint(
            session.id,
            `tool-result:${call.name}`,
            this.sessionMessages.get(session.id) || []
          );
        }
      }
      if (step >= this.config.maxSteps) {
        this.notifySession(session.id, {
          type: "runtime.warning",
          message: `已达到最大工具循环次数 ${this.config.maxSteps}`,
        });
      }
    } catch (error) {
      if (error?.name === "AbortError" || controller.signal.aborted) {
        // Cancellation was already committed on the active assistant message.
      } else {
        if (
          activeAssistant &&
          ["streaming", "tool-use"].includes(activeAssistant.status)
        ) {
          await this.updateMessage(session, activeAssistant, {
            status: "error",
            error: error?.message || String(error),
          });
          this.notifySession(session.id, {
            type: "message.completed",
            message: activeAssistant,
          });
        }
        this.notifySession(session.id, {
          type: "runtime.error",
          message: error?.message || String(error),
        });
      }
    } finally {
      session.status = "idle";
      session.updatedAt = Date.now();
      await this.storage.saveSession(session);
      this.notifyStatus(session.id, "idle");
    }
  }

  setApiKey(apiKey) {
    this.apiKey = String(apiKey || "").trim();
  }

  cancelSession(sessionId) {
    const active = this.activeRuns.get(sessionId);
    if (!active) return false;
    active.controller.abort();
    return true;
  }

  async waitForIdle(sessionId, timeoutMs = 120000) {
    const session = await this.storage.getSession(sessionId);
    if (session?.status !== "running" && !this.activeRuns.has(sessionId)) {
      return true;
    }
    return new Promise((resolve, reject) => {
      const timer = window.setTimeout(() => {
        unsubscribe();
        reject(new Error("等待会话空闲超时"));
      }, timeoutMs);
      const unsubscribe = this.subscribe((notification) => {
        if (
          notification.method === "session.status" &&
          notification.params.sessionId === sessionId &&
          notification.params.status === "idle"
        ) {
          window.clearTimeout(timer);
          unsubscribe();
          resolve(true);
        }
      });
    });
  }

  async handleRequest(method, params = {}) {
    switch (method) {
      case "initialize":
        return this.initialize(params);
      case "session/list":
        return { sessions: await this.listSessions() };
      case "session/get":
        return {
          session: await this.getSession(params.sessionId),
          messages: await this.loadMessages(params.sessionId),
        };
      case "session/create":
        return { session: await this.createSession(params) };
      case "session/prompt":
        return this.prompt(params);
      case "session/cancel":
        return { cancelled: this.cancelSession(params.sessionId) };
      case "session/delete":
        await this.deleteSession(params.sessionId);
        return {};
      case "workspace/set":
        return { workspace: await this.setWorkspace(params.workspaceId) };
      case "shutdown":
        this.shutdown();
        return {};
      default:
        throw new Error(`未知 SDK 方法：${method}`);
    }
  }

  shutdown() {
    if (this.closed) return;
    this.closed = true;
    for (const active of this.activeRuns.values()) active.controller.abort();
    this.activeRuns.clear();
    this.listeners.clear();
  }
}

export { DEFAULT_CONFIG };
