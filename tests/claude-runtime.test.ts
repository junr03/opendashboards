import { mkdtemp, writeFile, chmod, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { claudeStatus } from "@/lib/inference/claude/runtime.mjs";

describe("native Claude status", () => {
  it.each([
    [true, "claude.ai", true], [false, "none", false], [true, "api_key", false],
  ])("whitelists display fields for login=%s method=%s", async (loggedIn, authMethod, connected) => {
    const directory = await mkdtemp(join(tmpdir(), "claude-status-"));
    try {
      const executable = join(directory, "fixture");
      const data = JSON.stringify({ loggedIn, authMethod, email: "operator@example.test", configDirectory: "/private/path", token: "private-token" });
      await writeFile(executable, `#!/bin/sh\nprintf '%s' '${data}'\nexit ${loggedIn ? 0 : 1}\n`, { mode: 0o700 });
      const value = await claudeStatus(directory, executable);
      expect(value).toMatchObject({ connected, account: "operator@example.test" });
      expect(Object.keys(value).sort()).toEqual(["account", "connected", "problem"]);
      expect(JSON.stringify(value)).not.toMatch(/private-/);
      if (authMethod === "api_key") expect(value.problem).toContain("does not use API billing");
      await chmod(directory, 0o755);
      await expect(claudeStatus(directory, executable)).rejects.toThrow("0700");
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
});
