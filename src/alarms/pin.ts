// Public machine-key pins shared by alarm import and recipient-side delivery verification.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { machineConfigDir } from '../daemon/paths.ts';
import { mkdirSync, renameSync, writeFileSync } from '../host/guarded-fs.ts';

export type AlarmPin = { public_key: string; pinned_at: string; owner_signed: false };

function pinPath(home: string, node: string): string {
  if (!/^[a-z0-9][a-z0-9-]{0,40}$/.test(node)) throw new Error('not a machine name');
  return join(machineConfigDir(home), 'alarm-pins', `${node}.json`);
}

export function readAlarmPin(home: string, node: string): AlarmPin | null {
  try {
    const parsed = JSON.parse(readFileSync(pinPath(home, node), 'utf8')) as Partial<AlarmPin>;
    return typeof parsed.public_key === 'string' && typeof parsed.pinned_at === 'string'
      ? { public_key: parsed.public_key, pinned_at: parsed.pinned_at, owner_signed: false } : null;
  } catch { return null; }
}

export function writeAlarmPin(home: string, node: string, pin: AlarmPin): boolean {
  try {
    const path = pinPath(home, node);
    mkdirSync(join(machineConfigDir(home), 'alarm-pins'), { recursive: true, mode: 0o700 });
    writeFileSync(`${path}.tmp`, `${JSON.stringify(pin, null, 2)}\n`, { mode: 0o600 });
    renameSync(`${path}.tmp`, path);
    return true;
  } catch { return false; }
}
