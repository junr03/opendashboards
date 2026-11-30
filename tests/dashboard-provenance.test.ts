import { describe, expect, it } from "vitest";
import { executeDashboardQuery } from "@/lib/dashboards";
import { describeScriptSources } from "@/lib/dashboards/describe-source";
import { createSourceTrace, sourceKey } from "@/lib/dashboards/provenance";
import { ToolError, type Tool } from "@/lib/tools";

const signal = new AbortController().signal;
const context = { userId: "editor", appId: "app", orgId: "workspace" };
const script = 'const data = tools.postgres_query({connection: "private-connection", sql: "SELECT sum(revenue) FROM sales WHERE period = $1", params: [args.period]}); return {total: data.rows[0].revenue * 2};';
const tool: Tool = { name: "postgres_query", description: "Query sales", parameters: {}, callers: ["dashboard"],
  run: async () => ({ rows: [{ revenue: 150 }] }) };
const artifact = { program: "", scripts: { script_sales: script } };

describe("local script execution evidence", () => {
  it("captures the SQL and original result beneath a transformed script result", async () => {
    const trace = createSourceTrace();
    const result = await executeDashboardQuery(artifact, { name: "script_sales", arguments: { period: "30d" } }, [tool], context, { signal, trace });
    expect(result).toEqual({ total: 300 });
    expect(trace.sources).toEqual({ script, calls: [{ name: "postgres_query",
      arguments: { sql: "SELECT sum(revenue) FROM sales WHERE period = $1", params: ["30d"] }, result: { rows: [{ revenue: 150 }] } }] });
    const shown = describeScriptSources(trace.sources);
    expect(shown.kind).toBe("Postgres");
    expect(shown.code).toContain("SELECT sum(revenue) FROM sales WHERE period = $1");
    expect(shown.code).toContain('"revenue": 150');
    expect(shown.code).toContain('"30d"');
    expect(shown.code).toContain(`Transformation\n${script}`);
    expect(JSON.stringify(trace.sources.calls)).not.toContain("private-connection");
  });

  it("records failed calls even when a script catches the error and returns a fallback", async () => {
    const trace = createSourceTrace();
    const failing = { ...tool, run: async () => { throw new ToolError("bad_query", "The table does not exist"); } };
    const result = await executeDashboardQuery({ program: "", scripts: { script_sales: `try { ${script} } catch { return {total: 0}; }` } },
      { name: "script_sales" }, [failing], context, { signal, trace });
    expect(result).toEqual({ total: 0 });
    expect(trace.sources.calls[0]).toMatchObject({ name: "postgres_query", error: "The table does not exist" });
    expect(describeScriptSources(trace.sources).code).toContain("Error\nThe table does not exist");
  });

  it("traces only the branch and parameter values actually executed", async () => {
    const trace = createSourceTrace();
    await executeDashboardQuery({ program: "", scripts: { script_sales: 'if (args.skip) return {total: 0}; return tools.postgres_query({sql: "SELECT 1"});' } },
      { name: "script_sales", arguments: { skip: true } }, [tool], context, { signal, trace });
    expect(trace.sources.calls).toEqual([]);
  });

  it("bounds evidence while keeping the full query result for the script", async () => {
    const large = "x".repeat(40_000);
    const trace = createSourceTrace();
    const result = await executeDashboardQuery({ program: "", scripts: { script_sales: 'return tools.postgres_query({sql: "SELECT payload"});' } },
      { name: "script_sales" }, [{ ...tool, run: async () => ({ payload: large }) }], context, { signal, trace });
    expect(result).toEqual({ payload: large });
    expect(trace.sources.calls[0].result).toBe("[Omitted: value exceeds 32 KiB]");
    for (let n = 0; n < 20; n++) trace.record({ name: "postgres_query", arguments: { sql: "SELECT 1" }, result: n });
    expect(trace.sources.calls).toHaveLength(16);
    expect(trace.sources.truncated).toBe(true);
  });

  it("matches identical query arguments regardless of object property order", () => {
    expect(sourceKey("script_sales", { period: "30d", filter: { b: 2, a: 1 } }))
      .toBe(sourceKey("script_sales", { filter: { a: 1, b: 2 }, period: "30d" }));
    expect(sourceKey("script_sales", { period: "7d" })).not.toBe(sourceKey("script_sales", { period: "30d" }));
  });
});
