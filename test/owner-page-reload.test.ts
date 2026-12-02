import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readOwnerPageLink } from '../src/client/owner-page-link.ts';
import { daemonSocketPath } from '../src/daemon/paths.ts';
import { recordInstalledProgram } from '../src/daemon/runtime-entry.ts';
import { writeDaemonState } from '../src/daemon/state.ts';

const ownerPageModule = fileURLToPath(new URL('../src/security/owner-page-run.ts', import.meta.url));

test('a running owner page takes the restarted daemon build and keeps the same private link', async () => {
  const home = mkdtempSync(join(tmpdir(), 'owner-page-reload-'));
  const oldBuild = 'a'.repeat(64);
  const newBuild = 'b'.repeat(64);
  const oldEntry = join(home, 'old', 'dist', 'cli.js');
  const installed = join(home, 'installed', 'dist', 'cli.js');
  const runner = join(dirname(installed), 'security', 'owner-page-run.js');
  const didResume = join(home, 'resumed');
  const writeBuild = (entry: string, id: string) => {
    mkdirSync(dirname(entry), { recursive: true });
    writeFileSync(entry, '');
    writeFileSync(join(dirname(entry), 'build-id'), id);
  };
  const setDaemon = (buildId: string) => {
    const now = new Date().toISOString();
    writeDaemonState(home, {
      format: 1, pid: process.pid, uid: process.getuid!(), since: now, heartbeatAt: now,
      version: 'test', startedBy: 'service-manager', buildId, socket: daemonSocketPath(home),
      features: { broker: 'absent' }, roots: [], stuck: [],
    });
  };
  writeBuild(oldEntry, oldBuild);
  writeBuild(installed, newBuild);
  mkdirSync(dirname(runner), { recursive: true });
  writeFileSync(runner, `
    import { writeFileSync } from 'node:fs';
    import { resumeOwnerPage } from ${JSON.stringify(ownerPageModule)};
    const page = await resumeOwnerPage(${JSON.stringify(home)}, ${JSON.stringify(installed)});
    if (!page) process.exit(1);
    writeFileSync(${JSON.stringify(didResume)}, '');
  `);
  expect(recordInstalledProgram(home, { root: join(home, 'installed'), entry: installed })).toBe(true);
  setDaemon(oldBuild);
  const pageProcess = Bun.spawn([process.execPath, '-e', `
    import { serveManagedOwnerPage } from ${JSON.stringify(ownerPageModule)};
    await serveManagedOwnerPage({ home: ${JSON.stringify(home)}, store: {}, port: 0 }, ${JSON.stringify(oldEntry)});
  `], { stdout: 'ignore', stderr: 'inherit' });
  try {
    const until = async <T>(read: () => T | null | Promise<T | null>): Promise<T> => {
      for (let attempt = 0; attempt < 320; attempt++) {
        const found = await read();
        if (found !== null) return found;
        await Bun.sleep(25);
      }
      throw new Error('the owner page did not reach the expected state');
    };
    const original = await until(() => readOwnerPageLink(home));
    const url = new URL(original.url);
    url.pathname = '/api/state';
    const instance = async () => {
      try {
        const response = await fetch(url, { signal: AbortSignal.timeout(250) });
        if (!response.ok) return null;
        return (await response.json() as { instance: string }).instance;
      } catch {
        return null;
      }
    };
    const before = await until(instance);
    // Installing files alone leaves the page alone until the daemon reports the same new build.
    await Bun.sleep(2_200);
    expect(await instance()).toBe(before);
    expect(existsSync(didResume)).toBe(false);
    setDaemon(newBuild);
    const after = await until(async () => {
      const current = await instance();
      return current === before ? null : current;
    });
    expect(after).toMatch(/^[a-f0-9]{24}$/);
    await until(() => existsSync(didResume) ? true : null);
    expect(readOwnerPageLink(home)).toEqual(original);
    expect(original.pid).toBe(pageProcess.pid);
    const updatedPage = await fetch(original.url);
    expect(await updatedPage.text()).toContain(`const pageInstance = "${after}";`);
    url.search = '';
    expect((await fetch(url)).status).toBe(403);
  } finally {
    pageProcess.kill();
    await pageProcess.exited;
    rmSync(home, { recursive: true, force: true });
  }
}, 25_000);
