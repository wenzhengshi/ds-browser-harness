const trimBaseUrl = (value) =>
  String(value || "")
    .trim()
    .replace(/\/+$/, "");

const safeJsonParse = (value, fallback) => {
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
};

async function* readSseFrames(response) {
  if (!response.body) throw new Error("模型服务未返回流式响应体");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true }).replaceAll("\r\n", "\n");
      let boundary = buffer.indexOf("\n\n");
      while (boundary >= 0) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const data = frame
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart())
          .join("\n");
        if (data) yield data;
        boundary = buffer.indexOf("\n\n");
      }
    }
    const tail = `${buffer}${decoder.decode()}`.trim();
    if (tail) {
      const data = tail
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trimStart())
        .join("\n");
      if (data) yield data;
    }
  } finally {
    reader.releaseLock();
  }
}

const normalizeAssistantMessage = (message) => {
  const content = Array.isArray(message.content)
    ? message.content
    : [{ type: "text", text: String(message.content || "") }];
  return content.filter(
    (block) =>
      (block.type === "text" && block.text) ||
      block.type === "tool_use"
  );
};

const messagesToAnthropic = (messages) => {
  const output = [];
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (message.role === "tool") {
      const results = [];
      while (index < messages.length && messages[index].role === "tool") {
        const item = messages[index];
        results.push({
          type: "tool_result",
          tool_use_id: item.toolCallId,
          content: String(item.content || ""),
          ...(item.isError ? { is_error: true } : {}),
        });
        index += 1;
      }
      index -= 1;
      output.push({ role: "user", content: results });
      continue;
    }
    if (message.role === "assistant") {
      const content = normalizeAssistantMessage(message);
      if (content.length) output.push({ role: "assistant", content });
      continue;
    }
    const text = String(message.content || "");
    if (text) output.push({ role: "user", content: text });
  }
  return output;
};

const messagesToOpenAi = (messages) =>
  messages.flatMap((message) => {
    if (message.role === "tool") {
      return [
        {
          role: "tool",
          tool_call_id: message.toolCallId,
          name: message.name,
          content: String(message.content || ""),
        },
      ];
    }
    if (message.role === "assistant") {
      const content = Array.isArray(message.content)
        ? message.content
            .filter((block) => block.type === "text")
            .map((block) => block.text)
            .join("")
        : String(message.content || "");
      if (!content && !message.toolCalls?.length) {
        return [];
      }
      return [
        {
          role: "assistant",
          content: content || null,
          ...(message.toolCalls?.length
            ? {
                tool_calls: message.toolCalls.map((call) => ({
                  id: call.id,
                  type: "function",
                  function: {
                    name: call.name,
                    arguments: JSON.stringify(call.input || {}),
                  },
                })),
              }
            : {}),
        },
      ];
    }
    return [
      {
        role: "user",
        content: Array.isArray(message.content)
          ? message.content
          : String(message.content || ""),
      },
    ];
  });

const toolsToOpenAi = (tools) =>
  tools.map((tool) => ({
    type: "function",
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.input_schema,
    },
  }));

const endpointFor = (baseUrl, format) => {
  const base = trimBaseUrl(baseUrl);
  if (format === "anthropic") {
    if (base.endsWith("/anthropic")) return `${base}/v1/messages`;
    return `${base}/anthropic/v1/messages`;
  }
  if (base.endsWith("/v1")) return `${base}/chat/completions`;
  return `${base}/chat/completions`;
};

export class LLMClient {
  constructor(config) {
    this.config = config;
  }

  async *stream({ system, messages, tools, signal, toolChoice }) {
    if (!this.config.apiKey) {
      throw new Error("请先在设置中配置 API Key");
    }
    if (this.config.apiFormat === "openai") {
      yield* this.streamOpenAi({
        system,
        messages,
        tools,
        signal,
        toolChoice,
      });
      return;
    }
    yield* this.streamAnthropic({
      system,
      messages,
      tools,
      signal,
      toolChoice,
    });
  }

