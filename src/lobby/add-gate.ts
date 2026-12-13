// Add starts one new seat. Keep the full launch gate, but give its walk only the paths that
// seat can read: its own folder and the selected CLI's startup paths at the lobby root.
import { relative, resolve, sep } from 'node:path';
import { plainLine } from '../launch/plain.ts';
import { shippedStartupReads } from '../profiles/index.ts';
import { defaultFs, lobbyDir, type LobbyGateResult, type LobbySeen, type VerifyLobbyOptions } from './gate.ts';
import { recheckLaunchLobby, verifyLaunchLobby } from './launch-gate.ts';

export type AddLobbyOptions = Omit<VerifyLobbyOptions, 'seatFolders'> & { seat: string; cli: string };
export type AddLobbyResult = LobbyGateResult & { notes?: readonly string[] };

function scoped(options: AddLobbyOptions, home: string) {
  const { seat, cli, ...base } = options;
  const fs = base.fs ?? defaultFs;
  const lobby = resolve(base.lobby ?? lobbyDir(home));
  const fold = (path: string) => path.normalize('NFC').toLowerCase();
  const reads = (base.reads ?? []).filter((read) => read.clis.includes(cli))
    .map((read) => ({ ...read, clis: [cli] }));
  const allReads = shippedStartupReads();
  const notes = new Set<string>();
  const needed = (path: string) => reads.some((read) => {
    const wanted = fold(read.path); const actual = fold(path);
    return actual === wanted || wanted.startsWith(`${actual}/`)
      || (read.directory && actual.startsWith(`${wanted}/`));
  });
  return {
    notes,
    options: { ...base, reads, seatFolders: [seat], fs: {
      ...fs,
      readdir(path: string) {
        const rel = relative(lobby, resolve(path)).split(sep).join('/');
        const entries = fs.readdir(path);
        // Nothing in the seat's own folder is hidden from the original ownership/link walk.
        if (fold(rel.split('/')[0] ?? '') === fold(seat)) return entries;
        return entries.filter((name) => {
          const child = rel === '' ? name : `${rel}/${name}`;
          if ((rel === '' && fold(name) === fold(seat)) || needed(child)) return true;
          if (rel === '' && allReads.some((read) => fold(read.path.split('/')[0] ?? '') === fold(name))) {
            notes.add(`the lobby: ${plainLine(name)} is outside ${cli}'s startup reads; ignored for this add`);
          }
          return false;
        });
      },
    } },
  };
}

export function verifyAddLobby(home: string, options: AddLobbyOptions): AddLobbyResult {
  const view = scoped(options, home);
  const result = verifyLaunchLobby(home, view.options);
  return result.ok && view.notes.size > 0 ? { ...result, notes: [...view.notes] } : result;
}

export function recheckAddLobby(home: string, seen: LobbySeen, options: Omit<AddLobbyOptions, 'create'>) {
  return recheckLaunchLobby(home, seen, scoped(options, home).options);
}
