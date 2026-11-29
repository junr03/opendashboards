"use client";
import { inferenceProviders } from "@/lib/inference/providers";
import Link from "next/link";
import { useEffect, useState } from "react";

export function InferenceBackend() {
  const [status, setStatus] = useState<{ backend: string; model: string; connected: boolean; sharing: boolean } | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    fetch("/api/inference", { signal: controller.signal }).then(response => response.ok ? response.json() : null).then(setStatus).catch(() => {});
    return () => controller.abort();
  }, []);
  if (!status) return null;
  const provider = inferenceProviders[status.backend];
  const label = provider.instructions
    ? status.connected && status.sharing ? `Using ${provider.label} plan` : `${provider.label} sign-in required`
    : `Local/configured model · ${status.model}`;
  return <div className="flex flex-wrap gap-x-3 gap-y-1 border-t px-3 py-2 text-xs text-muted-foreground">
    <Link href="/inference" className="underline">{label}</Link>
    {provider.usageUrl && <a href={provider.usageUrl} target="_blank" rel="noreferrer" className="underline">Manage usage</a>}
  </div>;
}
