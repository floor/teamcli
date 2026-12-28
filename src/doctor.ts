// `team doctor`: the machine, the CLIs, the recipes and TalkyAI. A recipe is used only once it is
// proved for the installed version of its CLI (design, section 8), by two short turns: the right
// model id must work and be reported back, and a made-up one must fail. A CLI that accepted a
// made-up id would quietly run another model.
import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { CliAdapter, RunEvent } from './cli/adapter.ts';
import { ADAPTERS } from './cli/index.ts';
import type { Config, Recipe, Role } from './config.ts';
import type { Paths } from './paths.ts';
import { which } from './process.ts';
import type { Turns } from './runner.ts';
import { sameModel } from './seats.ts';
import type { Key } from './secrets.ts';
import type { Store } from './store.ts';

/** What a version stays known for, before `--version` is asked again. */
const VERSION_MS = 10 * 60_000;
const versions = new Map<string, { version: string | null; at: number }>();
/** The proof turns' file names: never two in the same millisecond. */
let lastId = 0;
const nextId = (): number => (lastId = Math.max(lastId + 1, Date.now()));

/** The first line of `<cli> --version`, or null when the CLI is not there or does not answer. */
export function versionOf(command: string, now = Date.now()): string | null {
  const known = versions.get(command);
  if (known !== undefined && now - known.at < VERSION_MS) return known.version;
  const path = which(command);
  const out = path === null ? null : spawnSync(path, ['--version'], { encoding: 'utf8', timeout: 15_000 });
  const version = out?.status === 0 ? `${out.stdout}`.trim().split('\n')[0]!.trim() || null : null;
  versions.set(command, { version, at: now });
  return version;
}

export function forgetVersions(): void {
  versions.clear();
}

/** Null when the lab may be used; else why not, and what to run. */
export function unproved(store: Store, entity: string, lab: string, recipe: Recipe): string | null {
  const adapter = ADAPTERS[recipe.cli];
  if (adapter === undefined) return `TeamCLI has no adapter for ${recipe.cli}`;
  const version = versionOf(adapter.command);
  if (version === null) return `${adapter.command} is not on this machine, or does not answer --version`;
  const proof = store.proof(entity, lab);
  if (proof === null) return `${lab} is not proved yet. Run: team doctor --recipes`;
  if (proof.version !== version || proof.model !== recipe.model) {
    return `${lab} was proved for ${proof.cli} ${proof.version} with ${proof.model}, and here is ${version} with ${recipe.model}. Run: team doctor --recipes`;
  }
  return null;
}

export interface Proved {
  lab: string;
  ok: boolean;
  /** What was found: the version and the model reported, or why the proof failed. */
  detail: string;
}

const ROLE: Role = { name: 'doctor', dir: '/', brief: '', read: [], write: [], run: [], deny: [], extra: {}, ssh: false };

/**
 * Two short turns in a folder of their own. They are not seats' turns: they go in no log, and
 * nothing is sent. Only the outcome and the model reported are kept.
 */
