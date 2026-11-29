import type { ChatCompletionChunk } from "openai/resources/chat/completions";
import type { InferenceRun, Message, PartialAssistant } from "./contracts";

export type RunSink = {
  messages: Message[];
  partialMessage: PartialAssistant | undefined;
  chunk(chunk: ChatCompletionChunk): void;
  message(message: Message): void;
};

/** Register listeners synchronously; both native runners begin in the next microtask. */
export function createInferenceRun(initial: Message[], execute: (sink: RunSink) => Promise<void>): InferenceRun {
  const chunks: ((chunk: ChatCompletionChunk) => void)[] = [];
  const messages: ((message: Message) => void)[] = [];
  const sink: RunSink = {
    messages: [...initial], partialMessage: undefined,
    chunk(chunk) { for (const listener of chunks) listener(chunk); },
    message(message) { sink.messages.push(message); for (const listener of messages) listener(message); },
  };
  const done = Promise.resolve().then(() => execute(sink));
  void done.catch(() => {}); // The route observes failure through done().
  const runner: InferenceRun = {
    get messages() { return sink.messages; },
    get partialMessage() { return sink.partialMessage; },
    on(event: "chunk" | "message", listener: ((value: ChatCompletionChunk) => void) | ((value: Message) => void)) {
      if (event === "chunk") chunks.push(listener as (chunk: ChatCompletionChunk) => void);
      else messages.push(listener as (message: Message) => void);
      return runner;
    },
    done: () => done,
  };
  return runner;
}
