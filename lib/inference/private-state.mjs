import { mkdir, lstat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';

/** Credential mounts are writable, owner-only directories, never symlinks. */
export async function preparePrivateDirectory(directory) {
  if (!isAbsolute(directory)) throw new Error('Credential directory must be an absolute path.');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const stat = await lstat(directory);
  if (!stat.isDirectory() || stat.mode & 0o077) throw new Error('Credential directory must have mode 0700 and cannot be a symlink.');
}
