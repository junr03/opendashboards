import { EventType, type BaseEvent } from "@ag-ui/core";
import { waitUntil } from "@vercel/functions";
import { APIError } from "openai";
import { InferenceError } from "@/lib/inference/errors";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";

import { resolveInferenceModel, withInferenceModel, currentInferenceModel } from "@/lib/inference/selection";
import { getInference, withInferenceTurn } from "@/lib/inference";
import { track } from "@/lib/analytics";
import { agentTools, maxRounds, model, SYSTEM_PROMPT, type TurnContext } from "@/lib/agent";
import { createAgUiTranslator, sse } from "@/lib/agent/ag-ui";
import { DASHBOARD_STARTED } from "@/lib/agent/events";
import { answerStoppedCalls, chatBodySchema, VIEWING_DASHBOARD, type ChatBody } from "@/lib/agent/messages";
import { getAppService, getThreadService } from "@/lib/apps";
import { getDb } from "@/lib/db";
import { decide } from "@/lib/orgs/policy";
import { getGate } from "@/lib/plans";
import { getDashboardService } from "@/lib/dashboards";
import { appGroups } from "@/lib/dashboards/cloud";
import { HttpError, readJson, route } from "@/lib/http";
import { addLogContext, logError } from "@/lib/log";
import { count } from "@/lib/metrics";
import { config } from "@/config";
import { createInferencePerformance } from "@/lib/inference/performance";
import { PERFORMANCE_EVENT } from "@/lib/inference/measurements";

type Ctx = { params: Promise<{ appId: string }> };

const MAX_BODY_BYTES = 2 * 1024 * 1024;

// Dashboards build inside the turn (the model checks the data first), so a turn needs time to finish.
export const maxDuration = 300;

/**
 * One turn of the Build chat. Runs the agent's tool loop over the configured model server
 * and streams it as AG-UI events (text, tool calls and their results) for
 * the chat's `agUIAdapter`. When the turn ends, or the user stops it, it's
 * saved to the local conversation.
 */
export const POST = route<Ctx>(async (request, user, { params }) => {
  const startedAt = Date.now();
  const profiling = createInferencePerformance(config().inference.performanceMetrics, request.signal);
  const { appId } = await params;
  addLogContext({ app: appId });
  const parsed = chatBodySchema.safeParse(await readJson(request, { maxBytes: MAX_BODY_BYTES }));
  if (!parsed.success) throw new HttpError(400, parsed.error.issues[0]?.message ?? "Invalid chat request");
  const selectedModel = resolveInferenceModel(parsed.data.modelId);
  if (!selectedModel) throw new HttpError(400, "This model is no longer configured. Choose an available model in the Build panel.");
  const { threadId, messages, context } = parsed.data as ChatBody;
  const runId = typeof parsed.data.runId === "string" ? parsed.data.runId : crypto.randomUUID();
  addLogContext({ thread: threadId, run: runId });

  // Building is for members who can change the app: never a viewer, whatever the app grants the team.
  const app = await getAppService().get(user.id, appId);
  if (!app) throw new HttpError(404, "App not found");
  const building = decide("app", "build", app.facts);
  if (!building.allowed) throw new HttpError(403, building.reason);
  // A view-only workspace (over its plan's limits) can't build until it fits again.
  const refused = await getGate()(getDb(), app.orgId, "chat", user.id);
  if (refused) throw new HttpError(402, refused.message);

  const threads = getThreadService();
  if (!(await threads.belongsTo(user.id, appId, threadId))) throw new HttpError(404, "Thread not found");

  // What's on screen, if it's one of this app's dashboards: "this dashboard" means that one.
  const viewingId = context?.find((entry) => entry.description === VIEWING_DASHBOARD)?.value;
  const viewing = viewingId
    ? (await getDashboardService().list(user.id, appId)).find((row) => row.artifactId === viewingId)
    : undefined;
  const system: ChatCompletionMessageParam[] = [{ role: "system", content: SYSTEM_PROMPT }];
  // The data sources the user put in this app: the agent works from these unless asked otherwise.
  if (app.connections.length) {
    const list = app.connections.map((connection) => `${connection.name} (${connection.type}, id ${connection.id})`).join("; ");
    system.push({
      role: "system",
      content: `This app's data sources: ${list}. Use these unless the user asks for another of their connections.`,
    });
  }
  if (viewing) {
    system.push({
      role: "system",
      content: `The user is looking at the dashboard "${viewing.title}" (id ${viewing.artifactId}). "This dashboard" means that one.`,
    });
  }

  const encoder = new TextEncoder();
  // Whoever builds here can change the app, so Cloud is told they hold its edit group.
  const turn: TurnContext = {
    userId: user.id,
    groupIds: [appGroups(appId).edit],
    appId,
    orgId: app.orgId,
    signal: request.signal,
    dashboards: [],
  };

  const trackTurn = (outcome: string, cause: string, turnMessages: ChatCompletionMessageParam[]) => {
    const results = turnMessages.filter((message) => message.role === "tool");
    track(user.id, "chat_turn_finished", {
      app_id: appId,
      outcome,
      cause,
      duration_ms: Date.now() - startedAt,
      tool_calls: results.length,
      tool_errors: results.filter((message) => typeof message.content === "string" && message.content.startsWith('{"error":')).length,
      dashboards_changed: turn.dashboards.length,
    }, app.orgId);
  };

  const body = new ReadableStream({
    async start(controller) {
      return withInferenceModel(selectedModel, () => profiling.run(() => withInferenceTurn(async () => {
        const emit = (event: BaseEvent) => controller.enqueue(encoder.encode(sse(event)));
        const emitPerformance = (outcome: "completed" | "failed") => {
          const report = profiling.finish(outcome);
          if (report) emit({ type: EventType.CUSTOM, name: PERFORMANCE_EVENT, value: report } as BaseEvent);
        };
        const translate = createAgUiTranslator(emit);
        turn.onDashboardStarted = (started) => emit({ type: EventType.CUSTOM, name: DASHBOARD_STARTED, value: started } as BaseEvent);
        emit({ type: EventType.RUN_STARTED, threadId, runId } as BaseEvent);

        const runner = getInference().runAgent({
          model: model(), messages: [...system, ...messages], tools: agentTools(),
          context: turn, signal: request.signal, maxRounds: maxRounds(),
        });
        runner.on("chunk", (chunk) => translate.chunk(chunk));
        runner.on("message", (message) => translate.message(message));

        // The new turn: the user's message, then every message the loop added.
        const newMessages = () => runner.messages.slice(system.length - 1 + messages.length) as ChatCompletionMessageParam[];

        const save = async (turnMessages: ChatCompletionMessageParam[]) => {
          try {
            await threads.append(user.id, appId, threadId, runId, turnMessages);
          } catch (error) {
            logError("chat.save", error);
          }
        };

        try {
          await runner.done();
          translate.finish();
          count("opendashboards.chat.turn", { outcome: "completed", cause: "none" });
        } catch (error) {
          if (request.signal.aborted) {
            profiling.finish("cancelled");
            count("opendashboards.chat.turn", { outcome: "cancelled", cause: "none" });
            trackTurn("cancelled", "none", newMessages());
            // Stopped: saved as far as it got, including the message the model was still
            // writing, so the chat still has it after a reload. The browser has gone, so
            // waitUntil keeps the function alive for the save.
            const writing = runner.partialMessage;
            const partial: ChatCompletionMessageParam[] =
              writing?.content || writing?.tool_calls?.length
                ? [{ role: "assistant", content: writing.content ?? null, tool_calls: writing.tool_calls }]
                : [];
            waitUntil(save(answerStoppedCalls([...newMessages(), ...partial])));
            controller.close();
            return;
          }
          logError("chat.turn", error);
          const failure = turnFailure(error);
          count("opendashboards.chat.turn", { outcome: "failed", cause: failure.cause });
          trackTurn("failed", failure.cause, newMessages());
          translate.finish();
          emitPerformance("failed");
          emit({ type: EventType.RUN_ERROR, message: failure.message } as BaseEvent);
          controller.close();
          return; // Failed: save nothing.
        }

        // Saved before the stream closes: a Vercel Function can stop once its response ends.
        const turnMessages = newMessages();
        trackTurn("completed", "none", turnMessages);
        await save(turnMessages);
        emitPerformance("completed");
        emit({ type: EventType.RUN_FINISHED, threadId, runId } as BaseEvent);
        controller.close();
      })));
    },
  });

  return new Response(body, {
    headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform" },
  });
});

