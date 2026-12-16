export const DEFAULT_COMMIT_TEMPLATE = 'Agent: {display} · {role}';
export const DEFAULT_PR_TEMPLATE = '**Agent:** {display} · {role}';

// Added to every file's `identity.forbidden`, never replaced by it.
export const DEFAULT_FORBIDDEN: string[] = ['^Claude-Session:', 'https?://claude\\.ai/code/session'];

export type Signer = { display: string; model: string; version: string; role: string; effort?: string };

/** One definition for generated instructions and accepted ledger signatures. Effort is launch
 * metadata unless the template explicitly names it. A ledger entry that records effort also
 * retains the old automatically expanded form, so historical commits need no rewrite. */
export function signatureForms(template: string, seat: Signer): { current: string; historical: string[] } {
  const fill = (pattern: string): string => {
    if (!seat.effort) pattern = pattern.replace(/ · \{effort\}|\{effort\} · /g, '');
    return pattern.replace(/\{(display|model|version|effort|role)\}/g, (_, name: keyof Signer) => seat[name] ?? '');
  };
  const current = fill(template);
  const old = !template.includes('{effort}') && seat.effort
    ? fill(template.replace('{role}', '{effort} · {role}')) : current;
  return { current, historical: old === current ? [] : [old] };
}

export function renderSignature(template: string, seat: Signer): string {
  return signatureForms(template, seat).current;
}

// Only listed public identities. CLI names do not identify the model's vendor: a Claude
// Code seat using another provider must not get Anthropic's trailer.
// https://code.claude.com/docs/en/settings-reference#attributioncommit
// https://github.com/openai/codex/blob/e4a3612/codex-rs/core/src/commit_attribution.rs
// https://openreview.net/pdf?id=qDJ2v0ky6A
// https://github.com/google-gemini/gemini-cli/discussions/11447
const CO_AUTHORS: Readonly<Record<string, { name: string; email: string }>> = {
  anthropic: { name: 'Claude', email: 'noreply@anthropic.com' },
  openai: { name: 'Codex', email: 'noreply@openai.com' },
  cursor: { name: 'Cursor Agent', email: 'cursoragent@cursor.com' },
  google: { name: 'gemini-code-assist[bot]', email: '176961590+gemini-code-assist[bot]@users.noreply.github.com' },
};

export function vendorCoAuthor(vendor: string): string | null {
  const author = Object.hasOwn(CO_AUTHORS, vendor) ? CO_AUTHORS[vendor] : undefined;
  return author === undefined ? null : `Co-authored-by: ${author.name} <${author.email}>`;
}

/** Exact public vendor co-author trailers, derived from CO_AUTHORS as the single shared source
 *  for seat rules, `team signature`, and commit/PR forbidden-pattern checks. */
export const VENDOR_CO_AUTHORS: readonly string[] = Object.values(CO_AUTHORS).map(
  (author) => `Co-authored-by: ${author.name} <${author.email}>`,
);
export const VENDOR_CO_AUTHOR_SET: ReadonlySet<string> = new Set(VENDOR_CO_AUTHORS);

/** The command and rules share one rendering from the current seat record. */
export function seatSignatures(
  signature: { commits: { template: string }; pullRequests: { template: string } },
  seat: Signer & { vendor: string },
): { commit: string; pullRequest: string; coAuthor: string | null } {
  return {
    commit: renderSignature(signature.commits.template, seat),
    pullRequest: renderSignature(signature.pullRequests.template, seat),
    coAuthor: vendorCoAuthor(seat.vendor),
  };
}

// What a template must hold to name a model, its version and a role.
export function templateProblem(template: string): string | null {
  if (!template.includes('{role}')) return 'the template must contain {role}';
  if (!template.includes('{display}') && !(template.includes('{model}') && template.includes('{version}'))) {
    return 'the template must contain {display}, or both {model} and {version}';
  }
  const unknown = template.match(/\{[^}]*\}/g)?.find((p) => !/^\{(display|model|version|effort|role)\}$/.test(p));
  return unknown ? `unknown placeholder ${unknown}` : null;
}

// git reads a line as a trailer only when it is "<token>: <value>", the token without spaces.
export function isTrailerTemplate(template: string): boolean {
  const line = renderSignature(template, { display: 'Model 1', model: 'Model', version: '1', role: 'role' });
  return /^[A-Za-z0-9-]+: \S/.test(line);
}

// The version as a token of the display: no letter, digit or dot directly before or after it.
export function hasVersionToken(display: string, version: string): boolean {
  let from = 0;
  for (;;) {
    const at = display.indexOf(version, from);
    if (at < 0) return false;
    const before = display[at - 1] ?? '';
    const after = display[at + version.length] ?? '';
    if (!/[\p{L}\p{N}.]/u.test(before) && !/[\p{L}\p{N}.]/u.test(after)) return true;
    from = at + 1;
  }
}
