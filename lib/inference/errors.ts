export class InferenceError extends Error {
  constructor(readonly code: string, message: string, readonly status = 502) {
    super(message); this.name = "InferenceError";
  }
}

/** Provider diagnostics may include prompts or paths; show only controlled messages. */
export function claudeFailure(code: string): InferenceError {
  if (["authentication_failed", "oauth_org_not_allowed", "sign_in_required"].includes(code)) return new InferenceError("claude_sign_in_required", "Claude Code needs subscription sign-in. Open Inference settings for connection instructions.", 401);
  if (code === "rate_limit") return new InferenceError("rate_limited", "Claude plan usage is rate-limited. Review Claude usage settings before retrying.", 429);
  if (code === "model_not_found") return new InferenceError("model_not_found", "The selected Claude model is unavailable for this account. Review Inference settings.", 400);
  return new InferenceError("claude_inference_failed", "Claude Code could not complete this request. Review Inference settings and Claude account access.");
}
