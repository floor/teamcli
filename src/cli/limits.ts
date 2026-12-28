// The words of a usage limit, shared by every adapter. A CLI whose limit nobody has seen yet is
// still recognised when its error uses one of them. Ported from 0.5's quota/token-fallback.ts,
// with the sentences recorded since.
const LIMIT = [
  /\b429\b/,
  /\bquota\b/i,
  /\b(usage|rate|weekly|daily|monthly|session)[ -]limit/i,
  /\bout of (usage|credits|tokens)\b/i,
  /resource[ _]?(has been )?exhausted/i,
];

// A fault of the model or the launch. 0.5 once read it as a limit, and told the lead to wait for a
// reset that would never repair it.
const MODEL = /issue with the selected model/i;

export function isLimit(text: string): boolean {
  return !MODEL.test(text) && LIMIT.some((phrase) => phrase.test(text));
}
