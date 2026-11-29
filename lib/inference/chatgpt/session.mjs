// Shared by the local sign-in helper and the server. Never import into client components.
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { mkdir, readFile, writeFile, rename, unlink, lstat, rmdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createRemoteJWKSet, jwtVerify, customFetch } from 'jose';
import { z } from 'zod';

export const ISSUER = 'https://auth.openai.com';
export const RESOURCE = 'https://api.openai.com/v1';
export const USAGE_URL = 'https://chatgpt.com/settings/usage';
const REQUIRED_SCOPE = 'chatgpt.tokens.use.direct';
const identity = z.object({ issuer: z.literal(ISSUER), subject: z.string().min(1), client_id: z.string().min(1).refine(v => v !== 'dynamic_agent_client'), email: z.string().optional() });
const credential = identity.extend({ access_token: z.string().optional(), refresh_token: z.string().optional(), id_token: z.string().optional(), scopes: z.array(z.string()), expires_at: z.number(), earliest_refresh_at: z.number().optional(), plan_notice_shown: z.boolean().optional() });
const registration = z.object({ client_id: z.string().min(1).refine(v => v !== 'dynamic_agent_client'), issuer: z.literal(ISSUER).optional(), subject: z.string().optional(), email: z.string().optional() });
export class ChatGPTError extends Error {
  constructor(code, message, status = 400) { super(message); this.name = 'ChatGPTError'; this.code = code; this.status = status; }
}
const reconnect = () => new ChatGPTError('chatgpt_sign_in_required', 'ChatGPT needs sign-in. Run the OpenDashboards ChatGPT sign-in helper and import the renewed credentials.', 401);
const terminalRefresh = new Set(['invalid_grant', 'invalid_refresh_token', 'token_expired', 'refresh_token_expired', 'refresh_token_invalidated', 'refresh_token_reused']);
const locks = new Map();
async function readPrivate(path) {
  try {
    const stat = await lstat(path);
    if (!stat.isFile() || (stat.mode & 0o077)) throw new ChatGPTError('unsafe_credentials', 'ChatGPT credential files must be regular files with mode 0600.');
    if (stat.size > 128 * 1024) throw new Error('Oversized credential record');
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
export async function writePrivate(path, value) {
  const temp = `${path}.${randomUUID()}.tmp`;
  try { await writeFile(temp, JSON.stringify(value) + '\n', { mode: 0o600, flag: 'wx' }); await rename(temp, path); }
  finally { await unlink(temp).catch(() => {}); }
}

/** A directory is one operator-selected account registration. Separate directories keep accounts/workspaces apart. */
export function createChatGPTSession(directory, { fetch: request = globalThis.fetch } = {}) {
  directory = resolve(directory);
  const path = join(directory, 'credentials.json');
  const regPath = join(directory, 'registration.json');
  async function locked(fn) {
    const lock = join(directory, 'session.lock');
    const until = Date.now() + 25_000;
    while (true) {
      try { await mkdir(lock, { mode: 0o700 }); break; }
      catch (error) {
        if (error.code !== 'EEXIST') throw error;
        if (Date.now() >= until) throw new ChatGPTError('session_busy', 'ChatGPT session is busy. If a process crashed, stop all users of this credential directory before removing session.lock.', 503);
        await new Promise(resolve => setTimeout(resolve, 50));
      }
    }
    try { return await fn(); } finally { await rmdir(lock); }
  }
  async function prepare() {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const stat = await lstat(directory);
    if (!stat.isDirectory() || stat.mode & 0o077) throw new ChatGPTError('unsafe_credentials', 'ChatGPT credential directory must have mode 0700.');
    const hostPath = join(directory, 'host.json');
    try { await writeFile(hostPath, JSON.stringify({ ext_agent_host_id: `urn:uuid:${randomUUID()}` }), { flag: 'wx', mode: 0o600 }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    const host = await readPrivate(hostPath);
    if (!/^urn:uuid:[a-f0-9-]{36}$/.test(host.ext_agent_host_id)) throw new Error('Invalid ChatGPT host ID');
    return host.ext_agent_host_id;
  }
  async function read() { const value = await readPrivate(path); return value ? credential.parse(value) : null; }
  async function discovery() {
    const r = await request(`${ISSUER}/.well-known/openid-configuration`, { signal: AbortSignal.timeout(15_000), redirect: 'error' });
    if (!r.ok) throw new ChatGPTError('auth_unavailable', 'ChatGPT sign-in is temporarily unavailable.', 503);
    const d = await r.json();
    for (const key of ['jwks_uri', 'revocation_endpoint']) if (new URL(d[key]).origin !== ISSUER) throw new Error('Unexpected OpenAI discovery endpoint');
    if (d.issuer !== ISSUER) throw new Error('Unexpected OpenAI issuer');
    return d;
  }
  async function token(body) {
    const r = await request(`${ISSUER}/api/accounts/oauth/token`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ ...body, resource: RESOURCE }), signal: AbortSignal.timeout(20_000), redirect: 'error' });
    const value = await r.json().catch(() => ({}));
    if (!r.ok) throw new ChatGPTError(typeof value.error === 'string' ? value.error : 'auth_unavailable', 'ChatGPT authorization failed. Retry sign-in for an expired session, or retry later for a temporary service failure.', r.status);
    return value;
  }
  function tokens(raw, previous) {
    if (raw.token_type?.toLowerCase() !== 'bearer' || typeof raw.access_token !== 'string' || !raw.access_token || typeof raw.refresh_token !== 'string' || !raw.refresh_token || !Number.isFinite(raw.expires_in) || raw.expires_in <= 0) throw new ChatGPTError('invalid_token_response', 'ChatGPT returned an incomplete token response.');
    return { ...previous, access_token: raw.access_token, refresh_token: raw.refresh_token, id_token: raw.id_token ?? previous.id_token, scopes: typeof raw.scope === 'string' ? raw.scope.split(/\s+/).filter(Boolean) : previous.scopes, expires_at: Date.now() + raw.expires_in * 1000, earliest_refresh_at: typeof raw.earliest_refresh_at === 'number' ? raw.earliest_refresh_at * 1000 : undefined };
  }
  return {
    prepare, read,
    async begin(redirectUri, { consent = false } = {}) {
      const host = await prepare();
      const saved = await read();
      const registrationValue = saved ?? await readPrivate(regPath);
      const registered = registrationValue ? registration.parse(registrationValue) : null;
      const callback = new URL(redirectUri);
      if (callback.protocol !== 'http:' || callback.hostname !== '127.0.0.1' || callback.pathname !== '/auth/callback' || callback.search || callback.hash) throw new Error('ChatGPT requires a 127.0.0.1 loopback callback at /auth/callback');
      const pending = { state: randomBytes(32).toString('base64url'), nonce: randomBytes(32).toString('base64url'), verifier: randomBytes(32).toString('base64url'), redirectUri, expires: Date.now() + 600_000, clientId: registered?.client_id, subject: registered?.subject, consumed: false };
      const url = new URL(`${ISSUER}/api/accounts/authorize`);
      url.search = new URLSearchParams({ client_id: pending.clientId ?? 'dynamic_agent_client', ext_agent_host_id: host, ...(!pending.clientId ? { agent_name_hint: 'OpenDashboards' } : {}), response_type: 'code', redirect_uri: redirectUri, scope: 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct', resource: RESOURCE, state: pending.state, nonce: pending.nonce, code_challenge_method: 'S256', code_challenge: createHash('sha256').update(pending.verifier).digest('base64url'), ...(consent ? { prompt: 'consent' } : {}) }).toString();
      // Do not print retained ID tokens in authorization URLs.
      return { url: url.toString(), pending };
    },
    async complete(callbackUrl, pending) {
      return locked(async () => {
      const callback = new URL(callbackUrl);
      if (pending.consumed || pending.expires <= Date.now() || callback.origin + callback.pathname !== pending.redirectUri || callback.searchParams.get('state') !== pending.state) throw new ChatGPTError('invalid_callback', 'ChatGPT sign-in callback could not be verified.');
      pending.consumed = true;
      if (callback.searchParams.has('error')) throw new ChatGPTError('consent_declined', 'ChatGPT sign-in was declined. Ollama remains available.');
      const issued = callback.searchParams.get('client_id') ?? pending.clientId;
      if (!issued || issued === 'dynamic_agent_client' || pending.clientId && issued !== pending.clientId) throw new ChatGPTError('invalid_client', 'ChatGPT returned a different or missing client registration.');
      const code = callback.searchParams.get('code');
      if (!code) throw new ChatGPTError('invalid_callback', 'ChatGPT callback did not include an authorization code.');
      // Keep a newly issued registration even if the one-time code exchange fails.
      await writePrivate(regPath, { client_id: issued, ...(pending.subject ? { subject: pending.subject } : {}) });
      const raw = await token({ grant_type: 'authorization_code', client_id: issued, code, code_verifier: pending.verifier, redirect_uri: pending.redirectUri });
      const d = await discovery();
      const { payload } = await jwtVerify(raw.id_token, createRemoteJWKSet(new URL(d.jwks_uri), { [customFetch]: request }), { issuer: ISSUER, audience: issued, requiredClaims: ['sub', 'exp', 'iat', 'nonce'], clockTolerance: 5 });
      if (payload.nonce !== pending.nonce || !payload.sub || pending.subject && payload.sub !== pending.subject) throw new ChatGPTError('identity_mismatch', 'ChatGPT sign-in did not match the selected account.');
      const prior = await read();
      const record = credential.parse(tokens(raw, { issuer: ISSUER, subject: payload.sub, client_id: issued, ...(typeof payload.email === 'string' ? { email: payload.email } : {}), scopes: [] }));
      const firstConnection = record.scopes.includes(REQUIRED_SCOPE) && !prior?.plan_notice_shown;
      record.plan_notice_shown = !!prior?.plan_notice_shown || firstConnection;
      await writePrivate(path, record); await writePrivate(regPath, identity.parse(record));
      return { email: record.email ?? null, sharing: record.scopes.includes(REQUIRED_SCOPE), firstConnection };
      });
    },
    async accessToken() {
      await prepare();
      // Serialize the entire read/refresh/write cycle across callers in this process.
      if (locks.has(path)) return locks.get(path);
      const refresh = locked(async () => {
        const saved = await read();
        if (!saved?.access_token || !saved.refresh_token) throw reconnect();
        if (!saved.scopes.includes(REQUIRED_SCOPE)) throw new ChatGPTError('consent_required', 'ChatGPT plan usage is not enabled. Run sign-in with --consent, or select Ollama.', 403);
        if (saved.expires_at > Date.now() + 60_000 || (saved.earliest_refresh_at ?? 0) > Date.now() && saved.expires_at > Date.now()) return saved.access_token;
        let raw;
        try { raw = await token({ grant_type: 'refresh_token', client_id: saved.client_id, refresh_token: saved.refresh_token }); }
        catch (error) {
          if (terminalRefresh.has(error.code)) { await writePrivate(path, { ...identity.parse(saved), scopes: [], expires_at: 0 }); throw reconnect(); }
          throw error;
        }
        const renewed = credential.parse(tokens(raw, saved));
        await writePrivate(path, renewed);
        if (!renewed.scopes.includes(REQUIRED_SCOPE)) throw new ChatGPTError('consent_required', 'ChatGPT plan usage permission was removed. Sign in again or select Ollama.', 403);
        return renewed.access_token;
      });
      locks.set(path, refresh);
      try { return await refresh; } finally { locks.delete(path); }
    },
    async importFile(source) {
      await prepare();
      return locked(async () => {
      const imported = credential.parse(await readPrivate(source));
      if (!imported.access_token || !imported.refresh_token) throw reconnect();
      await writePrivate(path, imported); await writePrivate(regPath, identity.parse(imported));
      // The target keeps its own host.json; a copied laptop host ID is never imported.
      });
    },
    async logout() {
      await prepare();
      return locked(async () => {
      const saved = await read(); let revoked = false;
      if (saved?.refresh_token) {
        try { const d = await discovery(); const r = await request(d.revocation_endpoint, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token: saved.refresh_token, token_type_hint: 'refresh_token', client_id: saved.client_id }), redirect: 'error', signal: AbortSignal.timeout(15_000) }); revoked = r.status === 200; } catch { /* Local logout still clears tokens; the CLI reports unconfirmed revocation. */ }
      }
      if (saved) await writePrivate(path, { ...identity.parse(saved), scopes: [], expires_at: 0 });
      return revoked;
      });
    },
  };
}
