import type OpenAI from "openai";
import type { InferenceBackend } from "./contracts";
import { createInferenceRun } from "./run";

/** Ollama and ChatGPT retain the SDK's native tool execution and retry behavior. */
export function openAIBackend(client: OpenAI, performanceMetrics: boolean): InferenceBackend {
  return {
    chat: { completions: { create: (body, options) => client.chat.completions.create(body, options) } },
    runAgent(request) {
      return createInferenceRun(request.messages, async sink => {
        const runner = client.chat.completions.runTools({
          model: request.model, messages: request.messages, stream: true,
          tools: request.tools.map(tool => ({ type: "function", function: {
            name: tool.name, description: tool.description, parameters: tool.parameters,
            parse: (input: string) => JSON.parse(input || "{}") as unknown,
            function: (input: unknown) => tool.execute(input, request.context),
          } })),
          ...(performanceMetrics ? { stream_options: { include_usage: true } } : {}),
        }, { signal: request.signal, maxChatCompletions: request.maxRounds });
        runner.on("chunk", chunk => {
          sink.partialMessage = runner.currentChatCompletionSnapshot?.choices[0]?.message;
          sink.chunk(chunk);
        });
        runner.on("message", message => { sink.partialMessage = undefined; sink.message(message); });
        await runner.done();
      });
    },
  };
}
