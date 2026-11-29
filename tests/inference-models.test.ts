import { describe, expect, it } from "vitest";
import { settingsFor, settingsProblems } from "@/config";
import { inferenceModels } from "@/config/inference-models";
import { currentInferenceModel, resolveInferenceModel, withInferenceModel } from "@/lib/inference/selection";
import { model } from "@/lib/agent";
import { chatBodySchema } from "@/lib/agent/messages";

const settings = () => structuredClone(settingsFor("local"));
const choice = { id: "local", label: "Local Qwen", backend: "openai-compatible", model: "qwen3:8b" };

describe("configured model choices", () => {
  it("keeps the legacy default and defaults each extra generation model to its chat model", () => {
    const s = settings().inference;
    s.dashboardModel = "legacy-generation";
    s.modelsJson = JSON.stringify([choice, { ...choice, id: "other", dashboardModel: "generation" }]);
    expect(inferenceModels(s)).toEqual([
      { id: "default", label: s.model, backend: s.backend, model: s.model, dashboardModel: "legacy-generation" },
      { ...choice, dashboardModel: choice.model },
      { ...choice, id: "other", dashboardModel: "generation" },
    ]);
  });
  it.each(["{", "null", "{}", JSON.stringify([{ ...choice, id: "default" }]), JSON.stringify([choice, choice]), JSON.stringify([{ ...choice, backend: "arbitrary" }]), JSON.stringify([{ ...choice, baseUrl: "http://attacker" }]), JSON.stringify([{ ...choice, model: " " }])])("rejects malformed or unsafe catalog %s", json => {
    const s = settings();
    s.inference.modelsJson = json;
    expect(settingsProblems("local", s).join(" ")).toContain("LLM_MODELS");
  });
  it("requires protected directories for alternate hosted backends too", () => {
    const s = settings();
    s.inference.modelsJson = JSON.stringify([{ ...choice, backend: "chatgpt" }, { ...choice, id: "claude", backend: "claude-code" }]);
    expect(settingsProblems("local", s).join(" ")).toMatch(/CHATGPT_AUTH_DIR.*CLAUDE_CONFIG_DIR/);
    s.inference.chatGPTAuthDir = "/chatgpt";
    s.inference.claudeConfigDir = "/claude";
    expect(settingsProblems("local", s)).toEqual([]);
  });
  it("rejects unconfigured request IDs and validates the modelId type", () => {
    expect(resolveInferenceModel("unconfigured")).toBeUndefined();
    expect(resolveInferenceModel()?.id).toBe("default");
    expect(chatBodySchema.safeParse({ threadId: "thread_test", modelId: { model: "arbitrary" }, messages: [{ role: "user", content: "Hi" }] }).success).toBe(false);
  });
  it("isolates interleaved turns and propagates their model to nested work", async () => {
    const baseline = currentInferenceModel();
    const first = { ...choice, dashboardModel: "dashboard-a" };
    const second = { ...first, id: "second", backend: "claude-code", model: "sonnet", dashboardModel: "opus" };
    await Promise.all([first, second].map((selected, index) => withInferenceModel(selected, async () => {
      await new Promise(resolve => setTimeout(resolve, index ? 1 : 10));
      expect(currentInferenceModel()).toEqual(selected);
      expect(model()).toBe(selected.model);
      await Promise.resolve().then(() => expect(currentInferenceModel().dashboardModel).toBe(selected.dashboardModel));
    })));
    expect(currentInferenceModel()).toEqual(baseline);
  });
});
