import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OWNER_SEAT_HELPER_NAME, ownerSeatHelperPath } from '../src/client/owner-seat.ts';

describe('the owner-seat helper is found as TeamCLI', () => {
  const homes: string[] = [];
  afterAll(() => { for (const home of homes) rmSync(home, { recursive: true, force: true }); });
  const home = (files: string[]): string => {
    const dir = mkdtempSync(join(tmpdir(), 'owner-seat-name-'));
    homes.push(dir);
    const seat = join(dir, '.config', 'team-owner-seat');
    mkdirSync(seat, { recursive: true });
    for (const file of files) writeFileSync(join(seat, file), '');
    return dir;
  };

  test('the Touch ID dialog names the program, so the helper is installed as TeamCLI', () => {
    expect(OWNER_SEAT_HELPER_NAME).toBe('TeamCLI');
  });

  test('a TeamCLI helper is used when present, even beside the old name', () => {
    const dir = home(['TeamCLI', 'owner-seat-keystore']);
    expect(ownerSeatHelperPath(dir)).toBe(join(dir, '.config', 'team-owner-seat', 'TeamCLI'));
  });

  test('an older install that only has the old name keeps signing', () => {
    const dir = home(['owner-seat-keystore']);
    expect(ownerSeatHelperPath(dir)).toBe(join(dir, '.config', 'team-owner-seat', 'owner-seat-keystore'));
  });

  test('with neither, the path names TeamCLI, where the build installs it', () => {
    const dir = home([]);
    expect(ownerSeatHelperPath(dir)).toBe(join(dir, '.config', 'team-owner-seat', 'TeamCLI'));
  });
});
