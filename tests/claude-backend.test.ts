import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createClaudeBackend, claudePrompt, type ClaudeQuery } from "@/lib/inference/claude/backend";
import { claudeEnvironment } from "@/lib/inference/claude/runtime.mjs";
import { createInferencePerformance, withInferencePhase } from "@/lib/inference/performance";
import type { AgentRequest } from "@/lib/inference/contracts";

const signal = () => new AbortController().signal;
const toolName = "mcp__opendashboards__get_sources";
const status = vi.fn(async () => ({ connected: true, account: "operator@example.test", problem: null }));
const request = (abortSignal = signal()): AgentRequest<{ userId: string; signal: AbortSignal }> => ({
  model: "sonnet", messages: [{ role: "system", content: "private-instructions" }, { role: "user", content: "private-prompt" }],
  context: { userId: "owner", signal: abortSignal }, signal: abortSignal, maxRounds: 4,
  tools: [{ name: "get_sources", description: "Read owned sources", parameters: { type: "object", properties: { name: { type: "string" } }, required: ["name"] }, execute: async (input, context) => ({ owner: context.userId, input }) }],
});
const event = (value: object) => ({ type: "stream_event", event: value });
const start = (id = "msg_fixture") => event({ type: "message_start", message: { id, usage: { input_tokens: 10, cache_read_input_tokens: 2, cache_creation_input_tokens: 3 } } });
const delta = (text: string) => event({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } });
function* end(reason = "end_turn") {
  yield event({ type: "message_delta", delta: { stop_reason: reason }, usage: { output_tokens: 7 } });
  yield event({ type: "message_stop" });
}
const result = { type: "result", subtype: "success", is_error: false };
function backend(query: ClaudeQuery, options = {}) {
  return createClaudeBackend({ directory: "/protected/claude", executable: "/fixture/claude", performanceMetrics: true, ...options }, { query, status });
}
function fixture(run: (params: Parameters<ClaudeQuery>[0]) => AsyncGenerator<unknown>) {
  const close = vi.fn();
  const query: ClaudeQuery = params => Object.assign(run(params), { close });
  return { query, close };
}
afterEach(() => vi.restoreAllMocks());

