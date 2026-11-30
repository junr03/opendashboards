import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToolError } from "@/lib/tools";

const { create, record, track } = vi.hoisted(() => ({ create: vi.fn(), record: vi.fn(), track: vi.fn() }));
vi.mock("@/lib/dashboards", () => ({
  artifactOf: (response: string) => {
    const id = /id=(\S+)/.exec(response)?.[1];
    return id ? { id } : null;
  },
  getDashboards: () => ({ create }),
  getDashboardService: () => ({ record }),
  deleteDashboard: vi.fn(),
  readDashboard: vi.fn(),
}));
vi.mock("@/lib/analytics", () => ({ track }));

const { agentTools } = await import("@/lib/agent");
const input = { title: "Orders", description: "Orders by day.", prompt: "Orders by day from pg." };
function runCreate() {
  const tool = agentTools().find((candidate) => candidate.name === "create_dashboard")!;
  const turn = { userId: "u", appId: "a", orgId: "o", signal: new AbortController().signal, dashboards: [] as string[] };
  return { turn, run: () => tool.execute(input, turn) };
}

beforeEach(() => {
  vi.clearAllMocks();
  create.mockResolvedValue("Created Orders. id=art_1");
  record.mockResolvedValue({ id: "row" });
});

describe("create_dashboard with local inference", () => {
  it("records completed content and tracks it in its workspace", async () => {
    const { run, turn } = runCreate();
    await expect(run()).resolves.toBe("Created Orders. id=art_1");
    expect(record).toHaveBeenCalledWith("u", "a", { artifactId: "art_1", title: "Orders", description: "Orders by day." });
    expect(track).toHaveBeenCalledWith("u", "dashboard_created", { app_id: "a", dashboard_id: "art_1" }, "o");
    expect(turn.dashboards).toEqual(["art_1"]);
  });

  it("keeps an unsuccessful build out of the app and the turn", async () => {
    create.mockRejectedValue(new ToolError("build_failed", "The query could not be validated."));
    const { run, turn } = runCreate();
    await expect(run()).resolves.toEqual({ error: { code: "build_failed", message: "The query could not be validated." } });
    expect(record).not.toHaveBeenCalled();
    expect(turn.dashboards).toEqual([]);
  });

  it("reports a missing artifact instead of claiming the build succeeded", async () => {
    create.mockResolvedValue("No dashboard was generated.");
    const { run, turn } = runCreate();
    await expect(run()).resolves.toMatchObject({ error: { code: "no_artifact" } });
    expect(record).not.toHaveBeenCalled();
    expect(turn.dashboards).toEqual([]);
  });

  it("reports an app deleted before the dashboard was recorded", async () => {
    record.mockResolvedValue(null);
    const { run, turn } = runCreate();
    await expect(run()).resolves.toMatchObject({ error: { code: "not_found" } });
    expect(track).not.toHaveBeenCalled();
    expect(turn.dashboards).toEqual([]);
  });
});
