"use client";

import { LiveArtifactRenderer } from "@openuidev/react-ui/cloud";
import { parseMessage } from "@openuidev/lang-core";
import { library } from "@openuidev/dashboard-library";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";

import { describeSource } from "@/lib/dashboards/describe-source";
import { SIGN_IN_LOST_HEADER } from "@/lib/dashboards/sign-in-lost";
import { useDashboardResponse } from "./app-workspace";
import { DashboardTitle } from "./dashboard-title";

type Program = { id: string; version: number; program: string };
type Dashboard = { id: string; artifactId: string; title: string; description: string | null };

/** The local artifact uses upstream's dashboard chrome and Sources controls. */
export function LiveDashboard({ appId, dashboard, readOnly = false }: {
  appId: string; dashboard: Dashboard; readOnly?: boolean;
}) {
  const response = useDashboardResponse(dashboard.artifactId);
  return <DashboardView id={dashboard.artifactId} response={response} sources={!readOnly}>
    <DashboardTitle appId={appId} dashboard={dashboard} readOnly={readOnly}
      actions={readOnly ? undefined : <LiveArtifactRenderer.ProvenanceToggle />} />
  </DashboardView>;
}

export function NewDashboard({ appId, dashboard, response }: {
  appId: string; dashboard?: Omit<Dashboard, "artifactId">; response?: string;
}) {
  return <DashboardView response={response} heading={!dashboard} sources>
    {dashboard && <DashboardTitle appId={appId} dashboard={dashboard} actions={<LiveArtifactRenderer.ProvenanceToggle />} />}
  </DashboardView>;
}

/** Load content locally; content mode disables the renderer's Cloud storage calls. */
function DashboardView({ id, response, heading = false, sources = false, children }: {
  id?: string; response?: string; heading?: boolean; sources?: boolean; children?: React.ReactNode;
}) {
  const responseId = response ? parseMessage(response).attributes.artifact_id : undefined;
  const artifactId = id ?? (typeof responseId === "string" ? responseId : undefined);
  const [program, setProgram] = useState<Program | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  const router = useRouter();
  const refreshed = useRef(false);
  const refreshOnce = useCallback(() => {
    if (!refreshed.current) { refreshed.current = true; router.refresh(); }
  }, [router]);

  useEffect(() => {
    if (!artifactId) return;
    const controller = new AbortController();
    let active = true;
    void fetch(`/api/artifacts/${encodeURIComponent(artifactId)}`, { signal: controller.signal, cache: "no-store" })
      .then(async (result) => {
        const body = await result.json();
        if (!result.ok) throw new Error(typeof body.error === "string" ? body.error : "Could not load dashboard");
        if (active) { setProgram(body as Program); setError(null); }
      }).catch((error: unknown) => { if (active) setError(error instanceof Error ? error.message : "Could not load dashboard"); });
    return () => { active = false; controller.abort(); };
  }, [artifactId, response, retry]);

  const interpreter = useCallback(async (request: { name: string; arguments?: unknown }) => {
    if (!program || program.id !== artifactId) throw new Error("Dashboard is loading");
    const result = await fetch("/api/interpreter", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...request, id: program.id, version: String(program.version) }),
    });
    if (result.headers.get(SIGN_IN_LOST_HEADER)) refreshOnce();
    const body = await result.json().catch(() => null) as { result?: unknown; error?: { message?: string; code?: string } | string } | null;
    if (!result.ok || body?.error) {
      const message = typeof body?.error === "string" ? body.error : body?.error?.message ?? `Query failed (${result.status})`;
      const code = typeof body?.error === "object" ? body.error.code : undefined;
      throw Object.assign(new Error(message), { code });
    }
    return body?.result;
  }, [program, artifactId, refreshOnce]);

  return <div className="flex min-h-0 flex-1 flex-col overflow-y-auto bg-white">
    <LiveArtifactRenderer
      key={program && program.id === artifactId ? `${program.id}:${program.version}` : "pending"}
      id={program && program.id === artifactId ? program.id : undefined}
      content={program && program.id === artifactId ? program.program : undefined}
      preview={false} className="flex-1" library={library} interpreter={interpreter}
      enableProvenance={sources} publishObservability={false}
      onError={(errors) => { if (errors.some((error) => error.source === "query")) refreshOnce(); }}
    >
      <LiveArtifactRenderer.Chrome>
        {children}
        <LiveArtifactRenderer.Content className="h-full">
          {error ? <div role="alert" className="m-6 rounded-lg border border-red-200 p-4 text-sm text-red-700">
            <p>{error}</p><button className="mt-2 underline" onClick={() => { setError(null); setRetry((n) => n + 1); }}>Retry</button>
          </div> : <LiveArtifactRenderer.Pending heading={heading} />}
          <LiveArtifactRenderer.Loading />
          <LiveArtifactRenderer.Error />
          {sources && <LiveArtifactRenderer.Provenance describeSource={describeSource} />}
        </LiveArtifactRenderer.Content>
      </LiveArtifactRenderer.Chrome>
    </LiveArtifactRenderer>
  </div>;
}
