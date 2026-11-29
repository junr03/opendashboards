"use client";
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
  return <div className="flex flex-wrap gap-x-3 gap-y-1 border-t px-3 py-2 text-xs text-muted-foreground">
    <Link href="/inference" className="underline">{status.backend === "chatgpt" ? status.connected && status.sharing ? "Using ChatGPT plan" : "ChatGPT sign-in required" : `Local/configured model · ${status.model}`}</Link>
    {status.backend === "chatgpt" && <a href="https://chatgpt.com/settings/usage" target="_blank" rel="noreferrer" className="underline">Manage usage</a>}
  </div>;
}
