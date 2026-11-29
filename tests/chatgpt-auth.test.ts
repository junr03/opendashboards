import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm, readFile, stat, chmod, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateKeyPair, exportJWK, SignJWT } from "jose";
import { createChatGPTSession, writePrivate, ISSUER } from "@/lib/inference/chatgpt/session.mjs";

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map(path => rm(path, { recursive: true, force: true }))); vi.restoreAllMocks(); });
async function directory() { const d = await mkdtemp(join(tmpdir(), "chatgpt-auth-test-")); dirs.push(d); return d; }
const saved = (extra = {}) => ({ issuer: ISSUER, subject: "subject", client_id: "oaiapp_fixture", email: "operator@example.invalid", access_token: "private-access", refresh_token: "private-refresh", id_token: "private-id", scopes: ["chatgpt.tokens.use.direct", "offline_access"], expires_at: Date.now() + 3_600_000, ...extra });

async function oauth() {
  const dir = await directory();
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = { ...await exportJWK(publicKey), kid: "fixture", alg: "RS256" };
  let nonce = "", claims = {}, tokenError = "", permission = true;
  const requests: { url: string; body: URLSearchParams }[] = [];
  const request = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input); const body = new URLSearchParams(String(init?.body ?? "")); requests.push({ url, body });
    if (url.endsWith("openid-configuration")) return Response.json({ issuer: ISSUER, jwks_uri: `${ISSUER}/jwks`, revocation_endpoint: `${ISSUER}/revoke` });
    if (url.endsWith("/jwks")) return Response.json({ keys: [jwk] });
    if (url.endsWith("/revoke")) return new Response(null, { status: 200 });
    if (tokenError) return Response.json({ error: tokenError }, { status: 400 });
    const id = await new SignJWT({ nonce, ...claims }).setProtectedHeader({ alg: "RS256", kid: "fixture" }).setIssuer(ISSUER).setAudience("oaiapp_fixture").setSubject("subject").setIssuedAt().setExpirationTime("5m").sign(privateKey);
    return Response.json({ token_type: "Bearer", access_token: "new-access", refresh_token: "new-refresh", id_token: id, scope: permission ? "openid offline_access chatgpt.tokens.use.direct" : "openid", expires_in: 3600 });
  });
  const session = createChatGPTSession(dir, { fetch: request });
  const started = await session.begin("http://127.0.0.1:54321/auth/callback"); nonce = started.pending.nonce;
  const callback = () => `http://127.0.0.1:54321/auth/callback?state=${started.pending.state}&code=private-code&client_id=oaiapp_fixture`;
  return { dir, session, started, callback, request, requests, claims: (value: object) => { claims = value; }, tokenError: (value: string) => { tokenError = value; }, permission: (value: boolean) => { permission = value; } };
}

