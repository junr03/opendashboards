#!/usr/bin/env node
// Run login on the computer running your browser, then import over SSH on the server.
import { createServer } from 'node:http';
import { once } from 'node:events';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createChatGPTSession, RESOURCE, USAGE_URL } from '../lib/inference/chatgpt/session.mjs';

export async function main(args = process.argv.slice(2)) {
  const command = args[0] ?? 'help';
  const option = (name, fallback) => args.includes(name) ? args[args.indexOf(name) + 1] : fallback;
  const directory = resolve(option('--dir', process.env.CHATGPT_AUTH_DIR ?? join(homedir(), '.config', 'opendashboards', 'chatgpt')));
  const session = createChatGPTSession(directory);
  if (command === 'login') {
    let pending; let settle; let busy = false;
    const result = new Promise((resolve, reject) => { settle = { resolve, reject }; });
    const server = createServer(async (request, response) => {
      response.setHeader('Cache-Control', 'no-store'); response.setHeader('Referrer-Policy', 'no-referrer');
      if (request.method !== 'GET' || !request.url?.startsWith('/auth/callback?') || busy) { response.writeHead(404).end(); return; }
      busy = true;
      try {
        const account = await session.complete(new URL(request.url, pending.redirectUri), pending);
        response.setHeader('Content-Type', 'text/html; charset=utf-8');
        response.end(account.sharing ? account.firstConnection ? '<dialog open><h1>You’re using your ChatGPT plan</h1><p>Eligible OpenDashboards AI requests use your ChatGPT plan. Manage access and usage in ChatGPT settings.</p><a href="https://chatgpt.com/settings/usage">Manage usage</a><form method="dialog"><button>Got it</button></form></dialog><p>Sign-in complete. You can close this window.</p>' : '<h1>ChatGPT reconnected</h1><p>You can close this window.</p>' : '<h1>Signed in</h1><p>ChatGPT plan usage was not granted. Use login --consent to enable it, or keep Ollama.</p>');
        settle.resolve(account);
      } catch (error) { response.writeHead(400).end('Sign-in failed. See the local terminal.'); settle.reject(error); }
    });
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const timer = setTimeout(() => settle.reject(new Error('ChatGPT sign-in timed out. Run login again.')), 600_000);
    try {
      const started = await session.begin(`http://127.0.0.1:${server.address().port}/auth/callback`, { consent: args.includes('--consent') });
      pending = started.pending;
      console.log('Continue with ChatGPT — open this URL in the browser on this computer:\n' + started.url);
      const account = await result;
      console.log(account.sharing ? 'ChatGPT plan connected.' : 'Signed in, but ChatGPT plan usage is disabled.');
      console.log('Protected credentials saved in ' + join(directory, 'credentials.json'));
    } finally { clearTimeout(timer); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
  } else if (command === 'import') {
    const file = option('--file'); if (!file) throw new Error('import requires --file /protected/path/credentials.json');
    await session.importFile(resolve(file)); console.log('ChatGPT credentials imported; server host ID preserved.');
  } else if (command === 'models') {
    const r = await fetch(`${RESOURCE}/models`, { headers: { Authorization: `Bearer ${await session.accessToken()}` }, signal: AbortSignal.timeout(20_000), redirect: 'error' });
    if (!r.ok) throw new Error(`ChatGPT model listing failed (HTTP ${r.status}).`);
    const value = await r.json();
    if (!Array.isArray(value.models)) throw new Error('Unexpected ChatGPT model catalog.');
    console.table(value.models.filter(m => m.visibility === 'list').map(m => ({ model: m.slug, name: m.display_name })));
  } else if (command === 'logout') {
    const revoked = await session.logout(); console.log(revoked ? 'ChatGPT session revoked and local tokens cleared.' : `Local tokens cleared; remote revocation was not confirmed. Disconnect the app at ${USAGE_URL}`);
  } else if (command === 'status') {
    const value = await session.read(); console.log(JSON.stringify({ connected: !!value?.refresh_token, plan_permission: value?.scopes.includes('chatgpt.tokens.use.direct') ?? false, expires_at: value?.expires_at ? new Date(value.expires_at).toISOString() : null }, null, 2));
  } else console.log('Usage: node scripts/chatgpt-auth.mjs login [--consent] | models | status | import --file PATH | logout\nOptions: --dir DIRECTORY (separate directories select separate accounts/workspaces).');
}
if (process.argv[1] && resolve(process.argv[1]) === new URL(import.meta.url).pathname) main().catch(error => { console.error(error.name === 'ChatGPTError' ? `${error.code}: ${error.message}` : 'ChatGPT setup failed. Check network access, the credential directory and the command arguments.'); process.exitCode = 1; });
