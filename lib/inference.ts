import "server-only";

import OpenAI from "openai";
import { config, secrets } from "@/config";
import { chatGPTFetch } from "./inference/chatgpt/transport";
export { withInferenceTurn } from "./inference/chatgpt/transport";
import { measuredInferenceFetch } from "./inference/performance";
import { openAIBackend } from "./inference/openai";
import { createClaudeBackend } from "./inference/claude/backend";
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

let client: InferenceBackend | undefined;
export function getInference(): InferenceBackend {
  const settings = config().inference;
  client ??= settings.backend === "claude-code"
    ? createClaudeBackend({ directory: settings.claudeConfigDir, timeoutMs: settings.timeoutMs, performanceMetrics: settings.performanceMetrics })
    : openAIBackend(createInferenceClient({ baseUrl: settings.baseUrl, apiKey: secrets.llmApiKey(), timeoutMs: settings.timeoutMs, performanceMetrics: settings.performanceMetrics, backend: settings.backend, chatGPTAuthDir: settings.chatGPTAuthDir }), settings.performanceMetrics);
  return client;
}
