import "server-only";

import OpenAI from "openai";
import { config, secrets } from "@/config";
import { chatGPTFetch } from "./inference/chatgpt/transport";
export { withInferenceTurn } from "./inference/chatgpt/transport";
import { measuredInferenceFetch } from "./inference/performance";
import { openAIBackend } from "./inference/openai";
import { createClaudeBackend } from "./inference/claude/backend";
import { currentInferenceModel } from "./inference/selection";
import type { InferenceBackend } from "./inference/contracts";

/** All model calls go directly to the operator's endpoint. */
export function createInferenceClient({ baseUrl, apiKey, timeoutMs = 300_000, performanceMetrics = false, backend = "openai-compatible", chatGPTAuthDir = "" }: {
  baseUrl: string; apiKey?: string; timeoutMs?: number; performanceMetrics?: boolean; backend?: string; chatGPTAuthDir?: string;
}) {
  const transport = backend === "chatgpt" ? chatGPTFetch({ directory: chatGPTAuthDir }) : globalThis.fetch;
  return new OpenAI({ baseURL: baseUrl, apiKey: apiKey || "local-inference", timeout: timeoutMs, maxRetries: 2,
    fetch: performanceMetrics ? measuredInferenceFetch(transport) : transport,
  });
}

const clients = new Map<string, InferenceBackend>();
export function getInference(): InferenceBackend {
  const settings = config().inference;
  const backend = currentInferenceModel().backend;
  let client = clients.get(backend);
  client ??= backend === "claude-code"
    ? createClaudeBackend({ directory: settings.claudeConfigDir, timeoutMs: settings.timeoutMs, performanceMetrics: settings.performanceMetrics })
    : openAIBackend(createInferenceClient({ baseUrl: settings.baseUrl, apiKey: secrets.llmApiKey(), timeoutMs: settings.timeoutMs, performanceMetrics: settings.performanceMetrics, backend, chatGPTAuthDir: settings.chatGPTAuthDir }), settings.performanceMetrics);
  clients.set(backend, client);
  return client;
}
