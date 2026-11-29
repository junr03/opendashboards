// Claude Code owns its sign-in and token refresh. Never read or copy its token files.
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { preparePrivateDirectory } from '../private-state.mjs';
const execute = promisify(execFile);

export function claudeExecutable(override = process.env.CLAUDE_CODE_EXECUTABLE) {
  if (override) return override;
  // Resolve at runtime from the application root, including in Next server chunks.
  const require = createRequire(join(process.cwd(), "package.json"));
  const sdk = createRequire(join(dirname(require.resolve('@anthropic-ai/claude-agent-sdk')), 'package.json'));
  const musl = process.platform === 'linux' && !process.report.getReport().header.glibcVersionRuntime ? '-musl' : '';
  const name = `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}${musl}`;
  return sdk.resolve(`${name}/${process.platform === 'win32' ? 'claude.exe' : 'claude'}`);
}

/** Explicitly unset inherited keys too: the SDK may merge env with process.env.
 * An unrelated API key, provider URL or host profile must never change billing.
 */
/** @param {string} directory @param {string} home @param {Record<string, string | undefined>} inherited
 * @returns {Record<string, string | undefined>} */
export function claudeEnvironment(directory, home = directory, inherited = process.env) {
  const env = Object.fromEntries(Object.keys(inherited).map(key => [key, undefined]));
  for (const key of ['PATH', 'LANG', 'LC_ALL', 'TMPDIR', 'TEMP', 'SystemRoot']) if (inherited[key]) env[key] = inherited[key];
  return { ...env, HOME: home, CLAUDE_CONFIG_DIR: directory, DISABLE_AUTOUPDATER: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', CLAUDE_CODE_MAX_RETRIES: '2', ENABLE_TOOL_SEARCH: 'false' };
}

export async function claudeStatus(directory, executable = claudeExecutable()) {
  await preparePrivateDirectory(directory);
  try {
    const { stdout } = await execute(executable, ['auth', 'status', '--json'], {
      env: claudeEnvironment(directory), timeout: 15_000, maxBuffer: 64 * 1024,
    }).catch(error => {
      // A signed-out CLI exits 1 but still returns its structured status.
      if (error.code === 1 && error.stdout) return { stdout: error.stdout };
      throw error;
    });
    const value = JSON.parse(stdout);
    return { connected: value.loggedIn === true && value.authMethod === 'claude.ai',
      account: typeof value.email === 'string' ? value.email.slice(0, 254) : null,
      problem: value.loggedIn === true && value.authMethod !== 'claude.ai' ? 'Sign in to Claude Code with your Claude subscription; this backend does not use API billing.' : null };
  } catch {
    return { connected: false, account: null, problem: 'Claude Code status is unavailable. Check the installed runtime and sign in using its auth login command.' };
  }
}
