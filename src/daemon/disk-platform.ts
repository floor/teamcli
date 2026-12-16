// Platform adapter for the account's home trash. Never mount-wide/user-id trash.
import { join } from 'node:path';
export function userTrashRoot(home: string, platform: NodeJS.Platform = process.platform): string | null {
  return platform === 'linux' ? join(home, '.local', 'share', 'Trash') : null;
}
