import type { Seat } from '../file/types.ts';
import { labOfModel } from '../policy/model-rule.ts';
import { explicitSeatModel, profileFor } from '../profiles/profile.ts';
import { retiredModelId } from '../profiles/model-retirements.ts';
import type { ModelCatalogue } from './model-catalogue.ts';

const ASSIGNMENT = /^seats\.([A-Za-z0-9][A-Za-z0-9._-]*)\.(model|version)=(.*)$/;
const EFFORT = /-(low|medium|high|xhigh|max)(?=(?:-fast)?$)/;

export type ModelEdit = { seat: string; model?: string; version?: string };
export type ModelInput = { kind: 'model'; edits: ModelEdit[]; dry: boolean; idle: boolean };

export function modelInput(words: string[], dry: boolean, idle: boolean): ModelInput | string | null {
  if (words[0] !== 'set' || !ASSIGNMENT.test(words[1] ?? '')) return null;
  const seats = new Map<string, ModelEdit>();
  let seat: string | undefined;
  for (const word of words.slice(1)) {
    const [, name, key, value] = ASSIGNMENT.exec(word) ?? (word.startsWith('.version=') ? ['', seat, 'version', word.slice(9)] : []);
    if (name === undefined || /^\d+$/.test(name) || (key !== 'model' && key !== 'version') || !value?.trim()) {
      return 'pass seats.<seat>.model=<display> and seats.<seat>.version=<version> for each seat';
    }
    const edit = seats.get(name) ?? { seat: name };
    if (edit[key] !== undefined) return `${name} names ${key} twice`;
    edit[key] = value.trim();
    seats.set(name, edit);
    seat = name;
  }
  return { kind: 'model', edits: [...seats.values()], dry, idle };
}

/** Display text varies in where it puts the version, e.g. Gemini 4 Neon and Gemini Neon 4. */
function displayMatches(input: string, model: string, version: string): boolean {
  const text = input.trim().replace(/\s+/g, ' ').toLowerCase();
  const space = model.indexOf(' ');
  const withVersion = space < 0 ? `${model} ${version}` : `${model.slice(0, space)} ${version}${model.slice(space)}`;
  return [model, `${model} ${version}`, withVersion].some((word) => word.toLowerCase() === text);
}

/** Argon and Neon are the same class for this migration. Other changes need a known comparison. */
function googleClass(model: string, version: string): number | undefined {
  if (model === 'Gemini Flash') return 0;
  if (version === '4' && model === 'Gemini Hydrogen') return 1;
  if (version === '4' && (model === 'Gemini Argon' || model === 'Gemini Neon')) return 2;
  if (version === '4' && model === 'Gemini Carbon') return 3;
  return undefined;
}

/** Returns the verified model cost class from existing catalogue tier data, or undefined when unverified. */
export function verifiedModelClass(vendor: string, model: string, version: string): number | undefined {
  return vendor === 'google' ? googleClass(model, version) : undefined;
}

export type ModelChange = { line: string; oldId: string; id: string; model: string; version: string; effort?: string };

export function planSeatModel(seat: Seat, edit: ModelEdit, read: ModelCatalogue, owner: boolean): ModelChange | string {
  if (edit.model === undefined || edit.version === undefined) return 'give both the model and version';
  if (seat.launcher !== undefined) return 'its declared launcher chooses the model; the stored launch line cannot be used to change it';
  const profile = profileFor(seat.cli);
  const site = explicitSeatModel(seat.cli, seat.launch);
  if (profile === null || site === null) return 'its launch must spell one literal model ID in the CLI arguments so the account wrapper can be kept';
  const option = profile.modelFlag('', '').option;
  const vendor = profile.vendors.find((entry) => entry.name === seat.vendor);
  const identify = (id: string) => vendor?.models.find((entry) => entry.id === id) ?? profile.modelOf(`${option} ${id}`);
  const before = identify(site.id);
  if (before === null || !displayMatches(`${seat.model} ${seat.version}`, before.model, before.version)) {
    return 'its explicit launch model does not match the seat’s recorded model and version';
  }
  const ids = read(seat);
  if (ids === null) return `the ${seat.vendor} model catalogue for ${seat.cli} could not be read`;
  const requested = /^(.*?)\s*\((low|medium|high|xhigh|max)\)$/i.exec(edit.model);
  const display = requested?.[1] ?? edit.model;
  const level = requested?.[2]?.toLowerCase();
  const matches = [...new Set(ids)].flatMap((id) => {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(id) || retiredModelId(seat.cli, id) !== null) return [];
    const model = identify(id);
    if (model === null || (vendor === undefined && labOfModel(model.model) !== seat.vendor) || model.version !== edit.version) return [];
    if (display !== id && !displayMatches(display, model.model, model.version)) return [];
    const effort = seat.cli === 'cursor' || seat.cli === 'antigravity' ? EFFORT.exec(id)?.[1] : undefined;
    return level === undefined || effort === level ? [{ id, model: model.model, version: model.version, effort }] : [];
  });
  const medium = matches.filter((entry) => entry.effort === 'medium');
  const chosen = matches.length === 1 ? matches[0] : medium.length === 1 ? medium[0] : undefined;
  if (matches.length === 0) return `${seat.vendor} does not list ${edit.model} at version ${edit.version} for ${seat.cli}`;
  if (chosen === undefined) return 'the catalogue lists more than one matching ID; give the exact model ID';
  if (!owner && site.id !== chosen.id) {
    const from = verifiedModelClass(seat.vendor, before.model, before.version);
    const to = verifiedModelClass(seat.vendor, chosen.model, chosen.version);
    if (from === undefined || to === undefined) return 'an unverified model cost class needs the owner';
    if (to > from) return 'a higher model cost class needs the owner';
  }
  const line = site.withId(chosen.id);
  return line === null ? 'the new ID cannot be written in place' : {
    line, oldId: site.id, id: chosen.id, model: chosen.model, version: chosen.version,
    ...(chosen.effort === undefined ? {} : { effort: chosen.effort }),
  };
}
