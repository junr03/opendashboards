"use client";

import { LiveArtifactRenderer } from "@openuidev/react-ui/cloud";
import { parseMessage } from "@openuidev/lang-core";
import { library } from "@openuidev/dashboard-library";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";

import { describeSource, describeScriptSources } from "@/lib/dashboards/describe-source";
import { sourceKey, type QuerySources } from "@/lib/dashboards/provenance";
import { SIGN_IN_LOST_HEADER } from "@/lib/dashboards/sign-in-lost";
import { useDashboardResponse } from "./app-workspace";
import { DashboardTitle } from "./dashboard-title";

type Program = { id: string; version: number; program: string; title: string; description: string | null; canInspectSources: boolean };
const REFRESH_MS = 30_000;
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
  const programRef = useRef<Program | null>(null);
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
    let loading = false;
    const refresh = async () => {
      if (loading || !active) return;
      loading = true;
      try {
        const result = await fetch(`/api/artifacts/${encodeURIComponent(artifactId)}`, { signal: controller.signal, cache: "no-store" });
        const body = await result.json().catch(() => null);
        if (!active) return;
        if (!result.ok) {
          // Revocation and deletion must also remove the already rendered content.
          if ([401, 403, 404].includes(result.status)) {
            programRef.current = null;
            setProgram(null);
            refreshOnce();
          }
          throw new Error(typeof body?.error === "string" ? body.error : "Could not load dashboard");
        }
        const next = body as Program;
        const previous = programRef.current;
        const changed = !previous || previous.id !== next.id || previous.version !== next.version ||
          previous.title !== next.title || previous.description !== next.description || previous.canInspectSources !== next.canInspectSources;
        if (changed) {
          programRef.current = next;
          setProgram(next);
          if (previous?.id === next.id) router.refresh();
        }
        refreshed.current = false;
        setError(null);
      } catch (error) {
        if (active) setError(error instanceof Error ? error.message : "Could not load dashboard");
      } finally { loading = false; }
    };
    const whenVisible = () => { if (document.visibilityState !== "hidden") void refresh(); };
    void refresh();
    const timer = setInterval(whenVisible, REFRESH_MS);
    window.addEventListener("focus", whenVisible);
    document.addEventListener("visibilitychange", whenVisible);
    return () => {
      active = false;
      controller.abort();
      clearInterval(timer);
      window.removeEventListener("focus", whenVisible);
      document.removeEventListener("visibilitychange", whenVisible);
    };
  }, [artifactId, response, retry, refreshOnce, router]);

  const canInspectSources = sources && program?.canInspectSources === true;
  const evidence = useRef(new Map<string, QuerySources>());
  const traceScope = canInspectSources && program ? `${program.id}:${program.version}` : "";
  useEffect(() => { if (!canInspectSources) evidence.current.clear(); }, [canInspectSources]);
  const describeQuery = useCallback((name: string, args: unknown) => {
    const trace = evidence.current.get(`${traceScope}:${sourceKey(name, args)}`);
    return trace?.script ? describeScriptSources(trace) : describeSource(name, args);
  }, [traceScope]);

  const interpreter = useCallback(async (request: { name: string; arguments?: unknown }) => {
    if (!program || program.id !== artifactId) throw new Error("Dashboard is loading");
    const result = await fetch("/api/interpreter", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...request, id: program.id, version: String(program.version), includeSources: canInspectSources }),
    });
    if (result.headers.get(SIGN_IN_LOST_HEADER)) refreshOnce();
    const body = await result.json().catch(() => null) as { result?: unknown; error?: { message?: string; code?: string } | string; sources?: QuerySources } | null;
    if (body?.sources) {
      const key = `${traceScope}:${sourceKey(request.name, request.arguments)}`;
      evidence.current.delete(key);
      evidence.current.set(key, body.sources);
      if (evidence.current.size > 32) evidence.current.delete(evidence.current.keys().next().value!);
    }
    if (!result.ok || body?.error) {
      const message = typeof body?.error === "string" ? body.error : body?.error?.message ?? `Query failed (${result.status})`;
      const code = typeof body?.error === "object" ? body.error.code : undefined;
      throw Object.assign(new Error(message), { code });
    }
    return body?.result;
  }, [program, artifactId, refreshOnce, canInspectSources, traceScope]);

  const failure = error && <div role="alert" className="m-6 rounded-lg border border-red-200 p-4 text-sm text-red-700">
    <p>{error}</p><button className="mt-2 underline" onClick={() => setRetry(n => n + 1)}>Retry</button>
  </div>;
  if (error && !program) return failure;
  return <div className="flex min-h-0 flex-1 flex-col overflow-y-auto bg-white">
    {failure}
    <LiveArtifactRenderer
      key={program && program.id === artifactId ? `${program.id}:${program.version}` : "pending"}
      id={program && program.id === artifactId ? program.id : undefined}
      content={program && program.id === artifactId ? program.program : undefined}
      preview={false} className="flex-1" library={library} interpreter={interpreter}
      enableProvenance={canInspectSources} publishObservability={false}
      onError={(errors) => { if (errors.some((error) => error.source === "query")) refreshOnce(); }}
    >
      <LiveArtifactRenderer.Chrome>
        {children}
        <LiveArtifactRenderer.Content className="h-full">
          <LiveArtifactRenderer.Pending heading={heading} />
          <LiveArtifactRenderer.Loading />
          <LiveArtifactRenderer.Error />
          {canInspectSources && <LiveArtifactRenderer.Provenance describeSource={describeQuery} />}
        </LiveArtifactRenderer.Content>
      </LiveArtifactRenderer.Chrome>
    </LiveArtifactRenderer>
  </div>;
}
