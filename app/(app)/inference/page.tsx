import { Suspense } from "react";
import { requireUser } from "@/lib/auth/user";
import { inferenceStatus } from "@/lib/inference/chatgpt/status";

export default function InferencePage() {
  return <Suspense fallback={<p className="p-8">Loading inference settings…</p>}><InferenceContent /></Suspense>;
}

async function InferenceContent() {
  await requireUser();
  const status = await inferenceStatus();
  return <div className="mx-auto max-w-2xl space-y-6 p-8">
    <h1 className="text-2xl font-semibold">Inference</h1>
    <section className="space-y-2 rounded-lg border p-5">
      <h2 className="font-medium">Active backend: {status.backend === "chatgpt" ? "ChatGPT" : "OpenAI-compatible endpoint (including Ollama)"}</h2>
      <p>Chat model: {status.model}</p><p>Dashboard model: {status.dashboardModel}</p>
      <p className="text-sm text-muted-foreground">The deployment operator selects the backend and models. Requests stay on that backend until the operator changes it.</p>
    </section>
    <section className="space-y-3 rounded-lg border p-5">
      <h2 className="font-medium">Use your ChatGPT plan</h2>
      <p>Eligible ChatGPT Plus and Pro accounts can authorize OpenDashboards to use their plan. This consumes your ChatGPT plan allowance or available credits.</p>
      <p>{status.connected ? `Account: ${status.account}. ${status.sharing ? "ChatGPT plan permission granted." : "ChatGPT plan permission is required."}` : "No ChatGPT account is connected."}</p>
      {status.problem && <p role="alert">{status.problem}</p>}
      <p>For this personal self-hosted deployment, run the sign-in helper on your own computer, then securely import its credentials on the server. The helper opens Continue with ChatGPT in your browser. You can reconnect, sign out, or use a separate account registration through the helper.</p>
      <a href="https://github.com/junr03/opendashboards/blob/main/docs/chatgpt-inference.md" target="_blank" rel="noreferrer" className="block underline">ChatGPT connection instructions</a>
      <a href="https://chatgpt.com/settings/usage" target="_blank" rel="noreferrer" className="inline-block rounded-md border px-4 py-2 font-medium">Manage usage</a>
      <p className="text-sm text-muted-foreground">Prompts and tool results sent for ChatGPT inference leave this server. Dashboard storage and data-source credentials remain on this deployment. Ollama remains available as a deployment choice.</p>
    </section>
  </div>;
}
