// The effort words each CLI takes. A CLI that is not listed cannot be run by this version.
// Ported from 0.5's profiles/efforts.ts, read again from each CLI on 2026-12-17.
export const EFFORTS: Readonly<Record<string, readonly string[]>> = {
  claude: ['low', 'medium', 'high', 'xhigh', 'max'], // --help, 2.1.352
  codex: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], // its configuration reference; each model takes some of them
  agy: ['none', 'low', 'medium', 'high', 'xhigh', 'max'], // --help, 1.6.0
  grok: ['low', 'medium', 'high'], // its help lists none: `low` ran, the other two are not tried
  vibe: ['off', 'low', 'medium', 'high', 'xhigh', 'max'], // --help, 3.1.4
};
