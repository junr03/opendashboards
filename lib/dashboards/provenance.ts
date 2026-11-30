/** Execution evidence for an editor's current dashboard query; never persisted. */
export type SourceCall = {
  name: string;
  arguments: Record<string, unknown>;
  result?: unknown;
  error?: string;
};
export type QuerySources = { script?: string; calls: SourceCall[]; truncated?: boolean };

const MAX_TRACE_BYTES = 256 * 1024;
const MAX_VALUE_BYTES = 32 * 1024;

/** Bound each value and the whole trace without changing the query's result. */
export function createSourceTrace() {
  const sources: QuerySources = { calls: [] };
  let bytes = 0;
  const bounded = (value: unknown): unknown => {
    let json: string;
    try { json = JSON.stringify(value ?? null); }
    catch { return "[Omitted: value cannot be represented as JSON]"; }
    return new TextEncoder().encode(json).length <= MAX_VALUE_BYTES
      ? JSON.parse(json) : "[Omitted: value exceeds 32 KiB]";
  };
  return {
    sources,
    script(source: string) { sources.script = source; },
    record(call: SourceCall) {
      if (sources.calls.length >= 16) { sources.truncated = true; return; }
      // Omit connection ids from argument summaries, as for direct-query Sources.
      const { connection: _connection, ...args } = call.arguments;
      const entry: SourceCall = { name: call.name, arguments: Object.fromEntries(Object.entries(args).map(([key, value]) => [key, bounded(value)])),
        ...(call.error === undefined ? { result: bounded(call.result) } : { error: call.error.slice(0, 4000) }) };
      const size = new TextEncoder().encode(JSON.stringify(entry)).length;
      if (bytes + size > MAX_TRACE_BYTES) { sources.truncated = true; return; }
      bytes += size;
      sources.calls.push(entry);
    },
  };
}

/** Query arguments can be serialized in a different property order by the renderer. */
export function sourceKey(name: string, args: unknown): string {
  const canonical = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(canonical);
    if (value !== null && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, canonical(item)]));
    }
    return value;
  };
  return JSON.stringify([name, canonical(args ?? {})]);
}
