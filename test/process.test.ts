import { describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { ancestors, isAgent, isSameProcess, namesOfArgs, parseStat, processFacts, type ProcessFacts } from '../src/process.ts';

const facts = (pid: number, ppid: number, names: string[]): ProcessFacts => ({ pid, ppid, names, start: '1', terminal: false });

describe('process facts', () => {
  test('this process: its parent, a steady start, its program', () => {
    const own = processFacts(process.pid)!;
    expect(own.ppid).toBe(process.ppid);
    expect(own.start).toBe(processFacts(process.pid)!.start);
    expect(own.names.some((name) => name.includes('bun'))).toBe(true);
  });

  test('a process that ended is not the same process', async () => {
    const child = spawn('/bin/sleep', ['30']);
    const { start } = processFacts(child.pid!)!;
    expect(isSameProcess(child.pid!, start)).toBe(true);
    expect(isSameProcess(process.pid, start)).toBe(false);
    const ended = new Promise((resolve) => child.on('close', resolve));
    child.kill('SIGKILL');
    await ended;
    expect(isSameProcess(child.pid!, start)).toBe(false);
  });

  test('the argument page gives the path and argv[0], and nothing after it', () => {
    const page = new TextEncoder().encode('\x02\0\0\0/opt/x/claude\0\0\0claude\0--secret\0');
    expect(namesOfArgs(page, page.length)).toEqual(['/opt/x/claude', 'claude']);
    expect(namesOfArgs(page, 3)).toEqual([]);
  });

  test('a stat line whose name holds spaces and parentheses', () => {
    const line = '42 (a (b) c) S 7 42 42 34816 42 0 0 0 0 0 0 0 0 0 20 0 1 0 98765 0 0';
    expect(parseStat(line)).toEqual({ ppid: 7, terminal: true, start: '98765', name: 'a (b) c' });
    expect(parseStat('nothing')).toBeNull();
  });

  test('ancestors stop at the top, and a chain with a hole is unknown', () => {
    const table = new Map([[9, facts(9, 5, ['zsh'])], [5, facts(5, 1, ['claude'])]]);
    expect(ancestors(9, (pid) => table.get(pid) ?? null)!.map((f) => f.pid)).toEqual([9, 5]);
    table.delete(5);
    expect(ancestors(9, (pid) => table.get(pid) ?? null)).toBeNull();
  });

  test('an agent is known by its name or by its versioned file', () => {
    expect(isAgent(facts(1, 1, ['/opt/tools/.local/share/claude/versions/2.1.352']))).toBe(true);
    expect(isAgent(facts(1, 1, ['/opt/homebrew/bin/codex']))).toBe(true);
    expect(isAgent(facts(1, 1, ['-zsh']))).toBe(false);
  });
});