/** What the chat shows when a turn fails, the model server's refusals by name, and a label for alerts. */
function turnFailure(error: unknown): { cause: string; message: string } {
  if (error instanceof InferenceError) return { cause: error.status === 401 ? "key_refused" : error.status === 429 ? "rate_limited" : "upstream_error", message: error.message };
  if (error instanceof APIError) {
    if (currentInferenceModel().backend === "chatgpt") {
      const code = error.code ?? "";
      if (code === "subscription_sharing_usage_limit_exceeded") return { cause: "rate_limited", message: "ChatGPT plan usage limit reached. Open Inference settings → Manage usage to review your app and plan limits, or choose another model in the Build panel." };
      if (code === "subscription_sharing_user_not_eligible") return { cause: "key_refused", message: "ChatGPT plan usage is unavailable for this account or workspace. Select another authorized account or Ollama." };
      if (error.status === 401 || ["chatgpt_sign_in_required", "consent_required", "identity_mismatch"].includes(code)) return { cause: "key_refused", message: "ChatGPT needs sign-in or plan permission. Open Inference settings for reconnection instructions." };
      if (error.status === 403) return { cause: "key_refused", message: "ChatGPT refused this request because of account, workspace or access restrictions. Review Inference settings." };
    }
    // An error the model server sends inside the stream has no HTTP status; its code carries it ("429").
    const status = error.status ?? (typeof error.code === "string" ? Number(error.code) : undefined);
    if (status === 429) {
      return { cause: "rate_limited", message: "The model server is rate-limiting requests right now. Retry after the model server has capacity." };
    }
    if (status === 401 || status === 403) return { cause: "key_refused", message: "The model server refused the configured API key." };
    if (status === 402) return { cause: "out_of_credits", message: "The model server says this account is out of credits." };
    if (typeof status === "number" && status >= 500) {
      return { cause: "upstream_error", message: `The model server had an error (HTTP ${status}). Try again.` };
    }
  }
  return { cause: "other", message: "The agent stopped unexpectedly. Try again." };
}
