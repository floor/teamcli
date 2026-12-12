import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executePlan, type Host } from '../src/launch/execute.ts';
import type { Step } from '../src/launch/plan.ts';
import type { SeatState } from '../src/state.ts';
import { readSeatToken, seatTokenPath } from '../src/send/talky-carrier.ts';

const dirs: string[] = [];
const servers: Array<{ stop: (closeActive?: boolean) => void }> = [];

afterEach(() => {
  for (const s of servers.splice(0)) s.stop(true);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function startRecordingHub(sockPath: string): { requests: Array<{ method: string; path: string }> } {
  const requests: Array<{ method: string; path: string }> = [];
  const server = Bun.serve({
    unix: sockPath,
    fetch(req) {
      const url = new URL(req.url);
      requests.push({ method: req.method, path: url.pathname });
      if (url.pathname === '/v0/health') {
        return Response.json({ ok: true, protocol: 1, capabilities: { tokenAuth: true, secretGuard: true } });
      }
      return Response.json({ ok: false, error: { code: 'unexpected', message: 'should not be called' } }, { status: 500 });
    },
  });
  servers.push(server);
  return { requests };
}

function makeHost(base: string, typedCommands: string[], recorded: Record<string, Partial<SeatState>>): Host {
  return {
    home: base,
    say: () => {},
    log: () => {},
    allow: () => null,
    running: () => {},
    sleep: async () => {},
    now: () => new Date('2026-12-12T16:00:00Z'),
    paneText: () => '',
    paneRun: (_session: string, _pane: string, text: string) => {
      typedCommands.push(text);
      return true;
    },
    typeLine: (_session: string, _pane: string, text: string) => {
      typedCommands.push(text);
      return true;
    },
    typeText: (_session: string, _pane: string, text: string) => {
      typedCommands.push(text);
      return true;
    },
    sendKey: () => true,
    pressEnter: () => true,
    sessionRunning: () => true,
    agentList: () => [],
    workspaceList: () => [{ id: 'w1', label: 's-kimi' }],
    workspacePanes: () => ['pane-1'],
    record: (seat: string, patch: Partial<SeatState>) => {
      recorded[seat] = { ...recorded[seat], ...patch };
    },
    recordSeat: (_session: string, seat: string, patch: Partial<SeatState>) => {
      recorded[seat] = { ...recorded[seat], ...patch };
    },
    seatStates: () => ({ 's-kimi': { stage: 'launched', pane: 'pane-1', workspace: 'w1' } }),
  } as unknown as Host;
}

describe('carrier launch does not pre-register seats on the TalkyAI hub', () => {
  test('executePlan makes zero /v0/join requests while setting carrier env and mode-0600 token file', async () => {
    const base = mkdtempSync(join(tmpdir(), 'carrier-no-prereg-'));
    dirs.push(base);
    const sock = join(base, 'hub.sock');
    const hub = startRecordingHub(sock);

    const typedCommands: string[] = [];
    const recorded: Record<string, Partial<SeatState>> = {};
    const host = makeHost(base, typedCommands, recorded);

    const step: Step = {
      kind: 'run',
      argv: ['claude'],
      do: {
        do: 'launch',
        seat: 's-kimi',
        label: 's-kimi',
        cli: 'claude-code',
        pane: 'pane-1',
        workspace: 'w1',
        command: 'claude',
        cwd: base,
      },
    };

    await executePlan([step], 'demo', host, {
      talkyCarrier: { sockPath: sock, root: base, team: 'demo', lite: true },
    });

    expect(hub.requests).toEqual([]);
    expect(hub.requests.filter((r) => r.path === '/v0/join')).toHaveLength(0);

    expect(typedCommands).toHaveLength(1);
    const cmd = typedCommands[0]!;
    const expectedTokenPath = seatTokenPath(base, 'demo', 's-kimi');
    expect(cmd).toContain('TALKYAI_CARRIER=1');
    expect(cmd).toContain('TALKY_SEAT=s-kimi@demo');
    expect(cmd).toContain(`TALKY_TOKEN_FILE=${expectedTokenPath}`);

    const rawToken = readSeatToken(base, 'demo', 's-kimi');
    expect(rawToken).not.toBeNull();
    expect(cmd).not.toContain(rawToken!);
    expect(statSync(expectedTokenPath).mode & 0o777).toBe(0o600);
    expect(recorded['s-kimi']?.talky).toBeUndefined();
  });

  test('executePlan does not duplicate carrier env when launch command already carries it and still makes zero /v0/join requests', async () => {
    const base = mkdtempSync(join(tmpdir(), 'carrier-no-prereg-dup-'));
    dirs.push(base);
    const sock = join(base, 'hub.sock');
    const hub = startRecordingHub(sock);

    const typedCommands: string[] = [];
    const recorded: Record<string, Partial<SeatState>> = {};
    const host = makeHost(base, typedCommands, recorded);
    const tokenPath = seatTokenPath(base, 'demo', 's-kimi');

    const step: Step = {
      kind: 'run',
      argv: ['claude'],
      do: {
        do: 'launch',
        seat: 's-kimi',
        label: 's-kimi',
        cli: 'claude-code',
        pane: 'pane-1',
        workspace: 'w1',
        command: `TALKYAI_CARRIER=1 TALKY_SEAT=s-kimi@demo TALKY_TOKEN_FILE=${tokenPath} /usr/local/bin/wrapper.sh`,
        cwd: base,
      },
    };

    await executePlan([step], 'demo', host, {
      talkyCarrier: { sockPath: sock, root: base, team: 'demo', lite: true },
    });

    expect(hub.requests).toEqual([]);
    expect(typedCommands).toHaveLength(1);
    const cmd = typedCommands[0]!;
    expect(cmd.match(/TALKYAI_CARRIER=1/g)).toHaveLength(1);
    expect(cmd.match(/TALKY_SEAT=s-kimi@demo/g)).toHaveLength(1);
    expect(cmd.match(/TALKY_TOKEN_FILE=/g)).toHaveLength(1);
    expect(cmd).toContain('/usr/local/bin/wrapper.sh');
  });
});
