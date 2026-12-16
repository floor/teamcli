export type FolderSize = { path: string; bytes: number; partial: boolean };
export type SizeScan = { folders: FolderSize[]; visited: number; partial: boolean };
export async function scanOwnedFolderSizes(_input: { home: string; roots: string[]; limit?: number; depth?: number; deadline?: number }): Promise<SizeScan> { return { folders: [], visited: 0, partial: false }; }
export function createDiskPressure(_input: { home: string; volumes: () => Promise<Array<{ id: string; used: number; roots: string[] }>>; notify: (notice: { id: string; text: string }) => Promise<boolean> }) {
  return { async pass() { return { sent: 0, failed: 0 }; } };
}
