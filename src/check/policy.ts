// Public checking needs identity rules and signer history, not a runnable team.
import { readFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { Check } from '../file/check.ts';
import { readIdentity } from '../file/sections/identity.ts';
import { hasVersionToken } from '../file/signature.ts';
import { renderings } from './signature.ts';
import type { Problem } from '../file/types.ts';
import { parseYaml, YamlError, type YamlEntry, type YamlNode } from '../yaml.ts';
import { mergeLedger } from '../store/store.ts';
import type { CheckConfig, SeatIdentity } from './config.ts';

export const POLICY_KIND = 'check-policy';
export const POLICY_FILE = '.github/policy.yaml';

type PolicyResult =
  | { ok: true; config: CheckConfig; project: string; root: string; warnings: Problem[] }
  | { ok: false; errors: Problem[]; path: string };

/** Null means an explicitly named legacy team document, handled by its existing reader.
 * A policy marker or conventional policy filename always takes this dedicated validator,
 * including malformed documents: a broken policy never falls back to team defaults. */
export function readPolicyFile(cwd: string, file: string): PolicyResult | null {
  const path = resolve(cwd, file);
  const conventional = basename(path) === 'policy.yaml';
  let node: YamlNode;
  try {
    node = parseYaml(readFileSync(path, 'utf8'));
  } catch (error) {
    if (!conventional) return null;
    return { ok: false, path, errors: [{
      line: error instanceof YamlError ? error.line : 0,
      message: error instanceof YamlError ? error.message : `the policy file at ${path} could not be read`,
    }] };
  }
  const marked = node.kind === 'map' && node.entries.some((entry) => entry.key === 'kind');
  if (!conventional && !marked) return null;

  const check = new Check();
  if (node.kind !== 'map') check.fail(node.line, 'policy must be a map of fields');
  const top = check.fields(node, 'policy', ['kind', 'project', 'visibility', 'identity', 'signers']);
  if (check.required(top.get('kind'), 'kind', node.line) !== POLICY_KIND) {
    check.fail(top.get('kind')?.line ?? node.line, `kind must be ${POLICY_KIND}`);
  }
  const project = check.required(top.get('project'), 'project', node.line);
  const visibility = check.oneOf(top.get('visibility'), 'visibility', ['public', 'private']);
  if (!top.has('visibility')) check.fail(node.line, 'visibility is required');
  if (!top.has('identity')) check.fail(node.line, 'identity is required');
  // Only the identity section's pure field validation is shared. No TeamFile is built or
  // validated, and no workspace, launch command, trust, registry or owner setting is needed.
  // The co-author exception field belongs to standalone check policies alone: it is read
  // here, never by the shared team-file identity, so team records and their frozen
  // canonical bytes never change because of it.
  const identity = readIdentity(top.get('identity'), check, { extraFields: ['coauthor_exceptions'] });
  const identityNode = top.get('identity')?.value;
  const coauthorExceptionsEntry = identityNode?.kind === 'map'
    ? identityNode.entries.find((entry) => entry.key === 'coauthor_exceptions')
    : undefined;
  const coauthorExceptions = readCoauthorExceptions(coauthorExceptionsEntry, check);
  const signers: SeatIdentity[] = [];
  const entries = top.get('signers')?.value;
  if (entries?.kind !== 'seq' || entries.items.length === 0) {
    check.fail(entries?.line ?? node.line, 'signers must be a nonempty list');
  } else {
    for (const item of entries.items) {
      if (item.kind !== 'map') check.fail(item.line, 'each signer must be a map of fields');
      const fields = check.fields(item, 'signer', ['display', 'role', 'model', 'version']);
      const display = check.required(fields.get('display'), 'signer.display', item.line);
      const role = check.required(fields.get('role'), 'signer.role', item.line);
      const model = check.required(fields.get('model'), 'signer.model', item.line);
      const version = check.required(fields.get('version'), 'signer.version', item.line);
      if (display && version && !hasVersionToken(display, version)) {
        check.fail(fields.get('display')!.line, 'signer.display must contain its version as a token');
      }
      if (display && role && model && version) signers.push({ display, role, model, version });
    }
  }
  if (check.problems.length || project === undefined) return { ok: false, path, errors: check.problems };
  // A co-author exception pairs an exact forbidden line with an exact signature line, so
  // its signature must be one this policy's own signers render: a pairing nothing admits
  // can never be satisfied and names a typo, not an intention.
  const rendered = renderings(identity.signature.commits.template, signers);
  for (const exception of coauthorExceptions) {
    if (!rendered.has(exception.signature)) {
      check.fail(node.line, `coauthor_exceptions signature ${JSON.stringify(exception.signature)} is not a signature this policy's signers render`);
    }
  }
  if (check.problems.length) return { ok: false, path, errors: check.problems };
  // Preserve the explicit-file store root used before this policy split: the containing folder.
  // This keeps the same local ledger lookup and project-based fallback in loadConfig.
  return { ok: true, project, root: dirname(path), warnings: [], config: {
    public: visibility === 'public',
    commits: {
      template: identity.signature.commits.template,
      position: identity.signature.commits.position,
      exemptMerge: identity.signature.commits.exempt.includes('merge'),
    },
    pullRequests: identity.signature.pullRequests,
    humans: identity.humans,
    since: identity.since ?? undefined,
    forbidden: identity.forbidden,
    forbiddenPublic: identity.forbiddenPublic,
    coauthorExceptions,
    ledger: mergeLedger([], signers),
  } };
}

/** Reads `coauthor_exceptions` from a standalone check policy's identity: exact
 *  whole-line co-authors the policy admits, each paired with the exact signature line it
 *  may appear beside in one final trailer block. The co-author must use the canonical
 *  `Co-authored-by: ` spelling git trailers carry; a signature with newlines or an empty
 *  value cannot pair with anything. Absent or empty means no exceptions. */
function readCoauthorExceptions(entry: YamlEntry | undefined, check: Check): { coauthor: string; signature: string }[] {
  const out: { coauthor: string; signature: string }[] = [];
  if (entry === undefined || entry.value === undefined) return out;
  const node = entry.value;
  if (node.kind !== 'seq') {
    check.fail(node.line, 'identity.coauthor_exceptions must be a list of maps');
    return out;
  }
  for (const item of node.items) {
    if (item.kind !== 'map') {
      check.fail(item.line, 'identity.coauthor_exceptions entries must be maps of coauthor and signature');
      continue;
    }
    const fields = check.fields(item, 'coauthor_exception', ['coauthor', 'signature']);
    const coauthor = check.required(fields.get('coauthor'), 'coauthor_exception.coauthor', item.line);
    const signature = check.required(fields.get('signature'), 'coauthor_exception.signature', item.line);
    if (coauthor !== undefined && (!/^Co-authored-by: \S/.test(coauthor) || /[\r\n]/.test(coauthor))) {
      check.fail(fields.get('coauthor')!.line, 'coauthor_exception.coauthor must be one canonical "Co-authored-by: <value>" line');
    }
    if (signature !== undefined && /[\r\n]/.test(signature)) {
      check.fail(fields.get('signature')!.line, 'coauthor_exception.signature must be one line');
    }
    if (coauthor !== undefined && signature !== undefined) out.push({ coauthor, signature });
  }
  return out;
}