describe("ChatGPT operator credentials", () => {
  it("uses PKCE, a stable host ID, fresh transactions and the dynamic registration contract", async () => {
    const f = await oauth(); const url = new URL(f.started.url); const again = await f.session.begin(f.started.pending.redirectUri);
    expect(url.origin).toBe(ISSUER); expect(url.searchParams.get("client_id")).toBe("dynamic_agent_client");
    expect(url.searchParams.get("agent_name_hint")).toBe("OpenDashboards"); expect(url.searchParams.get("scope")).toContain("chatgpt.tokens.use.direct");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256"); expect(url.searchParams.get("code_challenge")).not.toBe(f.started.pending.verifier);
    expect(new URL(again.url).searchParams.get("ext_agent_host_id")).toBe(url.searchParams.get("ext_agent_host_id"));
    expect(again.pending.state).not.toBe(f.started.pending.state);
    await expect(f.session.begin("https://server.example/auth/callback")).rejects.toThrow("loopback");
  });
  it("verifies a signed ID token and saves tokens atomically with owner-only permissions", async () => {
    const f = await oauth(); await expect(f.session.complete(f.callback(), f.started.pending)).resolves.toMatchObject({ sharing: true });
    expect((await stat(join(f.dir, "credentials.json"))).mode & 0o777).toBe(0o600);
    expect((await stat(f.dir)).mode & 0o777).toBe(0o700);
    const exchange = f.requests.find(r => r.body.get("grant_type") === "authorization_code")!;
    expect(exchange.body.get("client_id")).toBe("oaiapp_fixture"); expect(exchange.body.get("code_verifier")).toBe(f.started.pending.verifier);
    const next = await f.session.begin(f.started.pending.redirectUri); expect(new URL(next.url).searchParams.get("client_id")).toBe("oaiapp_fixture");
    expect(new URL(next.url).searchParams.has("agent_name_hint")).toBe(false);
    await expect(f.session.complete(f.callback(), f.started.pending)).rejects.toThrow("verified");
  });
  it.each(["state", "expiry", "client", "denied"])("rejects an invalid %s callback before exchanging a code", async kind => {
    const f = await oauth(); let callback = f.callback();
    if (kind === "state") callback = callback.replace(f.started.pending.state, "wrong");
    if (kind === "expiry") f.started.pending.expires = 0;
    if (kind === "client") f.started.pending.clientId = "oaiapp_other";
    if (kind === "denied") callback += "&error=access_denied";
    await expect(f.session.complete(callback, f.started.pending)).rejects.toThrow(); expect(f.request).not.toHaveBeenCalled();
  });
  it.each(["nonce", "aud", "iss", "sub", "exp"])("rejects wrong %s in a cryptographically signed ID token", async field => {
    const f = await oauth(); f.claims({ [field]: field === "exp" ? 1 : "wrong" });
    // Claims overridden by fixture signer are altered via a signed replacement response below.
    const { privateKey, publicKey } = await generateKeyPair("RS256");
    const payload: Record<string, unknown> = { iss: ISSUER, sub: "subject", aud: "oaiapp_fixture", nonce: f.started.pending.nonce, exp: Math.floor(Date.now()/1000)+300, iat: Math.floor(Date.now()/1000) };
    if (field === "sub") { f.started.pending.subject = "other"; } else payload[field] = field === "exp" ? 1 : "wrong";
    const jwt = await new SignJWT(payload).setProtectedHeader({ alg: "RS256", kid: "alternate" }).sign(privateKey);
    const jwk = { ...await exportJWK(publicKey), kid: "alternate", alg: "RS256" };
    f.request.mockImplementation(async (input: string | URL | Request) => String(input).endsWith("openid-configuration") ? Response.json({ issuer: ISSUER, jwks_uri: `${ISSUER}/jwks`, revocation_endpoint: `${ISSUER}/revoke` }) : String(input).endsWith("/jwks") ? Response.json({ keys: [jwk] }) : Response.json({ access_token:"a",refresh_token:"r",token_type:"Bearer",id_token:jwt,expires_in:3600,scope:"chatgpt.tokens.use.direct" }));
    await expect(f.session.complete(f.callback(), f.started.pending)).rejects.toThrow(); expect(await f.session.read()).toBeNull();
  });
  it("retains new registration after invalid_grant, and requires explicit plan consent", async () => {
    const f = await oauth(); f.tokenError("invalid_grant"); await expect(f.session.complete(f.callback(),f.started.pending)).rejects.toThrow();
    expect(JSON.parse(await readFile(join(f.dir,"registration.json"),"utf8")).client_id).toBe("oaiapp_fixture");
    const g = await oauth(); g.permission(false); await g.session.complete(g.callback(),g.started.pending);
    await expect(g.session.accessToken()).rejects.toMatchObject({ code: "consent_required" });
    expect(new URL((await g.session.begin(g.started.pending.redirectUri,{consent:true})).url).searchParams.get("prompt")).toBe("consent");
  });
  it("serializes refresh, rotates the token set, and keeps temporary failures recoverable", async () => {
    const f = await oauth(); await writePrivate(join(f.dir,"credentials.json"),saved({expires_at:0}));
    const results = await Promise.all([f.session.accessToken(),createChatGPTSession(f.dir,{fetch:f.request}).accessToken()]);
    expect(results).toEqual(["new-access","new-access"]); expect(f.requests.filter(r=>r.body.get("grant_type")==="refresh_token")).toHaveLength(1);
    const record = await f.session.read(); expect(record?.refresh_token).toBe("new-refresh");
    await writePrivate(join(f.dir,"credentials.json"),saved({expires_at:0})); f.tokenError("temporarily_unavailable");
    await expect(f.session.accessToken()).rejects.toThrow(); expect((await f.session.read())?.refresh_token).toBe("private-refresh");
    f.tokenError("invalid_grant"); await expect(f.session.accessToken()).rejects.toMatchObject({code:"chatgpt_sign_in_required"});
    expect((await f.session.read())?.refresh_token).toBeUndefined(); expect((await f.session.read())?.client_id).toBe("oaiapp_fixture");
  });
  it("preserves target host ID on import, rejects loose permissions, and revokes on logout", async () => {
    const f = await oauth(); await f.session.complete(f.callback(),f.started.pending);
    const destination = await directory(); const other = createChatGPTSession(destination,{fetch:f.request}); await other.prepare();
    const host = await readFile(join(destination,"host.json"),"utf8"); await other.importFile(join(f.dir,"credentials.json"));
    expect(await readFile(join(destination,"host.json"),"utf8")).toBe(host);
    expect(await other.logout()).toBe(true); expect((await other.read())?.access_token).toBeUndefined();
    expect(f.requests.find(r=>r.url.endsWith("/revoke"))?.body.get("token_type_hint")).toBe("refresh_token");
    await chmod(join(f.dir,"credentials.json"),0o644); await expect(f.session.read()).rejects.toThrow("0600");
    await mkdir(join(f.dir,"unrelated"));
  });
});
