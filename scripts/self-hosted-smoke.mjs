// End-to-end verification against a local OpenAI-compatible stand-in, never a paid model.
// Requires migrated Postgres, Playwright Chromium, and a production build by default.
import { createServer } from "node:http";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdir, writeFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, expect } from "@playwright/test";
import { parseMessage } from "@openuidev/lang-core";
import pg from "pg";

const databaseUrl = process.env.TEST_DATABASE_URL ?? "postgres://opendashboards:opendashboards@127.0.0.1:54329/opendashboards_test";
if (!new URL(databaseUrl).pathname.endsWith("_test")) throw new Error("Browser smoke checks require a database whose name ends in _test");
const db = new pg.Client({ connectionString: databaseUrl });
await db.connect();
const appId = randomUUID();
const orgId = randomUUID();
const userId = `smoke_${randomUUID()}`;
const port = Number(process.env.SMOKE_PORT ?? 3210);
const origin = `http://127.0.0.1:${port}`;
const password = randomUUID();
let appServer;
let serverLog = "";
let browser;
let observerContext;
let observer;
let containerName;
const network = [];
let requests = 0;
const modelCalls = [];
let latestArtifact;
let chatGPTFixture;
const revised = (program) => program.replace('"Owned revenue"', '"Owned revenue revised"');
const program = `root = Dashboard([filters, section])
$period = "30d"
data = Query("script_sales", {period: $period}, {total: 0})
filters = FilterBar([ChipFilter($period, [{value: "7d", label: "7 days"}, {value: "30d", label: "30 days"}], "Period")])
section = Section("Owned revenue", [Kpis([Kpi("Fixture total", data.total, "number")])])`;
const model = createServer(async (request, response) => {
  let body = "";
  for await (const chunk of request) body += chunk;
  const input = JSON.parse(body);
  requests++;
  modelCalls.push({ path: request.url, model: input.model });
  if (request.url === "/v1/responses") {
    const chat = input.input.some(item => item.type === "additional_tools");
    const last = input.input.at(-1);
    let output;
    if (!chat) {
      const isEdit = input.input.some(item => typeof item.content === "string" && item.content.includes("Requested edit:"));
      output = [{ type: "message", role: "assistant", content: [{ type: "output_text", text: JSON.stringify({ program: isEdit ? revised(program) : program, scripts: { script_sales: 'return {total: args.period === "7d" ? 70 : 300};' } }) }] }];
    } else if (last.type === "function_call_output") {
      latestArtifact = parseMessage(last.output).attributes.artifact_id ?? latestArtifact;
      output = [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Saved the dashboard on your own stack." }] }];
    } else {
      const editing = String(last.content).includes("Revise");
      output = [{ type: "function_call", id: randomUUID(), call_id: randomUUID(), name: editing ? "edit_dashboard" : "create_dashboard", arguments: JSON.stringify(editing ? { dashboard: latestArtifact, prompt: "Revise the section title" } : { title: "Fixture dashboard", description: "Self-hosted browser verification", prompt: "Show the fixture revenue by period" }) }];
    }
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    const send = event => response.write(`data: ${JSON.stringify(event)}\n\n`);
    for (const [index, item] of output.entries()) {
      if (item.type === "function_call") {
        send({ type: "response.output_item.added", output_index: index, item: { ...item, arguments: "" } });
        send({ type: "response.function_call_arguments.delta", output_index: index, delta: item.arguments });
      } else send({ type: "response.output_text.delta", delta: item.content[0].text });
    }
    send({ type: "response.completed", response: { status: "completed", output, usage: { input_tokens: chat ? 200 : 1000, output_tokens: chat ? 20 : 100 } } });
    response.end(); return;
  }
  if (request.url !== "/v1/chat/completions") { response.writeHead(501).end(); return; }
  if (!input.stream) {
    const isEdit = input.messages.some((message) => message.content?.includes("Requested edit:"));
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ id: randomUUID(), object: "chat.completion", created: 0, model: "fixture-model",
      usage: { prompt_tokens: 1000, completion_tokens: 100 },
      choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: JSON.stringify({
        program: isEdit ? revised(program) : program,
        scripts: { script_sales: 'return {total: args.period === "7d" ? 70 : 300};' },
      }) } }],
    }));
    return;
  }
  response.writeHead(200, { "Content-Type": "text/event-stream" });
  const last = input.messages.at(-1);
  const chunk = (delta, finish_reason = null) => response.write(`data: ${JSON.stringify({
    id: "fixture-stream", object: "chat.completion.chunk", created: 0, model: "fixture-model", choices: [{ index: 0, delta, finish_reason }],
  })}\n\n`);
  if (last.role === "tool") {
    latestArtifact = parseMessage(last.content).attributes.artifact_id ?? latestArtifact;
    chunk({ role: "assistant", content: "Saved the dashboard on your own stack." });
    chunk({}, "stop");
  } else {
    const editing = String(last.content).includes("Revise");
    chunk({ role: "assistant", tool_calls: [{ index: 0, id: randomUUID(), type: "function", function: {
      name: editing ? "edit_dashboard" : "create_dashboard",
      arguments: JSON.stringify(editing ? { dashboard: latestArtifact, prompt: "Revise the section title" } : {
        title: "Fixture dashboard", description: "Self-hosted browser verification", prompt: "Show the fixture revenue by period",
      }),
    } }] });
    chunk({}, "tool_calls");
  }
  if (input.stream_options?.include_usage) response.write(`data: ${JSON.stringify({ id: "fixture-stream", choices: [], usage: { prompt_tokens: 200, completion_tokens: 20 } })}\n\n`);
  response.end("data: [DONE]\n\n");
});

