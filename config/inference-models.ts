import { z } from "zod";
import type { CommonSettings } from "./settings";

const entry = z.object({
  id: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/).refine(id => id !== "default"),
  label: z.string().trim().min(1).max(100),
  backend: z.enum(["openai-compatible", "chatgpt", "claude-code"]),
  model: z.string().trim().min(1).max(200),
  dashboardModel: z.string().trim().min(1).max(200).optional(),
}).strict();
export type InferenceModel = { id: string; label: string; backend: string; model: string; dashboardModel: string };

/** Only operator-approved identifiers cross the request boundary; never endpoints or credentials. */
export function inferenceModels(settings: Pick<CommonSettings["inference"], "modelsJson" | "backend" | "model" | "dashboardModel">): InferenceModel[] {
  let extra: z.infer<typeof entry>[];
  try {
    extra = z.array(entry).max(50).parse(JSON.parse(settings.modelsJson || "[]"));
    if (new Set(extra.map(model => model.id)).size !== extra.length) throw new Error();
  } catch { throw new Error("LLM_MODELS must be a JSON array of unique model entries (id, label, backend, model, optional dashboardModel); default is reserved"); }
  return [
    { id: "default", label: settings.model, backend: settings.backend, model: settings.model, dashboardModel: settings.dashboardModel },
    ...extra.map(model => ({ ...model, dashboardModel: model.dashboardModel ?? model.model })),
  ];
}
