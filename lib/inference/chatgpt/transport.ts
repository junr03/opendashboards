import "server-only";
import { AsyncLocalStorage } from "node:async_hooks";
import type { ChatCompletionMessageParam, ChatCompletionCreateParams } from "openai/resources/chat/completions";
import { createChatGPTSession, ChatGPTError, RESOURCE } from "./session.mjs";

// Preserve encrypted reasoning and exact output items during a tool loop, then release
// them with the turn. Different turns/accounts never share this transient context.
type Item = Record<string, unknown>;
const turn = new AsyncLocalStorage<Map<string, Item[]>>();
export const withInferenceTurn = <T>(fn: () => T): T => turn.run(new Map(), fn);
const object = (value: unknown): Item => value !== null && typeof value === "object" ? value as Item : {};

export function responsesInput(messages: ChatCompletionMessageParam[]): Item[] {
  const input: Item[] = [];
  for (const message of messages) {
    if (message.role === "tool") { input.push({ type: "function_call_output", call_id: message.tool_call_id, output: typeof message.content === "string" ? message.content : JSON.stringify(message.content) }); continue; }
    if (message.role === "function") throw new ChatGPTError("unsupported_history", "Legacy function messages are not supported by ChatGPT inference.");
    const calls = message.role === "assistant" ? message.tool_calls : undefined;
    const first = calls?.[0];
    const cached = first ? turn.getStore()?.get(first.id) : undefined;
    if (cached) { input.push(...cached); continue; }
    if (message.content) {
      // Current app history is textual; reject unsupported modalities explicitly.
      const content = typeof message.content === "string" ? message.content : message.content.map(part => {
        if (part.type !== "text") throw new ChatGPTError("unsupported_history", "This deployment's ChatGPT backend currently accepts text conversations only.");
        return part.text;
      }).join("\n");
      input.push({ role: message.role === "system" ? "developer" : message.role, content });
    }
    for (const call of calls ?? []) {
      if (call.type !== "function") throw new ChatGPTError("unsupported_tool", "Unsupported model tool type.");
      input.push({ type: "function_call", call_id: call.id, name: call.function.name, arguments: call.function.arguments });
    }
  }
  return input;
}

async function* events(response: Response) {
  if (!response.body) throw new ChatGPTError("empty_stream", "ChatGPT returned an empty response.", 502);
  const reader = response.body.getReader();
  const decoder = new TextDecoder(); let buffer = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      // Normalize CRLF only after preserving a possible trailing CR between chunks.
      buffer = buffer.replace(/\r\n/g, "\n");
      if (buffer.length > 8 * 1024 * 1024) throw new ChatGPTError("oversized_stream", "ChatGPT response event exceeded the size limit.", 502);
      let boundary;
      while ((boundary = buffer.indexOf("\n\n")) >= 0) {
        const frame = buffer.slice(0, boundary); buffer = buffer.slice(boundary + 2);
        const data = frame.split("\n").filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
        if (data && data !== "[DONE]") yield object(JSON.parse(data));
      }
      if (done) break;
    }
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}

/** Adapt only this app's Chat Completions contract to the public SIWC Responses route.
 * The existing SDK retains tool execution, authorization, history and Ollama behavior.
 */
