import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { presetRecipe } from '../src/swap/preset.ts';
import { readBackOf } from '../src/commands/restart.ts';
import type { Seat, TeamFile } from '../src/file/types.ts';

function sampleSeat(overrides: Partial<Seat> = {}): Seat {
  return {
    name: 's-kimi',
    label: 's-kimi',
    role: 'builder',
    cli: 'claude-code',
    vendor: 'moonshot',
    model: 'Kimi K3',
    version: '3',
    display: 'Kimi K3 3',
    launch: 'claude',
    cwd: '/tmp/seat-kimi',
    mode: 'worktree',
    ...overrides,
  } as unknown as Seat;
}

describe('agy preset swap with seat worktree cwd and kimi K3 read-back', () => {
  test('presetRecipe resolves an antigravity preset against seat worktree cwd instead of team root', () => {
    const base = mkdtempSync(join(tmpdir(), 'swap-agy-kimi-'));
    try {
      const teamRoot = join(base, 'repo');
      const seatCwd = join(base, 'seats', 's-agy');
      const launchersDir = join(teamRoot, '.agents', 'launchers');
      mkdirSync(launchersDir, { recursive: true });
      mkdirSync(seatCwd, { recursive: true });

      writeFileSync(
        join(launchersDir, 'agy-neon.yaml'),
        [
          'format: 1',
          'name: agy-neon',
          'kind: preset',
          'harness: antigravity',
          'writable_folders:',
          '  - path: "{root}"',
          'seat:',
          '  vendor: google',
          '  model: Gemini Neon',
          '  version: "4"',
          '  display: Gemini Neon 4',
        ].join('\n') + '\n',
      );

      writeFileSync(
        join(launchersDir, 'agy-bad.yaml'),
        [
          'format: 1',
          'name: agy-bad',
          'kind: preset',
          'harness: antigravity',
          'writable_folders:',
          '  - path: "{root}"',
          '  - path: "{team-home}"',
          'seat:',
          '  vendor: google',
          '  model: Gemini Neon',
          '  version: "4"',
          '  display: Gemini Neon 4',
        ].join('\n') + '\n',
      );

      const team = {
        project: 'demo',
        session: 'demo',
        orchestrator: 'lead',
        seats: [],
      } as unknown as TeamFile;

      const ok = presetRecipe('agy-neon', team, teamRoot, seatCwd);
      expect('why' in ok).toBe(false);
      if (!('why' in ok)) {
        expect(ok.cli).toBe('antigravity');
        expect(ok.model).toBe('Gemini Neon');
      }

      const bad = presetRecipe('agy-bad', team, teamRoot, seatCwd);
      expect('why' in bad).toBe(true);
      if ('why' in bad) {
        expect(bad.why).toContain('cannot map');
      }
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('readBackOf matches Kimi K3 on status line and welcome banner, and still flags K2.5 mismatch', () => {
    const statusScreen = [
      '────────────────────────────────────────────────────────────',
      '❯ ',
      '────────────────────────────────────────────────────────────',
      '  ~/repo · k3-256k · L: 0% (1h)',
      '  ⏵⏵ bypass permissions on (shift+tab to cycle)',
    ].join('\n');

    const bannerScreen = [
      ' ▐▛███▛█   Claude Code v2.1.319',
      '▝▜██████▀  k3-256k · API Usage Billing',
      '  ▘▘ ▝▝    ~/repo',
    ].join('\n');

    const oldBannerScreen = [
      ' ▐▛███▛█   Claude Code v2.1.319',
      '▝▜██████▀  kimi-k2.5 · API Usage Billing',
      '  ▘▘ ▝▝    ~/repo',
    ].join('\n');

    // Status-only screen (no banner) on a foreign Claude Code model stays unread (not mismatch)
    expect(readBackOf(sampleSeat(), statusScreen)).toEqual({ kind: 'unread' });

    // Shipped claude-code seat (no --model or ANTHROPIC_MODEL on launch string) with K3 banner
    expect(readBackOf(sampleSeat(), bannerScreen)).toEqual({ kind: 'match', model: 'k3-256k' });

    // Env-prefixed launch line with ANTHROPIC_MODEL=k3-256k
    expect(
      readBackOf(sampleSeat({ launch: 'ANTHROPIC_MODEL=k3-256k claude' }), bannerScreen),
    ).toEqual({ kind: 'match', model: 'k3-256k' });

    // Wrapper / shipped launch with no explicit --model or ANTHROPIC_MODEL in launch string
    expect(
      readBackOf(sampleSeat({ launch: 'kimi-wrapper' }), bannerScreen),
    ).toEqual({ kind: 'match', model: 'k3-256k' });

    // Explicit --model kimi-k3 or ANTHROPIC_MODEL=kimi-k3 with banner k3-256k
    expect(
      readBackOf(sampleSeat({ launch: 'claude --model kimi-k3' }), bannerScreen),
    ).toEqual({ kind: 'match', model: 'k3-256k' });

    // Seat declaring model: 'Kimi', version: 'K3' with banner k3-256k
    expect(
      readBackOf(sampleSeat({ model: 'Kimi', version: 'K3', launch: 'claude' }), bannerScreen),
    ).toEqual({ kind: 'match', model: 'k3-256k' });

    // Seat declaring model: 'Kimi', version: '3' ("Kimi 3") with banner k3-256k and k3
    const k3BareBanner = [
      ' ▐▛███▛█   Claude Code v2.1.319',
      '▝▜██████▀  k3 · API Usage Billing',
      '  ▘▘ ▝▝    ~/repo',
    ].join('\n');
    expect(
      readBackOf(sampleSeat({ model: 'Kimi', version: '3', launch: 'claude' }), bannerScreen),
    ).toEqual({ kind: 'match', model: 'k3-256k' });
    expect(
      readBackOf(sampleSeat({ model: 'Kimi', version: '3', launch: 'claude' }), k3BareBanner),
    ).toEqual({ kind: 'match', model: 'k3' });

    // Mismatch when Kimi 3 sees k2.5-256k or Kimi 2.5 sees k3-256k
    const k25Banner = [
      ' ▐▛███▛█   Claude Code v2.1.319',
      '▝▜██████▀  k2.5-256k · API Usage Billing',
      '  ▘▘ ▝▝    ~/repo',
    ].join('\n');
    expect(readBackOf(sampleSeat({ model: 'Kimi', version: '3', launch: 'claude' }), k25Banner).kind).toBe('mismatch');
    expect(readBackOf(sampleSeat({ model: 'Kimi', version: '2.5', launch: 'claude' }), bannerScreen).kind).toBe('mismatch');

    // Mismatch when screen still shows K2.5 while seat declares Kimi K3
    const mismatch = readBackOf(sampleSeat({ launch: 'kimi-wrapper' }), oldBannerScreen);
    expect(mismatch.kind).toBe('mismatch');
    if (mismatch.kind === 'mismatch') {
      expect(mismatch.expected).toBe('Kimi K3');
      expect(mismatch.shown).toBe('kimi-k2.5');
    }
  });
});
