import { openSync } from '../host/guarded-fs.ts';
// Read installed package metadata only. Never execute a CLI, source a wrapper or open its
// user configuration. A wrapper or native install with no verifiable manifest stays unknown.
import { constants, closeSync, fstatSync, readSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { profileFor } from '../profiles/profile.ts';

export type CliInstall = { binary: string; version: string | null; manifest: string | null };
const PACKAGES: Record<string, readonly string[]> = {
  codex: ['@openai/codex'], 'claude-code': ['@anthropic-ai/claude-code'],
  gemini: ['@google/gemini-cli'],
};
export function packageVersion(cli: string, binary: string): CliInstall {
  const unknown = { binary, version: null, manifest: null };
  try {
    let folder = dirname(realpathSync(binary));
    for (let depth = 0; depth < 7; depth++) {
      const manifest = join(folder, 'package.json');
      try {
        const fd = openSync(manifest, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const stat = fstatSync(fd), cap = 64 * 1024;
          if (!stat.isFile() || stat.size > cap) continue;
          const bytes = Buffer.alloc(cap + 1), size = readSync(fd, bytes, 0, bytes.length, 0);
          if (size > cap) continue;
          const value = JSON.parse(bytes.subarray(0, size).toString('utf8'));
          const name = value?.name;
          const validName = typeof name === 'string' && (PACKAGES[cli]?.includes(name)
            || cli === 'codex' && /^@openai\/codex-[a-z0-9-]+$/.test(name));
          if (validName && typeof value.version === 'string' && /^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/.test(value.version))
            return { binary, version: value.version, manifest };
        } finally { closeSync(fd); }
      } catch { /* Not this package, or no readable metadata. */ }
      const parent = dirname(folder); if (parent === folder) break; folder = parent;
    }
  } catch { /* The installed executable may have been removed during an update. */ }
  return unknown;
}
export function launchCliInstall(cli: string, command: string): CliInstall | null {
  const program = command.trim().split(/\s+/, 1)[0];
  const expected = profileFor(cli)?.binary;
  // An account/provider wrapper can change PATH. Its CLI version is unknown rather than
  // the daemon's unrelated installation. Only a literal direct program is resolved here.
  if (!program || !expected || !/^[A-Za-z0-9_./-]+$/.test(program) || basename(program) !== expected) return null;
  const candidates = isAbsolute(program) ? [program] : program.includes('/') ? []
    : (process.env.PATH ?? '').split(':').filter(path => isAbsolute(path)).map(path => join(path, program));
  for (const candidate of candidates) {
    try { if (statSync(candidate).isFile()) return packageVersion(cli, candidate); } catch { /* Next PATH entry. */ }
  }
  return null;
}
