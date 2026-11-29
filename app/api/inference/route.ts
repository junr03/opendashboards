import { configuredModels } from "@/lib/inference/selection";
import { route } from "@/lib/http";
import { inferenceStatus } from "@/lib/inference/status";

// Display metadata only. No tokens, registrations, paths, or authorization URLs.
export const GET = route(async () => {
  const models = configuredModels();
  const providers = await Promise.all([...new Set(models.map(model => model.backend))].map(backend => inferenceStatus(backend)));
  return Response.json({ ...providers[0], models, providers, defaultModelId: "default" }, { headers: { "Cache-Control": "no-store" } });
});