export async function proveRecipe(options: {
  entity: string; lab: string; recipe: Recipe; store: Store; turns: Turns; paths: Paths; key?: Key;
}): Promise<Proved> {
  const { entity, lab, recipe, store, turns, paths } = options;
  const adapter = ADAPTERS[recipe.cli];
  if (adapter === undefined) return { lab, ok: false, detail: `TeamCLI has no adapter for ${recipe.cli}` };
  forgetVersions();
  const version = versionOf(adapter.command);
  if (version === null) return { lab, ok: false, detail: `${adapter.command} is not on this machine` };
  if (options.key !== undefined && !options.key.ok) return { lab, ok: false, detail: options.key.reason };
  const folder = join(paths.home, 'doctor', lab);
  mkdirSync(folder, { recursive: true, mode: 0o700 });

  const right = await turn(adapter, recipe, recipe.model);
  if (right.outcome !== 'done') {
    store.clearProof(entity, lab);
    return { lab, ok: false, detail: `${recipe.model} did not answer (${right.outcome}): ${right.text.split('\n')[0]!.slice(0, 200)}` };
  }
  if (right.model !== null && !sameModel(recipe.model, right.model)) {
    store.clearProof(entity, lab);
    return { lab, ok: false, detail: `asked for ${recipe.model}, and ${right.model} answered` };
  }
  const madeUp = `${recipe.model}-team-proof-${crypto.randomUUID().slice(0, 8)}`;
  const wrong = await turn(adapter, recipe, madeUp);
  if (wrong.outcome === 'done') {
    store.clearProof(entity, lab);
    return { lab, ok: false, detail: `a made-up model id (${madeUp}) answered: the CLI falls back to another model, so this recipe cannot be trusted` };
  }
  store.setProof({ entity, lab, cli: recipe.cli, version, model: recipe.model, reported: right.model === null ? 0 : 1 });
  return {
    lab, ok: true,
    detail: `${adapter.command} ${version}; ${right.model === null ? `it reports no model, so only the made-up id's refusal proves it` : `${right.model} reported`}`,
  };

  async function turn(cli: CliAdapter, base: Recipe, model: string): Promise<{ outcome: string; text: string; model: string | null }> {
    let reported: string | null = null;
    const run = turns.begin(
      { id: nextId(), team: '.doctor', seat: lab, mark: crypto.randomUUID(), input: 'Reply with the word ok.' },
      cli,
      {
        recipe: { ...base, model }, role: ROLE, bypass: false, cwd: folder, read: [folder], write: [folder], socket: paths.socket,
        conversation: { id: crypto.randomUUID(), resume: false }, ...(options.key?.ok ? { key: options.key.value } : {}),
      },
      (event: RunEvent) => {
        if (event.type === 'started' && event.model !== null) reported = event.model;
      },
    );
    const timer = setTimeout(() => run.interrupt(), 120_000);
    const ended = await run.ended.finally(() => clearTimeout(timer));
    return { outcome: ended.outcome, text: ended.text, model: reported };
  }
}

export interface Finding {
  check: string;
  state: 'ok' | 'warn' | 'fail';
  detail: string;
}

/** The machine, the CLIs of the entity's recipes, the recipes' proofs, and TalkyAI. */
export async function examine(options: { config: Config; store: Store; entity: string; hub: () => Promise<boolean> }): Promise<Finding[]> {
  const { config, store, entity } = options;
  const found: Finding[] = [{ check: 'bun', state: 'ok', detail: Bun.version }];
  const tmux = which('tmux');
  found.push({ check: 'tmux', state: tmux ? 'ok' : 'warn', detail: tmux ? versionOrPath('tmux', ['-V']) : 'not found: terminal seats cannot run' });
  const talky = which('talky');
  if (talky === null) found.push({ check: 'TalkyAI', state: 'warn', detail: 'not found: messages stay on this machine' });
  else found.push({ check: 'TalkyAI', state: await options.hub() ? 'ok' : 'warn', detail: await options.hub() ? 'its hub runs' : 'installed, but its hub does not run' });
  const clis = new Set<string>();
  for (const lab of config.labs(entity)) {
    let recipe: Recipe;
    try {
      recipe = config.recipe(entity, lab);
    } catch (error) {
      found.push({ check: `lab ${lab}`, state: 'fail', detail: (error as Error).message });
      continue;
    }
    const adapter = ADAPTERS[recipe.cli];
    if (adapter !== undefined && !clis.has(adapter.command)) {
      clis.add(adapter.command);
      const version = versionOf(adapter.command);
      found.push({ check: `cli ${adapter.command}`, state: version ? 'ok' : 'warn', detail: version ?? 'not found, or it does not answer --version' });
    }
    const why = unproved(store, entity, lab, recipe);
    const proof = store.proof(entity, lab);
    found.push({
      check: `lab ${lab}`, state: why === null ? 'ok' : 'warn',
      detail: why ?? `${recipe.model}, proved ${new Date(proof!.at).toISOString().slice(0, 10)}${proof!.reported ? '' : ' (its CLI reports no model)'}`,
    });
  }
  return found;
}

function versionOrPath(command: string, args: string[]): string {
  const out = spawnSync(command, args, { encoding: 'utf8', timeout: 5000 });
  return `${out.stdout ?? ''}`.trim() || command;
}
