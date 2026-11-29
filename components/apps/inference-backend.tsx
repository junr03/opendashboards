"use client";
import { inferenceProviders } from "@/lib/inference/providers";
import type { InferenceModel } from "@/config/inference-models";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";

type Status = { backend: string; connected: boolean; sharing: boolean };
type Catalog = { models: InferenceModel[]; providers: Status[]; defaultModelId: string };

export function InferenceBackend({ appId, onModelChange }: { appId: string; onModelChange: (id: string) => void }) {
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [selected, setSelected] = useState("default");
  const [failed, setFailed] = useState(false);
  const callback = useRef(onModelChange);
  useEffect(() => { callback.current = onModelChange; }, [onModelChange]);
  useEffect(() => {
    const controller = new AbortController();
    fetch("/api/inference", { signal: controller.signal, cache: "no-store" }).then(async response => {
      if (!response.ok) throw new Error();
      const value: Catalog = await response.json();
      let saved: string | null = null;
      try { saved = localStorage.getItem(`inference-model:${appId}`); } catch {}
      const id = value.models.find(model => model.id === saved)?.id ?? value.defaultModelId;
      callback.current(id);
      setSelected(id);
      setCatalog(value);
    }).catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [appId]);
  if (!catalog) return <div className="border-t px-3 py-2 text-xs text-muted-foreground" role="status">{failed ? "Model list unavailable. New turns use the deployment default." : "Loading models…"}</div>;
  const model = catalog.models.find(model => model.id === selected)!;
  const status = catalog.providers.find(status => status.backend === model.backend)!;
  const provider = inferenceProviders[model.backend];
  const label = provider.instructions
    ? status.connected && status.sharing ? `Using ${provider.label} plan` : `${provider.label} sign-in required`
    : "Local/configured model";
  return <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t px-3 py-2 text-xs text-muted-foreground">
    <label className="flex min-w-0 items-center gap-2">Model
      <select aria-label="Inference model" className="min-w-0 max-w-full rounded border bg-background p-1 text-foreground" value={selected} onChange={event => {
        const id = event.target.value;
        setSelected(id);
        callback.current(id);
        try { localStorage.setItem(`inference-model:${appId}`, id); } catch {}
      }}>
        {catalog.models.map(model => <option key={model.id} value={model.id}>{model.label}{model.id === "default" ? " (default)" : ""} · {inferenceProviders[model.backend].label}</option>)}
      </select>
    </label>
    <span className="w-full">Applies to the next turn and its dashboards.</span>
    <Link href="/inference" className="underline">{label}</Link>
    {provider.usageUrl && <a href={provider.usageUrl} target="_blank" rel="noreferrer" className="underline">Manage usage</a>}
  </div>;
}
