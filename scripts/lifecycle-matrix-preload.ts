// Preload for scripts/lifecycle-matrix-remote.ts: scopes the owner-state resolver
// strictly to the synthetic home passed by the acceptance runner so no run reads
// the machine's real account home or /etc/teamcli.
import { plugin } from 'bun';
import { fileURLToPath } from 'node:url';

process.env.TEAM_NO_SYSTEM_SECRETS = '1';
process.env.TEAM_NO_SYSTEM_TRASH = '1';

const rootsPath = fileURLToPath(new URL('../src/client/owner-state-roots.ts', import.meta.url));
const spendPath = fileURLToPath(new URL('../src/client/owner-spend-exec.ts', import.meta.url));

plugin({
  name: 'lifecycle-matrix-synthetic-roots',
  setup(build) {
    build.onLoad({ filter: /owner-state-roots\.ts$/ }, async (args) => {
      if (args.path !== rootsPath) return undefined;
      const source = await Bun.file(args.path).text();
      const replaced = source.replace(
        /export function ownerStateRoots\(\): OwnerStateRoots \{[\s\S]*?\}/,
        `export function ownerStateRoots(): OwnerStateRoots {
  return {
    system: null,
    account: (given) => (given === undefined ? 'none' : { home: given }),
    systemOwner: process.getuid?.() ?? 0,
  };
}`,
      );
      return { contents: replaced, loader: 'ts' };
    });
    build.onLoad({ filter: /owner-spend-exec\.ts$/ }, async (args) => {
      if (args.path !== spendPath) return undefined;
      return {
        contents: `export function execOwnerHelper(): { ok: false; why: string } {
  return { ok: false, why: 'synthetic acceptance runner never invokes the host owner helper' };
}
`,
        loader: 'ts',
      };
    });
  },
});
