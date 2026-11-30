import { beforeEach, describe, expect, it, vi } from "vitest";
import { asApp } from "@/lib/orgs/access";
import { DashboardError } from "@/lib/dashboards/errors";
import type { createSourceTrace } from "@/lib/dashboards/provenance";

const { find, execute, user } = vi.hoisted(() => ({ find: vi.fn(), execute: vi.fn(), user: { id: "caller", email: "caller@example.com" } }));
vi.mock("@/lib/orgs", () => ({ requireKnownUser: async () => user }));
vi.mock("@/lib/dashboards", () => ({ getDashboardService: () => ({ findByArtifact: find }), getDashboards: () => ({ interpreter: { execute } }) }));
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
const { POST } = await import("@/app/api/interpreter/route");
const grant = (access: "edit" | "view") => ({ appId: "app", orgId: "org", facts: asApp(access, access === "edit" ? "editor" : "viewer"), role: access === "edit" ? "editor" : "viewer", access, canChange: access === "edit" });
const dashboard = (access: "edit" | "view") => ({ id: "row", appId: "app", grant: grant(access) });
const request = (includeSources = true) => new Request("http://localhost/api/interpreter", { method: "POST", headers: { "Content-Type": "application/json", Origin: "http://localhost", host: "localhost" }, body: JSON.stringify({ id: "artifact", name: "script_sales", includeSources }) });

beforeEach(() => {
  vi.resetAllMocks();
  find.mockResolvedValue(dashboard("edit"));
  execute.mockImplementation(async (_input, _context, options: { trace?: ReturnType<typeof createSourceTrace> }) => {
    options.trace?.script('return tools.postgres_query({sql: "SELECT 42"});');
    options.trace?.record({ name: "postgres_query", arguments: { sql: "SELECT 42" }, result: { value: 42 } });
    return { total: 42 };
  });
});

describe("interpreter Sources authorization", () => {
  it("returns execution evidence only when an editor requests it", async () => {
    const response = await POST(request(), undefined);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ result: { total: 42 }, sources: { calls: [{ name: "postgres_query", arguments: { sql: "SELECT 42" } }] } });
  });
  it("rejects a viewer's explicit Sources request before any query executes", async () => {
    find.mockResolvedValue(dashboard("view"));
    expect((await POST(request(), undefined)).status).toBe(403);
    expect(execute).not.toHaveBeenCalled();
  });
  it("allows viewers to execute a dashboard without returning query evidence", async () => {
    find.mockResolvedValue(dashboard("view"));
    const response = await POST(request(false), undefined);
    expect(await response.json()).toEqual({ result: { total: 42 } });
    expect(execute.mock.calls[0][2].trace).toBeUndefined();
  });
  it("drops evidence when edit access is revoked while the query is running", async () => {
    find.mockResolvedValueOnce(dashboard("edit")).mockResolvedValue(dashboard("view"));
    const response = await POST(request(), undefined);
    expect(await response.json()).toEqual({ result: { total: 42 } });
  });
  it("keeps execution evidence on script errors for authorized editors", async () => {
    execute.mockImplementationOnce(async (_input, _context, options: { trace: ReturnType<typeof createSourceTrace> }) => {
      options.trace.record({ name: "postgres_query", arguments: { sql: "SELECT missing" }, error: "Missing column" });
      throw new DashboardError("Missing column", "script_failed", 422);
    });
    const response = await POST(request(), undefined);
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ sources: { calls: [{ error: "Missing column" }] } });
  });
});
