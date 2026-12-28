// Maps a recipe's model name to the lab that makes the model, independently of the recipe name
// or the CLI running it. Returns null when the model is unknown or ambiguous.

const FAMILY_PREFIXES: readonly (readonly [prefix: string, lab: string])[] = [
  ['gpt', 'openai'],
  ['claude', 'anthropic'],
  ['gemini', 'google'],
  ['grok', 'xai'],
  ['deepseek', 'deepseek'],
  ['glm', 'zhipu'],
  ['kimi', 'moonshot'],
  ['mistral', 'mistral'],
  ['devstral', 'mistral'],
  ['codestral', 'mistral'],
];

const EXACT_MODELS: ReadonlyMap<string, string> = new Map([
  ['k3-256k', 'moonshot'],
]);

const EXACT_PATTERNS = [...EXACT_MODELS].map(([name, lab]) => [
  new RegExp(`(?:^|[^a-z0-9])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$|[^a-z0-9])`),
  lab,
] as const);

const PROVIDER_LABS: ReadonlyMap<string, string> = new Map([
  ['openai', 'openai'],
  ['anthropic', 'anthropic'],
  ['google', 'google'],
  ['xai', 'xai'],
  ['x-ai', 'xai'],
  ['deepseek', 'deepseek'],
  ['zhipu', 'zhipu'],
  ['zhipuai', 'zhipu'],
  ['zai', 'zhipu'],
  ['z-ai', 'zhipu'],
  ['z.ai', 'zhipu'],
  ['moonshot', 'moonshot'],
  ['moonshotai', 'moonshot'],
  ['mistral', 'mistral'],
  ['mistralai', 'mistral'],
]);

function familyOf(value: string): string | null {
  for (const [prefix, lab] of FAMILY_PREFIXES) {
    if (value.startsWith(prefix) && !/[a-z]/.test(value.charAt(prefix.length))) return lab;
  }
  return null;
}

function segmentLabs(segment: string): Set<string> {
  const found = new Set<string>();
  const direct = PROVIDER_LABS.get(segment);
  if (direct !== undefined) found.add(direct);
  for (const [pattern, lab] of EXACT_PATTERNS) {
    if (pattern.test(segment)) found.add(lab);
  }
  for (const token of segment.split(/[^a-z0-9]+/)) {
    if (token === '') continue;
    const provider = PROVIDER_LABS.get(token);
    if (provider !== undefined) found.add(provider);
    const family = familyOf(token);
    if (family !== null) found.add(family);
  }
  return found;
}

/** The model maker's lab for a model identifier, or `null` when unknown or ambiguous. */
export function modelLabOf(model: string): string | null {
  const raw = model.trim().toLowerCase();
  if (raw === '' || raw === '?') return null;

  const segments = raw.split('/');
  if (segments.some((segment) => segment === '')) return null;
  const leaf = segments.at(-1)!;
  const base = leaf.replace(/\[[^\]]*\]$/, '');

  const primary = EXACT_MODELS.get(leaf) ?? familyOf(base);
  if (primary === null) return null;

  const labs = new Set<string>([primary]);
  for (const segment of segments) {
    for (const lab of segmentLabs(segment)) labs.add(lab);
  }
  return labs.size === 1 ? primary : null;
}
