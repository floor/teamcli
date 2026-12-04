import { spawnSync } from 'node:child_process';
import type { Seat } from '../file/types.ts';
import { hostedCommit } from '../host/request-scope.ts';
import { profileFor } from '../profiles/profile.ts';

export type ModelCatalogue = (seat: Pick<Seat, 'cli' | 'vendor' | 'account'>) => readonly string[] | null;

const MODEL_LIST = {
  antigravity: ['agy', 'models'],
  cursor: ['cursor-agent', '--list-models'],
} as const;

/** Use the CLI's read-only listing, never execute a launch line or an account wrapper. */
export const readModelCatalogue: ModelCatalogue = (seat) => {
  const declared = profileFor(seat.cli)?.vendors.find((vendor) => vendor.name === seat.vendor);
  if (declared !== undefined) return declared.models.map(({ id }) => id);
  if (seat.cli !== 'antigravity' && seat.cli !== 'cursor') return null;
  const [binary, arg] = MODEL_LIST[seat.cli];
  hostedCommit('node:child_process.spawnSync');
  const answer = spawnSync(binary, [arg], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000, maxBuffer: 128 * 1024 });
  if (answer.status !== 0 || answer.error !== undefined) return null;
  const ids = answer.stdout.split(/\r?\n/).flatMap((line) => {
    const row = seat.cli === 'antigravity'
      ? /^([a-z0-9][a-z0-9._-]*)\t\S/i.exec(line)
      : /^\s*[-*]\s+([a-z0-9][a-z0-9._-]*)(?:\s|$)/i.exec(line);
    return row?.[1] === undefined ? [] : [row[1]];
  });
  return ids.length === 0 ? null : ids;
};

export function modelCatalogueFor(read: ModelCatalogue): ModelCatalogue {
  const byAccount = new Map<string, readonly string[] | null>();
  return (seat) => {
    const key = JSON.stringify([seat.cli, seat.vendor, seat.account]);
    if (!byAccount.has(key)) byAccount.set(key, read(seat));
    return byAccount.get(key) ?? null;
  };
}


/** An exhaustive listing can prove that a model has no effort-specific IDs. Unread
 *  listings and models missing from a listing do not prove that the control vanished. */
export function catalogueHasNoEffort(
  seat: Seat, model: { model: string; version: string }, catalogue: ModelCatalogue,
): boolean {
  if (seat.cli !== 'cursor' && seat.cli !== 'antigravity') return false;
  const profile = profileFor(seat.cli);
  if (profile === null) return false;
  const option = profile.modelFlag('', '').option;
  const models = catalogue(seat);
  if (models === null) return false;
  const matching = models.filter((id) => {
    const listed = profile.modelOf(`${option} ${id}`);
    return listed?.model === model.model && listed.version === model.version;
  });
  return matching.length > 0 && matching.every((id) => !/-(?:none|minimal|low|medium|high|xhigh|max)(?=(?:-fast)?$)/.test(id));
}