try {
  model.listen(0, "127.0.0.1"); await once(model, "listening");
  await db.query("INSERT INTO users (id,email) VALUES ($1,$2)", [userId, "smoke@localhost"]);
  await db.query("INSERT INTO orgs (id,name,created_by) VALUES ($1,$2,$3)", [orgId, "Verification workspace", userId]);
  await db.query("INSERT INTO org_members (org_id,user_id,role,added_by) VALUES ($1,$2,'admin',$2)", [orgId, userId]);
  await db.query("INSERT INTO apps (id,user_id,org_id,name,pending_prompt) VALUES ($1,$2,$3,$4,$5)", [appId, userId, orgId, "Self-hosted verification", "Build a fixture dashboard"]);
  const modelPort = model.address().port;
  const development = process.env.SMOKE_DEV === "1";
  const runtimeEnv = { ...process.env, NODE_ENV: development ? "development" : "production", PORT: String(port), APP_ORIGIN: origin,
    DATABASE_URL: databaseUrl, DATABASE_URL_UNPOOLED: databaseUrl, LLM_BASE_URL: `http://127.0.0.1:${modelPort}/v1`, LLM_MODEL: "fixture-model", LLM_DASHBOARD_MODEL: "fixture-model", LLM_PERFORMANCE_METRICS: "true",
    LLM_MODELS: JSON.stringify([{ id: "alternate", label: "Alternate fixture", backend: "openai-compatible", model: "alternate-model" }]),
    AUTH_PASSWORD: password, AUTH_SECRET: randomUUID(), AUTH_USER_ID: userId, AUTH_USER_EMAIL: "smoke@localhost", ENCRYPTION_KEY: "ab".repeat(32),
    SUPABASE_URL: "", ENABLE_DEMO_DATA: "", POSTHOG_KEY: "", NEXT_PUBLIC_POSTHOG_KEY: "", NEXT_TELEMETRY_DISABLED: "1",
  };
  if (process.env.SMOKE_BACKEND === "chatgpt") {
    if (process.env.SMOKE_IMAGE) throw new Error("ChatGPT browser fixture currently uses a local production build");
    chatGPTFixture = await mkdtemp(join(tmpdir(), "opendashboards-chatgpt-browser-"));
    await writeFile(join(chatGPTFixture, "credentials.json"), JSON.stringify({ issuer: "https://auth.openai.com", subject: "fixture", client_id: "oaiapp_fixture", access_token: "fixture-access", refresh_token: "fixture-refresh", scopes: ["chatgpt.tokens.use.direct"], expires_at: Date.now() + 3_600_000 }), { mode: 0o600 });
    const preload = join(chatGPTFixture, "fixture-fetch.mjs");
    await writeFile(preload, `const original = globalThis.fetch; globalThis.fetch = (input, init) => { const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url; if (url === "https://api.openai.com/v1/responses") return original("http://127.0.0.1:${modelPort}/v1/responses", init); return original(input, init); };`);
    Object.assign(runtimeEnv, { LLM_BACKEND: "chatgpt", CHATGPT_AUTH_DIR: chatGPTFixture, NODE_OPTIONS: `--import=${preload}` });
  }
  let command = process.execPath;
  let commandArgs = ["node_modules/next/dist/bin/next", development ? "dev" : "start", "-H", "127.0.0.1", "-p", String(port)];
  if (process.env.SMOKE_IMAGE) {
    if (process.platform !== "linux") throw new Error("Image smoke checks currently require Linux host networking");
    containerName = `opendashboards-smoke-${randomUUID()}`;
    command = "docker";
    commandArgs = ["run", "--rm", "--name", containerName, "--network", "host",
      ...Object.keys(runtimeEnv).filter((name) => /^(NODE_ENV|PORT|APP_ORIGIN|DATABASE_URL|DATABASE_URL_UNPOOLED|LLM_.*|AUTH_.*|ENCRYPTION_KEY|SUPABASE_URL|ENABLE_DEMO_DATA|POSTHOG_KEY|NEXT_PUBLIC_POSTHOG_KEY|NEXT_TELEMETRY_DISABLED)$/.test(name)).flatMap((name) => ["--env", name]),
      process.env.SMOKE_IMAGE, "sh", "-c", `node scripts/db-migrate.mjs && exec node node_modules/next/dist/bin/next start -H 127.0.0.1 -p ${port}`];
  }
  appServer = spawn(command, commandArgs, { env: runtimeEnv, stdio: ["ignore", "pipe", "pipe"] });
  appServer.stdout.on("data", (chunk) => { serverLog += chunk; });
  appServer.stderr.on("data", (chunk) => { serverLog += chunk; });
  let ready = false;
  for (let attempt = 0; attempt < 120; attempt++) {
    if (appServer.exitCode !== null) throw new Error(`App server exited before startup:\n${serverLog}`);
    try { await fetch(`${origin}/login`); ready = true; break; } catch {}
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  if (!ready) throw new Error(`App server did not start:\n${serverLog}`);
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  if (process.env.SMOKE_BACKEND !== "chatgpt") {
    await page.addInitScript(({ appId }) => localStorage.setItem(`inference-model:${appId}`, "alternate"), { appId });
    await page.route("**/api/inference", async route => {
      await new Promise(resolve => setTimeout(resolve, 3000));
      await route.continue();
    });
  }
  const external = [];
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  page.on("response", (response) => network.push({ path: new URL(response.url()).pathname, origin: new URL(response.url()).origin, status: response.status(), sessionSent: Boolean(response.request().headers().cookie?.includes("opendashboards_session=")) }));
  page.on("request", (request) => { if (new URL(request.url()).origin !== origin) external.push(new URL(request.url()).origin); });
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) { return route.abort(); }
    return route.continue();
  });
  expect((await page.request.get(`${origin}/api/artifacts/nonexistent`)).status()).toBe(401);
  await page.goto(`${origin}/w/${orgId}/apps/${appId}`);
  await expect(page.getByRole("heading", { name: "Sign in to OpenDashboards" })).toBeVisible();
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.waitForURL(`${origin}/w/${orgId}/apps`);
  await page.goto(`${origin}/w/${orgId}/apps/${appId}`);
  await expect(page.getByRole("heading", { name: "Owned revenue", exact: true })).toBeVisible({ timeout: 90_000 });
  await expect(page.getByText("300", { exact: true }).filter({ visible: true })).toBeVisible();
  const dismissShareHint = page.getByRole("button", { name: "Dismiss", exact: true });
  if (await dismissShareHint.isVisible()) await dismissShareHint.click();
  await expect(page.getByRole("button", { name: "Sources", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "All sources", exact: true }).click();
  await page.getByRole("dialog").locator('button[data-source="data"]').click();
  await expect(page.getByRole("dialog").locator("pre")).toContainText("Transformation");
  await expect(page.getByRole("dialog").locator("pre")).toContainText('return {total: args.period');
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  if (process.env.SMOKE_BACKEND === "chatgpt") {
    await expect(page.getByText("Using ChatGPT plan", { exact: true })).toBeVisible();
    expect((await page.request.get(`${origin}/api/inference`)).status()).toBe(200);
  }
  if (process.env.SMOKE_BACKEND !== "chatgpt") {
    expect(modelCalls.slice(0, 3).map(call => call.model)).toEqual(["alternate-model", "alternate-model", "alternate-model"]);
  }
  observerContext = await browser.newContext();
  await observerContext.addCookies(await page.context().cookies());
  observer = await observerContext.newPage();
  // Keep the polling branch deterministic while the other session is being edited.
  await observer.addInitScript(() => Object.defineProperty(document, "visibilityState", { get: () => "visible" }));
  await observer.goto(page.url());
  await expect(observer.getByRole("heading", { name: "Owned revenue", exact: true })).toBeVisible();
  await observer.getByRole("radio", { name: "7 days", exact: true }).click();
  await expect(observer.getByText("70", { exact: true }).filter({ visible: true })).toBeVisible();
  const unchanged = observer.waitForResponse(response => new URL(response.url()).pathname.startsWith("/api/artifacts/"));
  await observer.evaluate(() => window.dispatchEvent(new Event("focus")));
  await unchanged;
  await expect(observer.getByRole("radio", { name: "7 days", exact: true })).toHaveAttribute("aria-checked", "true");
  await expect(observer.getByText("70", { exact: true }).filter({ visible: true })).toBeVisible();
  const afterCreate = requests;
  await page.getByRole("radio", { name: "7 days", exact: true }).click();
  await expect(page.getByText("70", { exact: true }).filter({ visible: true })).toBeVisible();
  expect(requests).toBe(afterCreate); // Filters query locally without another model call.
  if (!(await page.getByRole("textbox", { name: "Message OpenDashboards" }).isVisible())) {
    await page.getByRole("button", { name: "Build", exact: true }).click();
  }
  const picker = page.getByRole("combobox", { name: "Inference model" });
  await expect(picker).toBeVisible();
  await picker.selectOption("alternate");
  const callsBeforeSwitch = modelCalls.length;
  const invalid = await page.request.post(`${origin}/api/apps/${appId}/chat`, { headers: { Origin: origin }, data: {
    threadId: "thread_fixture", modelId: "unconfigured-model", messages: [{ role: "user", content: "Hi" }],
  } });
  expect(invalid.status()).toBe(400);
  expect(modelCalls.length).toBe(callsBeforeSwitch);
  await page.getByRole("textbox", { name: "Message OpenDashboards" }).fill("Revise the section title");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Owned revenue revised", exact: true })).toBeVisible({ timeout: 90_000 });
  expect(modelCalls.slice(callsBeforeSwitch)).toEqual(Array.from({ length: 3 }, () => ({ path: "/v1/chat/completions", model: "alternate-model" })));
  await expect(observer.getByRole("heading", { name: "Owned revenue revised", exact: true })).toBeVisible({ timeout: 40_000 });
  console.log("PASS: another browser session picks up a dashboard edit automatically; unchanged refresh preserves filters.");
  const performance = page.getByText(/Performance · .*3 model requests/);
  await expect(performance).toBeVisible({ timeout: 15000 });
  await performance.click();
  await expect(page.getByText("1000 / 100", { exact: true })).toBeVisible();
  const observations = serverLog.split("\n").filter(line => line.startsWith('{"event":"inference_turn"')).map(line => JSON.parse(line));
  expect(observations.at(-1).calls.map(call => call.phase)).toEqual(["chat", "dashboard", "chat"]);
  await mkdir("test-results", { recursive: true });
  await page.screenshot({ path: "test-results/inference-performance.png", fullPage: true });
  console.log("PASS: performance panel, usage counts and correlated chat/dashboard/chat request measurements.");
  await page.reload();
  await expect(page.getByRole("heading", { name: "Owned revenue revised", exact: true })).toBeVisible();
  if (!(await page.getByRole("textbox", { name: "Message OpenDashboards" }).isVisible())) {
    await page.getByRole("button", { name: "Build", exact: true }).click();
  }
  await expect(page.getByText("Revise the section title", { exact: true }).first()).toBeVisible();
  await expect(page.getByRole("combobox", { name: "Inference model" })).toHaveValue("alternate");
  expect(pageErrors).toEqual([]);
  expect(external).toEqual([]);
  const stored = await db.query("SELECT count(*) AS count FROM chat_turns t JOIN app_threads a USING(thread_id) WHERE a.app_id=$1", [appId]);
  expect(Number(stored.rows[0].count)).toBe(2);
  await mkdir("test-results", { recursive: true });
  await page.screenshot({ path: "test-results/self-hosted-dashboard.png", fullPage: true });
  console.log("PASS: standalone login, streamed tool calls, dashboard create/edit/reload, reactive filters without inference, Sources inspection, local history, and zero external browser requests.");
  const currentArtifact = await db.query("SELECT artifact_id FROM dashboards WHERE app_id=$1", [appId]);
  await db.query("UPDATE org_members SET role='viewer' WHERE org_id=$1 AND user_id=$2", [orgId, userId]);
  const deniedSources = await page.request.post(`${origin}/api/interpreter`, { headers: { Origin: origin }, data: {
    id: currentArtifact.rows[0].artifact_id, name: "script_sales", includeSources: true,
  } });
  expect(deniedSources.status()).toBe(403);
  const viewQuery = await page.request.post(`${origin}/api/interpreter`, { headers: { Origin: origin }, data: {
    id: currentArtifact.rows[0].artifact_id, name: "script_sales", arguments: {period: "30d"},
  } });
  expect(await viewQuery.json()).toEqual({ result: { total: 300 } });
  const downgrade = observer.waitForResponse(response => new URL(response.url()).pathname.startsWith("/api/artifacts/"));
  await observer.evaluate(() => window.dispatchEvent(new Event("focus")));
  await downgrade;
  await expect(observer.getByRole("button", { name: "Sources", exact: true })).toHaveCount(0);
  await db.query("DELETE FROM org_members WHERE org_id=$1 AND user_id=$2", [orgId, userId]);
  await observer.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(observer.getByRole("heading", { name: "Owned revenue revised", exact: true })).toHaveCount(0);
  console.log("PASS: viewer downgrade removes Sources, query responses omit evidence, and revocation clears rendered content.");
} catch (error) {
  await mkdir("test-results", { recursive: true });
  await writeFile("test-results/self-hosted-server.log", serverLog + "\n" + JSON.stringify(network));
  if (browser) for (const context of browser.contexts()) for (const page of context.pages()) {
    const cookies = await context.cookies();
    await writeFile("test-results/self-hosted-cookie-shape.json", JSON.stringify(cookies.map(({name,domain,path,expires,httpOnly,secure,sameSite}) => ({name,domain,path,expires,httpOnly,secure,sameSite}))));
    await page.screenshot({ path: "test-results/self-hosted-failure.png", fullPage: true }).catch(() => {});
    await writeFile("test-results/self-hosted-failure.html", await page.content()).catch(() => {});
  }
  throw error;
} finally {
  await browser?.close();
  if (containerName) {
    const stop = spawn("docker", ["stop", "--time", "2", containerName], { stdio: "ignore" });
    await once(stop, "exit").catch(() => {});
  }
  if (appServer) { if (appServer.exitCode === null) { appServer.kill("SIGTERM"); await once(appServer, "exit").catch(() => {}); } }
  model.closeAllConnections(); await new Promise((resolve) => model.close(resolve));
  await db.query("DELETE FROM orgs WHERE id=$1 AND created_by=$2", [orgId, userId]);
  await db.query("DELETE FROM users WHERE id=$1", [userId]);
  await db.end();
  if (chatGPTFixture) await rm(chatGPTFixture, { recursive: true, force: true });
}
