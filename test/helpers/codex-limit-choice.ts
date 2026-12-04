export function codexChoiceFrame(selection: number): string {
  const marker = (row: number): string => selection === row ? '› ' : '  ';
  return `Approaching rate limits
Switch to gpt-6-luna for lower credit usage?

${marker(1)}1. Switch to gpt-6-luna                   Fast and affordable model for easier tasks.
${marker(2)}2. Keep current model
${marker(3)}3. Keep current model (never show again)  Hide future rate limit reminders about switching models

  enter select · esc back
`;
}
