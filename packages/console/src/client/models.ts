// Readable model names for the agents list. One table, id → name; an id not in
// the table is shown as it is (Claude ids follow one pattern and are read from it).
const MODEL_NAMES: Record<string, string> = {
  "claude-opus-5-5": "Claude Opus 5.5",
  "claude-opus-5-6": "Claude Opus 5.6",
  "claude-sonnet-5-6": "Claude Sonnet 5.6",
  "claude-haiku-5-5": "Claude Haiku 5.5",
  "claude-fable-5-2": "Claude Fable 5.2",
  "gemini-4-neon-high": "Gemini Neon 4 high",
  "gemini-4-neon": "Gemini Neon 4",
  "gpt-6.2-sol": "GPT Sol 6.2",
  "grok-4.7": "Grok 4.7",
  "k3-256k": "Kimi K3",
  "deepseek-flash": "DeepSeek Flash",
};

const CLAUDE_ID = /^claude-(opus|sonnet|haiku|fable)-(\d+)-(\d+)$/;

export function modelName(id: string): string {
  const key = id.trim();
  const known = MODEL_NAMES[key.toLowerCase()];
  if (known) return known;
  const claude = CLAUDE_ID.exec(key.toLowerCase());
  if (claude) return "Claude " + claude[1]![0]!.toUpperCase() + claude[1]!.slice(1) + " " + claude[2] + "." + claude[3];
  return key;
}

/** Maps a CLI model list response to composer menu choices. */
export function modelChoicesFor(list: {
  current: { model: string | null; effort: string | null } | null;
  choices: readonly {
    model: string; modelLab: string | null; cli: string | null; efforts: string[];
    current: boolean; proved: boolean; supported: boolean; reason: string | null;
  }[];
  effortLocked: boolean;
}): { value: string; label: string; description?: string; disabled?: boolean; current?: boolean; efforts?: { value: string; label: string; current?: boolean }[] }[] {
  return list.choices.map(choice => {
    const description = [
      choice.modelLab,
      choice.cli,
      !choice.supported ? choice.reason ?? "not supported" : !choice.proved ? "not proved yet" : null,
    ].filter(Boolean).join(" · ");
    return {
      value: choice.model,
      label: modelName(choice.model),
      ...(description ? { description } : {}),
      ...(choice.supported ? {} : { disabled: true }),
      current: choice.current,
      efforts: list.effortLocked ? [] : choice.efforts.map(effort => ({
        value: effort,
        label: effort,
        current: choice.current && list.current?.effort === effort,
      })),
    };
  });
}

/** "Claude Opus 5.5 high": the readable model name, then the effort unless the name has it. */
export function seatModelLabel(
  seat: { model: string | null; effort?: string },
  options: { capitalizeEffort?: boolean } = {},
): string {
  const raw = seat.effort?.trim() ?? "";
  const effort = options.capitalizeEffort && raw ? raw[0]!.toUpperCase() + raw.slice(1) : raw;
  if (!seat.model) return effort;
  const name = modelName(seat.model);
  if (!effort || name.toLowerCase().endsWith(" " + effort.toLowerCase())) return name;
  return name + " " + effort;
}
