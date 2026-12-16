export type PurgeReport = { visited: number; removed: number; entries: number; pending: boolean; refused: string[] };
export type PurgeOptions = { home: string; platform?: NodeJS.Platform; now?: () => Date; limit?: number; budgetMs?: number; uid?: () => number | undefined; beforeRemove?: () => void };
export function createTrashPurge(_input: PurgeOptions) {
  return { async pass(): Promise<PurgeReport> { return { visited: 0, removed: 0, entries: 0, pending: false, refused: [] }; }, close() {} };
}
