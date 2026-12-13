const RETIRED_AGY_MODELS = [
  { label: 'Gemini 4 Argon', model: 'gemini argon', version: '4', ids: /^(?:gemini-4-argon|gemini-argon-4)(?:-(low|medium|high|xhigh))?$/i, replacement: 'gemini-4-neon' },
  { label: 'Gemini 3.8 Flash', model: 'gemini flash', version: '3.8', ids: /^(?:gemini-3\.8-flash|gemini-flash-3\.8)(?:-(low|medium|high|xhigh))?$/i, replacement: null },
] as const;

export function retiredModelId(cli: string, id: string): { label: string; replacement: string | null } | null {
  if (cli !== 'antigravity') return null;
  for (const model of RETIRED_AGY_MODELS) {
    const match = model.ids.exec(id);
    if (match !== null) {
      return {
        label: model.label,
        replacement: model.replacement === null || match[1] === undefined ? null : `${model.replacement}-${match[1].toLowerCase()}`,
      };
    }
  }
  return null;
}

export function retiredModelReplacement(cli: string, id: string): string | null {
  if (cli !== 'antigravity') return null;
  for (const model of RETIRED_AGY_MODELS) {
    if (model.ids.test(id)) return model.replacement;
  }
  return null;
}

export function retiredModelDeclaration(cli: string, model: string, version: string): string | null {
  if (cli !== 'antigravity') return null;
  const name = model.toLowerCase().trim().replace(/\s+/g, ' ');
  return RETIRED_AGY_MODELS.find((entry) => entry.model === name && entry.version === version)?.label ?? null;
}
