import { configuredModels } from "@/lib/inference/selection";
import { Suspense } from "react";
import { requireUser } from "@/lib/auth/user";
import { inferenceStatus } from "@/lib/inference/status";
import { inferenceProviders } from "@/lib/inference/providers";

export default function InferencePage() {
  return <Suspense fallback={<p className="p-8">Loading inference settings…</p>}><InferenceContent /></Suspense>;
}

async function InferenceContent() {
  await requireUser();
  const models = configuredModels();
  const statuses = await Promise.all([...new Set(models.map(model => model.backend))].map(backend => inferenceStatus(backend)));
  const status = statuses[0];
  const provider = inferenceProviders[status.backend];
  const claude = status.backend === "claude-code";
  return <div className="mx-auto max-w-2xl space-y-6 p-8">
    <h1 className="text-2xl font-semibold">Inference</h1>
    <section className="space-y-2 rounded-lg border p-5">
      <h2 className="font-medium">Default backend: {provider.label}</h2>
      <p>Chat model: {status.model}</p><p>Dashboard model: {status.dashboardModel}</p>
      <p className="text-sm text-muted-foreground">Choose an available model in the Build panel. Your choice applies to the next turn and its dashboard generation; a running turn keeps its original model. The operator configures the available choices.</p>
    </section>
    <section className="space-y-3 rounded-lg border p-5">
      <h2 className="font-medium">Available models</h2>
      {models.map(model => <p key={model.id}>{model.label} · {inferenceProviders[model.backend].label} · {model.model}{model.dashboardModel !== model.model ? ` (dashboards: ${model.dashboardModel})` : ""}</p>)}
      {statuses.filter(status => status.backend !== models[0].backend).map(status => {
        const provider = inferenceProviders[status.backend];
        return <div key={status.backend}>
          <p>{provider.label}: {provider.instructions ? status.connected && status.sharing ? "Connected" : "Sign-in required" : "Operator-configured endpoint"}</p>
          {status.problem && <p role="alert">{status.problem}</p>}
          {provider.instructions && <a className="underline" href={`https://github.com/junr03/opendashboards/blob/main/docs/${provider.instructions}`} target="_blank" rel="noreferrer">Connection instructions</a>}
        </div>;
      })}
    </section>
    {provider.instructions && <section className="space-y-3 rounded-lg border p-5">
      <h2 className="font-medium">Use your {claude ? "Claude" : "ChatGPT"} plan</h2>
      <p>{claude ? "Claude Code runs on this deployment through the official Agent SDK. Sign in using Claude Code’s own login command with your Claude subscription. Requests consume that account’s plan allowance." : "Eligible ChatGPT Plus and Pro accounts can authorize OpenDashboards to use their plan. This consumes your ChatGPT plan allowance or available credits."}</p>
      <p>{status.connected ? `Account: ${status.account ?? "Connected account"}. ${status.sharing ? "Plan access enabled." : "Plan permission is required."}` : `No ${claude ? "Claude" : "ChatGPT"} account is connected.`}</p>
      {status.problem && <p role="alert">{status.problem}</p>}
      <p>{claude ? "The deployment operator runs the Claude Code sign-in helper in the app container. Follow its browser instructions; Claude Code stores and refreshes credentials in its protected persistent directory." : "Run the ChatGPT sign-in helper on your own computer, then securely import its credentials on the server. The helper opens Continue with ChatGPT in your browser."}</p>
      <a href={`https://github.com/junr03/opendashboards/blob/main/docs/${provider.instructions}`} target="_blank" rel="noreferrer" className="block underline">{provider.label} connection instructions</a>
      <a href={provider.usageUrl} target="_blank" rel="noreferrer" className="inline-block rounded-md border px-4 py-2 font-medium">Manage usage</a>
      <p className="text-sm text-muted-foreground">Prompts and tool results sent for hosted inference leave this server. Dashboard storage and data-source credentials remain on this deployment. Configured Ollama models are available in the Build model picker.</p>
    </section>}
  </div>;
}
