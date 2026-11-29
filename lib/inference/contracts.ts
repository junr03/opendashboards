import type { ChatCompletion, ChatCompletionChunk, ChatCompletionCreateParamsNonStreaming, ChatCompletionMessageParam } from "openai/resources/chat/completions";

/** The app stores one conversation format; provider wire formats stay in adapters. */
export type Message = ChatCompletionMessageParam;
export type PartialAssistant = { content?: string | null; tool_calls?: Extract<Message, { role: "assistant" }>["tool_calls"] };
export type ToolContext = { signal: AbortSignal };
export type InferenceTool<C extends ToolContext> = {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  execute(input: unknown, context: C): Promise<unknown>;
};
export type AgentRequest<C extends ToolContext> = {
  model: string;
  messages: Message[];
  tools: InferenceTool<C>[];
  context: C;
  signal: AbortSignal;
  maxRounds: number;
};
export type InferenceRun = {
  readonly messages: Message[];
  readonly partialMessage: PartialAssistant | undefined;
  on(event: "chunk", listener: (chunk: ChatCompletionChunk) => void): InferenceRun;
  on(event: "message", listener: (message: Message) => void): InferenceRun;
  done(): Promise<void>;
};
export type CompletionClient = { chat: { completions: {
  create(body: ChatCompletionCreateParamsNonStreaming, options: { signal: AbortSignal }): Promise<ChatCompletion>;
} } };
export type InferenceBackend = CompletionClient & {
  runAgent<C extends ToolContext>(request: AgentRequest<C>): InferenceRun;
};