export function chatGPTFetch({ directory, request = globalThis.fetch }: { directory: string; request?: typeof fetch }): typeof fetch {
  const session = createChatGPTSession(directory, { fetch: request });
  return async (_url, init) => {
    const body: ChatCompletionCreateParams = JSON.parse(String(init?.body));
    const controller = new AbortController();
    const signal = init?.signal ? AbortSignal.any([init.signal, controller.signal]) : controller.signal;
    let upstream: Response;
    try {
      const token = await session.accessToken(); signal.throwIfAborted();
      const input = responsesInput(body.messages);
      if (body.tools?.length) input.unshift({ type: "additional_tools", role: "developer", tools: body.tools.map(tool => {
        if (tool.type !== "function") throw new ChatGPTError("unsupported_tool", "Only local function tools are supported.");
        return { type: "function", name: tool.function.name, description: tool.function.description, parameters: tool.function.parameters, strict: false };
      }) });
      upstream = await request(`${RESOURCE}/responses`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify({ model: body.model, input, store: false, stream: true, include: ["reasoning.encrypted_content"] }), signal, redirect: "error" });
    } catch (error) {
      if (!(error instanceof ChatGPTError)) throw error;
      return Response.json({ error: { message: error.message, code: error.code, type: "chatgpt_error" } }, { status: error.status });
    }
    if (!upstream.ok) return upstream; // Preserve status, request ID, and upstream error body.
    const id = crypto.randomUUID();
    const created = Math.floor(Date.now() / 1000);
    const tools = new Map<number, { index: number; id: string; name: string; arguments: string }>();
    let text = "", completed = false;
    const usageOf = (raw: unknown) => { const u = object(raw); return { prompt_tokens: u.input_tokens, completion_tokens: u.output_tokens, total_tokens: u.total_tokens, prompt_tokens_details: { cached_tokens: object(u.input_tokens_details).cached_tokens } }; };
    const chunk = (delta: Item, finish: string | null = null) => ({ id, object: "chat.completion.chunk", created, model: body.model, choices: [{ index: 0, delta, finish_reason: finish }] });
    async function* translated() {
      yield chunk({ role: "assistant" });
      for await (const event of events(upstream)) {
        signal.throwIfAborted();
        const item = object(event.item);
        if (event.type === "response.output_item.added" && item.type === "function_call") {
          const outputIndex = Number(event.output_index);
          const tool = { index: tools.size, id: String(item.call_id), name: String(item.name), arguments: "" };
          tools.set(outputIndex, tool);
          yield chunk({ tool_calls: [{ index: tool.index, id: tool.id, type: "function", function: { name: tool.name, arguments: "" } }] });
        } else if (event.type === "response.function_call_arguments.delta") {
          const tool = tools.get(Number(event.output_index));
          if (!tool || typeof event.delta !== "string") throw new ChatGPTError("invalid_stream", "ChatGPT returned an invalid tool stream.", 502);
          tool.arguments += event.delta;
          yield chunk({ tool_calls: [{ index: tool.index, function: { arguments: event.delta } }] });
        } else if (event.type === "response.output_text.delta" || event.type === "response.refusal.delta") {
          if (typeof event.delta !== "string") continue;
          text += event.delta; yield chunk({ content: event.delta });
        } else if (event.type === "response.completed") {
          const response = object(event.response);
          if (response.status !== "completed") throw new ChatGPTError("incomplete_response", "ChatGPT did not complete the response.", 502);
          const output = Array.isArray(response.output) ? response.output.map(object) : [];
          const call = output.find(item => item.type === "function_call");
          if (call) turn.getStore()?.set(String(call.call_id), output);
          completed = true;
          yield chunk({}, tools.size ? "tool_calls" : "stop");
          yield { id, object: "chat.completion.chunk", created, model: body.model, choices: [], usage: usageOf(response.usage) };
          return;
        } else if (["response.failed", "response.incomplete", "error"].includes(String(event.type))) {
          const error = object(object(event.response).error ?? event.error ?? event);
          const code = typeof error.code === "string" ? error.code : "incomplete_response";
          // Never forward arbitrary provider diagnostics into logs or app UI.
          yield { error: { code, type: "chatgpt_error", message: "ChatGPT could not complete this request. Review Inference settings and Manage usage." } };
          return;
        }
      }
      if (!completed) yield { error: { code: "truncated_stream", type: "chatgpt_error", message: "ChatGPT stream ended before completion. Retry the request." } };
    }
    const headers = new Headers();
    for (const name of ["x-request-id", "openai-request-id"]) { const value = upstream.headers.get(name); if (value) headers.set(name, value); }
    if (!body.stream) {
      let usage: unknown;
      for await (const event of translated()) {
        if ("error" in event) return Response.json(event, { status: 502, headers });
        if ("usage" in event) usage = event.usage;
      }
      if (!completed) throw new ChatGPTError("incomplete_response", "ChatGPT did not complete the response.", 502);
      const toolCalls = [...tools.values()].map(tool => ({ id: tool.id, type: "function", function: { name: tool.name, arguments: tool.arguments } }));
      return Response.json({ id, object: "chat.completion", created, model: body.model, choices: [{ index: 0, finish_reason: tools.size ? "tool_calls" : "stop", message: { role: "assistant", content: text || null, ...(tools.size ? { tool_calls: toolCalls } : {}) } }], usage }, { headers });
    }
    const iterator = translated(); const encoder = new TextEncoder();
    headers.set("Content-Type", "text/event-stream");
    return new Response(new ReadableStream({
      async pull(destination) {
        try {
          const next = await iterator.next();
          if (next.done) { destination.enqueue(encoder.encode("data: [DONE]\n\n")); destination.close(); }
          else destination.enqueue(encoder.encode(`data: ${JSON.stringify(next.value)}\n\n`));
        } catch (error) { destination.error(error); }
      },
      async cancel() { controller.abort(); await iterator.return(undefined); },
    }), { headers });
  };
}
