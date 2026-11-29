#!/usr/bin/env node
// Native Claude Code owns browser login and credential refresh. No token import.
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { claudeEnvironment, claudeExecutable, claudeStatus } from '../lib/inference/claude/runtime.mjs';
import { preparePrivateDirectory } from '../lib/inference/private-state.mjs';

async function main(args) {
  const command = args[0];
  if (!['login', 'logout', 'status'].includes(command)) throw new Error('Usage: node scripts/claude-auth.mjs login|status|logout [--dir ABSOLUTE_DIRECTORY]');
  const directory = args.includes('--dir') ? args[args.indexOf('--dir') + 1] : process.env.CLAUDE_CONFIG_DIR;
  await preparePrivateDirectory(directory);
  if (command === 'status') { console.log(JSON.stringify(await claudeStatus(directory), null, 2)); return; }
  const child = spawn(claudeExecutable(), ['auth', command], { cwd: directory, env: claudeEnvironment(directory), stdio: 'inherit' });
  const code = await new Promise((accept, reject) => { child.once('error', reject); child.once('exit', accept); });
  if (code !== 0) throw new Error('Claude Code sign-in command did not complete.');
}
if (process.argv[1] && resolve(process.argv[1]) === new URL(import.meta.url).pathname) main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
