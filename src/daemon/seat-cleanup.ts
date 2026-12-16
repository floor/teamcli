import type { Agent } from '../registry/agents.ts';
import type { SeatState } from '../state.ts';
export type SeatCleanupInput = { home: string; root: string; session: string; seat: string; agent: Agent; state: SeatState };
export type SeatCleanupTicket = { id: string; slot: string; root: string; session: string; seat: string; agent: string; handle: string; pane: string; conversation?: string; cli: number[]; births: number[]; dev: number; ino: number };
export function queueSeatScratchEnd(_input: SeatCleanupInput): SeatCleanupTicket | null { return null; }
export function createSeatCleanup(_input: { home: string; verify?: (ticket: SeatCleanupTicket) => boolean }) { return { async pass() { return { detached: 0, removed: 0 }; }, async close() {} }; }