  async *streamAnthropic({
    system,
    messages,
    tools,
    signal,
    toolChoice,
  }) {
    const response = await fetch(
      endpointFor(this.config.baseUrl, "anthropic"),
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "text/event-stream",
          "x-api-key": this.config.apiKey,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({
          model: this.config.model,
          system,
          messages: messagesToAnthropic(messages),
          tools: tools.length ? tools : undefined,
          tool_choice:
            tools.length && toolChoice === "required"
              ? { type: "any" }
              : undefined,
          max_tokens: this.config.maxTokens,
          stream: true,
          ...(this.config.thinking
            ? { thinking: { type: "enabled" } }
            : {}),
        }),
        signal,
      }
    );
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new Error(
        `模型请求失败（HTTP ${response.status}）${body ? `：${body.slice(0, 800)}` : ""}`
      );
    }

    const textParts = [];
    const thinkingParts = [];
    const toolBuilders = new Map();
    let stopReason = "end_turn";
    let usage = null;
    for await (const data of readSseFrames(response)) {
      const payload = safeJsonParse(data, null);
      if (!payload) continue;
      if (payload.type === "error") {
        throw new Error(payload.error?.message || "模型流返回错误");
      }
      if (payload.type === "message_start") {
        usage = payload.message?.usage || usage;
        yield { type: "usage", usage };
      } else if (payload.type === "content_block_start") {
        const block = payload.content_block || {};
        if (block.type === "tool_use") {
          const builder = {
            id: block.id,
            name: block.name,
            input: block.input || {},
            inputJson: "",
          };
          toolBuilders.set(payload.index, builder);
          yield {
            type: "tool_start",
            index: payload.index,
            id: block.id,
            name: block.name,
          };
        }
      } else if (payload.type === "content_block_delta") {
        const delta = payload.delta || {};
        if (delta.type === "text_delta" && delta.text) {
          textParts.push(delta.text);
          yield { type: "text_delta", text: delta.text };
        } else if (
          delta.type === "thinking_delta" &&
          delta.thinking
        ) {
          thinkingParts.push(delta.thinking);
          yield { type: "thinking_delta", text: delta.thinking };
        } else if (
          delta.type === "input_json_delta" &&
          delta.partial_json
        ) {
          const builder = toolBuilders.get(payload.index);
          if (builder) builder.inputJson += delta.partial_json;
          yield {
            type: "tool_input_delta",
            index: payload.index,
            text: delta.partial_json,
          };
        }
      } else if (payload.type === "content_block_stop") {
        const builder = toolBuilders.get(payload.index);
        if (builder?.inputJson) {
          builder.input = safeJsonParse(builder.inputJson, builder.input);
        }
      } else if (payload.type === "message_delta") {
        stopReason = payload.delta?.stop_reason || stopReason;
        if (payload.usage) usage = payload.usage;
        yield { type: "usage", usage };
      } else if (payload.type === "message_stop") {
        break;
      }
    }
    yield {
      type: "done",
      text: textParts.join(""),
      thinking: thinkingParts.join(""),
      toolCalls: [...toolBuilders.values()].map((builder) => ({
        id: builder.id,
        name: builder.name,
        input: builder.input,
      })),
      usage,
      stopReason,
    };
  }

  async *streamOpenAi({
    system,
    messages,
    tools,
    signal,
    toolChoice,
  }) {
    const response = await fetch(endpointFor(this.config.baseUrl, "openai"), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "text/event-stream",
        authorization: `Bearer ${this.config.apiKey}`,
      },
      body: JSON.stringify({
        model: this.config.model,
        messages: [{ role: "system", content: system }, ...messagesToOpenAi(messages)],
        tools: tools.length ? toolsToOpenAi(tools) : undefined,
        tool_choice: tools.length ? toolChoice || "auto" : undefined,
        max_tokens: this.config.maxTokens,
        ...(this.config.thinking !== undefined
          ? {
              thinking: {
                type: this.config.thinking ? "enabled" : "disabled",
              },
            }
          : {}),
        stream: true,
        stream_options: { include_usage: true },
      }),
      signal,
    });
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new Error(
        `模型请求失败（HTTP ${response.status}）${body ? `：${body.slice(0, 800)}` : ""}`
      );
    }

    const textParts = [];
    const thinkingParts = [];
    const toolBuilders = new Map();
    let stopReason = "stop";
    let usage = null;
    for await (const data of readSseFrames(response)) {
      if (data === "[DONE]") break;
      const payload = safeJsonParse(data, null);
      if (!payload) continue;
      if (payload.error) {
        throw new Error(payload.error.message || "模型流返回错误");
      }
      if (payload.usage) {
        usage = payload.usage;
        yield { type: "usage", usage };
      }
      const choice = payload.choices?.[0];
      if (!choice) continue;
      if (choice.finish_reason) stopReason = choice.finish_reason;
      const delta = choice.delta || {};
      if (delta.content) {
        textParts.push(delta.content);
        yield { type: "text_delta", text: delta.content };
      }
      if (delta.reasoning_content) {
        thinkingParts.push(delta.reasoning_content);
        yield { type: "thinking_delta", text: delta.reasoning_content };
      }
      for (const callDelta of delta.tool_calls || []) {
        const index = callDelta.index ?? toolBuilders.size;
        let builder = toolBuilders.get(index);
        if (!builder) {
          builder = {
            id: callDelta.id || crypto.randomUUID(),
            name: callDelta.function?.name || "",
            arguments: "",
            input: {},
          };
          toolBuilders.set(index, builder);
          yield {
            type: "tool_start",
            index,
            id: builder.id,
            name: builder.name,
          };
        }
        if (callDelta.id) builder.id = callDelta.id;
        if (callDelta.function?.name) builder.name = callDelta.function.name;
        if (callDelta.function?.arguments) {
          builder.arguments += callDelta.function.arguments;
          yield {
            type: "tool_input_delta",
            index,
            text: callDelta.function.arguments,
          };
        }
      }
    }
    for (const builder of toolBuilders.values()) {
      builder.input = safeJsonParse(builder.arguments || "{}", {});
    }
    yield {
      type: "done",
      text: textParts.join(""),
      thinking: thinkingParts.join(""),
      toolCalls: [...toolBuilders.values()].map((builder) => ({
        id: builder.id,
        name: builder.name,
        input: builder.input,
      })),
      usage,
      stopReason,
    };
  }
}

export { endpointFor, messagesToAnthropic, messagesToOpenAi };
