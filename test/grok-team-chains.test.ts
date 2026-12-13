import { describe, expect, test } from 'bun:test';
import { shippedLauncher } from '../src/launchers/shipped.ts';
import { profileFor, unattendedOptions } from '../src/profiles/profile.ts';

describe('Grok team command chains: allow echo/true builtins and single-command standing rule', () => {
  test('read-only shipped grok-build launcher allows Bash(team *), Bash(echo *), Bash(true) and keeps non-git denials plus explicit push denials', () => {
    const def = shippedLauncher('grok-build', { role: 'tester', version: '4.7' });
    expect(def).not.toBeNull();
    const argv = def!.argv ?? [];
    const allows: string[] = [];
    const denies: string[] = [];
    for (let i = 0; i < argv.length; i++) {
      if (argv[i] === '--allow' && argv[i + 1] !== undefined) allows.push(argv[i + 1]!);
      if (argv[i] === '--deny' && argv[i + 1] !== undefined) denies.push(argv[i + 1]!);
    }
    expect(allows).toContain('Read');
    expect(allows).toContain('Bash(team *)');
    expect(allows).toContain('Bash(echo *)');
    expect(allows).toContain('Bash(true)');
    expect(denies).toEqual(['Write', 'Edit', 'Bash(bun *)', 'Bash(git push*)', 'Bash(git -* push*)', 'Bash(*/git push*)', 'Bash(*/git -* push*)']);
    expect(allows).not.toContain('Bash(git *)');
  });

  test('unattendedOptions appends Bash(echo *) and Bash(true) to stored Grok lines with Bash(team *)', () => {
    const grok = profileFor('grok')!;
    const stored = 'grok --model grok-4.7 --no-subagents --permission-mode dontAsk --allow "Read" --allow "Bash(team *)" --deny "Write" --deny "Edit" --deny "Bash(git *)" --deny "Bash(bun *)"';
    const opts = unattendedOptions(grok, stored);
    expect(opts).toEqual(['--trust', '--allow', 'Bash(echo *)', '--allow', 'Bash(true)']);

    // Already present -> not duplicated
    const already = `${stored} --allow "Bash(echo *)" --allow "Bash(true)"`;
    expect(unattendedOptions(grok, already)).toEqual(['--trust']);

    // --always-approve seat -> not widened with extra allow flags
    const always = 'grok --model grok-4.7 --always-approve --allow "Bash(team *)"';
    expect(unattendedOptions(grok, always)).toEqual(['--trust']);

    // Non-team-scoped read-only line -> not widened
    const readOnlyNoTeam = 'grok --model grok-4.7 --permission-mode dontAsk --allow "Read"';
    expect(unattendedOptions(grok, readOnlyNoTeam)).toEqual(['--trust']);
  });

  test('grok profile carries standing rule advising one team command per shell call', () => {
    const grok = profileFor('grok')!;
    expect(grok.standingRules.some((r) => r.includes('one `team` command per shell call'))).toBe(true);
  });
});
