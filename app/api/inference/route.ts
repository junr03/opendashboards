import { route } from "@/lib/http";
import { inferenceStatus } from "@/lib/inference/chatgpt/status";

// Display metadata only. No tokens, registrations, paths, or authorization URLs.
export const GET = route(async () => Response.json(await inferenceStatus(), { headers: { "Cache-Control": "no-store" } }));