describe("Claude native backend", () => {
  it("runs only registered app tools through MCP and preserves streamed/stored conversation order", async () => {
    const log = vi.spyOn(console, "info").mockImplementation(() => {});
    const req = request();
    const execute = vi.spyOn(req.tools[0], "execute");
    const mock = fixture(async function* ({ options, prompt }) {
      expect(options).toMatchObject({ tools: [], allowedTools: [toolName], strictMcpConfig: true, settingSources: [], persistSession: false, includePartialMessages: true, settings: { forceLoginMethod: "claudeai" } });
      expect(options.env).toMatchObject({ CLAUDE_CONFIG_DIR: "/protected/claude", CLAUDE_CODE_MAX_OUTPUT_TOKENS: "16384" });
      expect(options.cwd).not.toBe(process.cwd());
      for await (const message of prompt) expect(message.message.content).toContain("private-prompt");
      const config = options.mcpServers!.opendashboards;
      if (!config || config.type !== "sdk") throw new Error("Missing app tools");
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await config.instance.connect(serverTransport);
      const client = new Client({ name: "fixture", version: "1" });
      await client.connect(clientTransport);
      expect((await client.listTools()).tools.map(tool => tool.name)).toEqual(["get_sources"]);
      yield start("tool_round");
      yield event({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "call_1", name: toolName, input: {} } });
      yield event({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"name":"private-source"}' } });
      yield* end("tool_use");
      // Complete block notifications from the CLI must not append duplicates.
      yield { type: "assistant", message: { id: "tool_round", content: [{ type: "tool_use", id: "call_1", name: toolName, input: { name: "private-source" } }] } };
      const toolResult = await client.callTool({ name: "get_sources", arguments: { name: "private-source" } });
      expect(toolResult).toMatchObject({ content: [{ type: "text", text: '{"owner":"owner","input":{"name":"private-source"}}' }] });
      expect(await client.callTool({ name: "Bash", arguments: { command: "id" } })).toMatchObject({ isError: true });
      yield { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "call_1", content: toolResult.content }] } };
      yield start("final_round"); yield delta("Done."); yield* end();
      await client.close(); yield result;
    });
    const profile = createInferencePerformance(true);
    const scoped = await profile.run(async () => { const run = backend(mock.query).runAgent(req); await run.done(); return run; });
    expect(scoped.messages.slice(2)).toMatchObject([
      { role: "assistant", tool_calls: [{ id: "call_1", function: { name: "get_sources", arguments: '{"name":"private-source"}' } }] },
      { role: "tool", tool_call_id: "call_1", content: '{"owner":"owner","input":{"name":"private-source"}}' }, { role: "assistant", content: "Done." },
    ]);
    expect(execute).toHaveBeenCalledOnce();
    expect(execute.mock.calls[0][1]).toMatchObject({ userId: "owner" });
    expect(mock.close).toHaveBeenCalledOnce();
    expect(profile.finish("completed")!.calls).toMatchObject([
      { outcome: "completed", prompt_tokens: 15, cached_prompt_tokens: 2, completion_tokens: 7, status: null },
      { outcome: "completed", prompt_tokens: 15, completion_tokens: 7, status: null },
    ]);
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/private-|operator@example/);
  });

  it("resolves short app tool names from prompts and history without enabling other tools", async () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    const req = request();
    req.messages.push(
      { role: "assistant", content: null, tool_calls: [{ id: "old", type: "function", function: { name: "get_sources", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "old", content: "prior-source" },
    );
    const mock = fixture(async function* ({ options }) {
      yield start("short_name_round");
      yield event({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "short_call", name: "get_sources", input: {} } });
      yield event({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"name":"source"}' } });
      yield* end("tool_use");
      expect(options.toolAliases).toEqual({ get_sources: toolName });
      for (const name of ["get_sources", toolName]) {
        expect(await options.canUseTool!(name, { name: "source" }, { signal: req.signal, toolUseID: "short_call", requestId: "allow" })).toMatchObject({ behavior: "allow" });
      }
      for (const name of ["Bash", "not_registered", "mcp__other__get_sources"]) {
        expect(await options.canUseTool!(name, {}, { signal: req.signal, toolUseID: "denied", requestId: "deny" })).toMatchObject({ behavior: "deny" });
      }
      yield { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "short_call", content: "source-result" }] } };
      yield start("final_round"); yield delta("Done."); yield* end(); yield result;
    });
    const run = backend(mock.query).runAgent(req);
    await expect(run.done()).resolves.toBeUndefined();
    expect(run.messages.slice(req.messages.length)).toMatchObject([
      { role: "assistant", tool_calls: [{ id: "short_call", function: { name: "get_sources", arguments: '{"name":"source"}' } }] },
      { role: "tool", tool_call_id: "short_call", content: "source-result" },
      { role: "assistant", content: "Done." },
    ]);
  });

  it("returns a complete buffered dashboard response and records its phase without TTFT", async () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    const mock = fixture(async function* ({ options }) {
      expect(options.mcpServers).toEqual({}); expect(options.tools).toEqual([]);
      yield start(); yield delta('{"program":"'); yield delta('fixture","scripts":{}}'); yield* end(); yield result;
    });
    const profile = createInferencePerformance(true);
    const completion = await profile.run(() => withInferencePhase("dashboard", () => backend(mock.query).chat.completions.create({ model: "sonnet", messages: request().messages, stream: false, max_tokens: 2000 }, { signal: signal() })));
    expect(completion.choices[0]).toMatchObject({ finish_reason: "stop", message: { content: '{"program":"fixture","scripts":{}}' } });
    expect(profile.finish("completed")!.calls[0]).toMatchObject({ phase: "dashboard", streaming: false, ttft_ms: null, first_output_ms: null });
  });

  it("propagates abort to the native process and retains partial output for the route", async () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    const controller = new AbortController();
    const mock = fixture(async function* ({ options }) {
      yield start(); yield delta("Partial");
      if (!options.abortController!.signal.aborted) await new Promise<void>(resolve => options.abortController!.signal.addEventListener("abort", () => resolve(), { once: true }));
      expect(options.abortController!.signal.aborted).toBe(true);
    });
    const run = backend(mock.query).runAgent(request(controller.signal));
    run.on("chunk", value => { if (value.choices[0]?.delta.content) controller.abort(); });
    await expect(run.done()).rejects.toThrow();
    expect(run.partialMessage?.content).toBe("Partial"); expect(mock.close).toHaveBeenCalledOnce();
  });

  it.each(["truncated", "failed", "unknown-tool", "max-turns", "fallback"])("fails closed for %s native output", async mode => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    const mock = fixture(async function* () {
      yield start(); yield delta("Partial");
      if (mode === "failed") throw new Error("private-token private-prompt");
      if (mode === "unknown-tool") yield event({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "x", name: "Bash" } });
      if (mode === "fallback") yield { type: "system", subtype: "model_refusal_fallback" };
      if (mode === "max-turns") { yield* end(); yield { type: "result", subtype: "error_max_turns", is_error: true }; }
    });
    const run = backend(mock.query).runAgent(request());
    await expect(run.done()).rejects.toThrow();
    if (mode === "unknown-tool") await expect(run.done()).rejects.toMatchObject({ code: "unknown_tool", message: "Claude requested an unavailable tool." });
    await run.done().catch(error => expect(error.message).not.toMatch(/private-/));
    expect(mock.close).toHaveBeenCalledOnce();
  });

  it("reports rate limits and missing subscription login without falling back to API billing", async () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    const mock = fixture(async function* () { yield { type: "assistant", error: "rate_limit" }; });
    await expect(backend(mock.query).runAgent(request()).done()).rejects.toMatchObject({ status: 429 });
    const query = vi.fn(mock.query);
    const client = createClaudeBackend({ directory: "/protected", executable: "/fixture" }, { query, status: async () => ({ connected: false, account: null, problem: null }) });
    await expect(client.runAgent(request()).done()).rejects.toMatchObject({ status: 401 });
    expect(query).not.toHaveBeenCalled();
  });

  it("isolates CLI credentials/provider config and carries prior tool results as history data", () => {
    const env = claudeEnvironment("/protected", "/empty", { PATH: "/bin", ANTHROPIC_API_KEY: "private-key", ANTHROPIC_BASE_URL: "http://evil", CLAUDE_CODE_OAUTH_TOKEN: "private-token", DATABASE_URL: "private-db", CLAUDECODE: "1" });
    expect(env).toMatchObject({ PATH: "/bin", HOME: "/empty", CLAUDE_CONFIG_DIR: "/protected" });
    for (const key of ["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_OAUTH_TOKEN", "DATABASE_URL", "CLAUDECODE"]) expect(env[key]).toBeUndefined();
    const messages = [...request().messages, { role: "tool" as const, tool_call_id: "old", content: "prior-source" }];
    expect(claudePrompt(messages)).toMatchObject({ system: "private-instructions" });
    expect(claudePrompt(messages).prompt).toContain('"tool_call_id":"old"');
  });
});
