import { expect, it, vi } from "vitest";
const factories = vi.hoisted(() => ({ claude: vi.fn(() => ({ provider: "claude" })), openai: vi.fn((client: unknown) => ({ client })), client: vi.fn(function (settings: unknown) { return settings; }) }));
vi.mock("@/lib/inference/claude/backend", () => ({ createClaudeBackend: factories.claude }));
vi.mock("@/lib/inference/openai", () => ({ openAIBackend: factories.openai }));
vi.mock("openai", () => ({ default: factories.client }));
import { getInference } from "@/lib/inference";
import { withInferenceModel } from "@/lib/inference/selection";

it("selects and caches a separate client for each backend without leaking a turn's selection", () => {
  const selected = (backend: string) => ({ id: backend, label: backend, backend, model: "fixture", dashboardModel: "fixture" });
  const local = withInferenceModel(selected("openai-compatible"), () => getInference());
  const claude = withInferenceModel(selected("claude-code"), () => getInference());
  const chatgpt = withInferenceModel(selected("chatgpt"), () => getInference());
  expect(claude).not.toBe(local);
  expect(chatgpt).not.toBe(local);
  expect(factories.claude).toHaveBeenCalledTimes(1);
  expect(factories.openai).toHaveBeenCalledTimes(2);
  expect(factories.client.mock.calls[0][0]).toHaveProperty("fetch", globalThis.fetch);
  expect(factories.client.mock.calls[1][0]).not.toHaveProperty("fetch", globalThis.fetch);
  expect(withInferenceModel(selected("claude-code"), () => getInference())).toBe(claude);
  expect(withInferenceModel(selected("openai-compatible"), () => getInference())).toBe(local);
});
