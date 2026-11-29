import "server-only";
import { claudeStatus } from "./claude/runtime.mjs";
import { config } from "@/config";
import { createChatGPTSession } from "./chatgpt/session.mjs";

export async function inferenceStatus(backend = config().inference.backend) {
  const settings = config().inference;
  let account: string | null = null, connected = false, sharing = false;
  let problem: string | null = null;
  if (backend === "claude-code") {
    try {
      const status = await claudeStatus(settings.claudeConfigDir);
      ({ account, connected, problem } = status);
      sharing = connected;
    } catch { problem = "Claude Code credentials could not be checked. Ask the operator to check its protected configuration directory."; }
  } else if (backend === "chatgpt" && settings.chatGPTAuthDir) {
    try {
      const saved = await createChatGPTSession(settings.chatGPTAuthDir).read();
      account = saved?.email ?? (saved ? "Connected ChatGPT account" : null);
      connected = !!saved?.refresh_token;
      sharing = saved?.scopes.includes("chatgpt.tokens.use.direct") ?? false;
    } catch { problem = "ChatGPT credentials could not be read. Ask the deployment operator to check the protected credential directory."; }
  }
  return { backend, model: settings.model, dashboardModel: settings.dashboardModel, account, connected, sharing, problem };
}
