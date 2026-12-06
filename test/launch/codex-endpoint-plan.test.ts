// What a plan decides about the managed Codex endpoint, and what it does not. The marker is an
// intent for the launch, never a change to the printed line: a dry run prints the file's own
// command, and the attach is decided at launch time against the endpoint that actually exists.
// The scenes are pure — the plan starts nothing — and pin the four refusals: a policy that is
// not on, a line that already names its own `--remote` or `--no-daemon`, and a launcher whose
// own binary is not the Codex CLI (its endpoint is not ours to bind or to speak for).
import { describe, expect, test } from 'bun:test';
import { copyFileSync, mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readTeamConfig } from '../../src/file/team-config.ts';
import { codexEndpointConfig, codexEndpointStartConfig, remoteCodexCommand, upPlan, type UpInput, type UpSeat } from '../../src/launch/plan.ts';
import { cliWordList } from '../../src/profiles/profile.ts';

const REPAIR = '`team remove coder --keep` then `team add coder`';
const STATE_DIR = '/tmp/acme/.agents';

function seat(extra: Partial<UpSeat> = {}): UpSeat {
  return {
    name: 'coder',
    cli: 'codex',
    launch: 'codex',
    cwd: '/tmp/acme',
    label: 'coder',
    repairLine: REPAIR,
    stopped: false,
    rules: 'Rules.',
    codexDaemon: 'on',
    ...extra,
  };
}

function input(over: Partial<UpInput> = {}, seatOver: Partial<UpSeat> = {}): UpInput {
  return {
    root: '/tmp/acme',
    session: 'scratch',
    sessionRunning: true,
    seats: [seat(seatOver)],
    watchAlive: true,
    watchLabel: 'Watch · scratch',
    stateDir: STATE_DIR,
    ...over,
  };
}

function launchOp(plan: ReturnType<typeof upPlan>) {
  const launch = plan.find((step) => step.do?.do === 'launch');
  if (launch?.do === undefined || launch.do.do !== 'launch') throw new Error('the plan launches no seat');
  return launch;
}

describe('the managed Codex endpoint intent', () => {
  test('a plain Codex line with the policy on and a state folder is marked for the endpoint', () => {
    const launch = launchOp(upPlan(input()));
    expect(launch.do).toMatchObject({ do: 'launch', codexEndpoint: { dir: STATE_DIR } });
    // The printed command is the file's own: the attach is decided at launch time.
    expect(launch.kind === 'run' ? launch.argv.at(-1) : '').not.toContain('--remote');
  });

  test('nothing is marked when the policy is off or unresolved', () => {
    expect(launchOp(upPlan(input({}, { codexDaemon: 'off' }))).do).not.toHaveProperty('codexEndpoint');
    expect(launchOp(upPlan(input({}, { codexDaemon: undefined }))).do).not.toHaveProperty('codexEndpoint');
  });

  test('nothing is marked when the run carries no state folder', () => {
    expect(launchOp(upPlan(input({ stateDir: undefined }))).do).not.toHaveProperty('codexEndpoint');
  });

  test('a line that already names --remote is never probed and re-pointed', () => {
    const launch = launchOp(upPlan(input({}, { launch: 'codex --remote unix:///tmp/own.sock' })));
    expect(launch.do).not.toHaveProperty('codexEndpoint');
  });

  test('a line that already names --no-daemon is not given an endpoint either', () => {
    const launch = launchOp(upPlan(input({}, { launch: 'codex --no-daemon' })));
    expect(launch.do).not.toHaveProperty('codexEndpoint');
  });

  test('a collision on a line this version cannot prove is still a collision, as 0.5.10 read it', () => {
    // The line's quoting never closes, so its words cannot be proved: 0.5.10's own
    // `/(^|\s)--remote(=|\s|$)/` read the collision from the raw text, and the plan keeps that
    // answer rather than probing past a flag the line plainly names.
    const launch = launchOp(upPlan(input({}, { launch: 'codex --remote "unterminated' })));
    expect(launch.do).not.toHaveProperty('codexEndpoint');
    const daemon = launchOp(upPlan(input({}, { launch: 'codex --no-daemon "unterminated' })));
    expect(daemon.do).not.toHaveProperty('codexEndpoint');
  });

  test('a wrapper’s endpoint is not ours to bind', () => {
    const launch = launchOp(upPlan(input({}, { launch: './tools/codex-wrapper --fast' })));
    expect(launch.do).not.toHaveProperty('codexEndpoint');
  });

  test('a shell running a pass-through script before codex is still a Codex launch, and is marked', () => {
    // `zsh ~/tools/as-floor.sh codex …` execs codex with the remaining words, so the
    // `--remote` the launch appends reaches codex and the seat's thread loads on its endpoint.
    const launch = launchOp(upPlan(input({}, { launch: 'zsh ./tools/as-floor.sh codex -m gpt' })));
    expect(launch.do).toHaveProperty('codexEndpoint');
    // A script that names --remote itself is still left alone.
    const own = launchOp(upPlan(input({}, { launch: 'zsh ./tools/as-floor.sh codex --remote unix:///tmp/own.sock' })));
    expect(own.do).not.toHaveProperty('codexEndpoint');
    // A script naming another program is not a Codex launch.
    const other = launchOp(upPlan(input({}, { launch: 'zsh ./tools/as-floor.sh ./tools/codex-wrapper' })));
    expect(other.do).not.toHaveProperty('codexEndpoint');
  });

  test('a team read from the registry resolves the policy from the team, not a file it has no file at', () => {
    // A registry team has no team.yaml under its checkout. Resolving the seat's codex-daemon
    // policy through that path read as unresolved (off), so no endpoint was ever planned for it.
    const base = mkdtempSync(join(tmpdir(), 'codex-plan-'));
    const root = join(base, 'acme');
    const home = join(base, 'home');
    mkdirSync(root, { recursive: true });
    mkdirSync(home, { recursive: true });
    copyFileSync(new URL('../fixtures/example.yaml', import.meta.url), join(root, 'team.yaml'));
    const loaded = readTeamConfig(root, { home, file: join(root, 'team.yaml') });
    if (!loaded.ok) throw new Error(JSON.stringify(loaded.errors));
    const over = { root, home, teamFile: join(root, '.agents', 'team.yaml') };
    const seatOver = { name: 'codex-acme', codexDaemon: undefined };
    expect(launchOp(upPlan(input(over, seatOver))).do).not.toHaveProperty('codexEndpoint');
    expect(launchOp(upPlan(input({ ...over, team: loaded.team }, seatOver))).do).toHaveProperty('codexEndpoint');
  });

  test('a resume carrying permission overrides is marked for the configured endpoint', () => {
    const launch = launchOp(upPlan(input({}, { launch: 'codex resume 01a1 -a never -s danger-full-access' })));
    expect(launch.do).toHaveProperty('codexEndpoint');
    const fresh = launchOp(upPlan(input({}, { launch: 'codex -a never -s danger-full-access' })));
    expect(fresh.do).toHaveProperty('codexEndpoint');
  });

  test('remoteCodexCommand keeps the selected thread and sheds only remote permission overrides', () => {
    expect(remoteCodexCommand('AGENT_UNATTENDED=1 codex resume 01a1 -m gpt -a never -s danger-full-access'))
      .toBe('AGENT_UNATTENDED=1 codex resume 01a1 -m gpt');
    expect(remoteCodexCommand('codex resume --last --sandbox=workspace-write')).toBe('codex resume --last');
    expect(remoteCodexCommand('codex resume 01a1 --dangerously-bypass-approvals-and-sandbox'))
      .toBe('codex resume 01a1');
    // No overrides: the thread is kept. A fresh line is unchanged.
    expect(remoteCodexCommand('codex resume 01a1 -m gpt')).toBe('codex resume 01a1 -m gpt');
    expect(remoteCodexCommand('codex -a never -s danger-full-access')).toBe('codex -a never -s danger-full-access');
    // A quoted argument that holds the words is not touched.
    expect(remoteCodexCommand(`codex -s danger-full-access 'Read /resume -s y.md'`))
      .toBe(`codex -s danger-full-access 'Read /resume -s y.md'`);
  });

  test('permission config keys move to the endpoint while other config and prompt words stay', () => {
    const line = `codex resume 01a1 --ask-for-approval never --sandbox danger-full-access -c 'approval_policy="never"' --config='sandbox_mode="danger-full-access"' -c 'sandbox_workspace_write.network_access=true' -c 'model_reasoning_effort="high"' 'Read resume -s y.md'`;
    expect(remoteCodexCommand(line)).toBe(`codex resume 01a1 -c 'model_reasoning_effort="high"' 'Read resume -s y.md'`);
    expect(codexEndpointConfig(line)).toEqual([
      '-c', 'approval_policy="never"', '-c', 'sandbox_mode="danger-full-access"',
      '-c', 'approval_policy="never"', '-c', 'sandbox_mode="danger-full-access"',
      '-c', 'sandbox_workspace_write.network_access=true', '-c', 'model_reasoning_effort="high"',
    ]);
    expect(remoteCodexCommand('codex resume 01a1 --full-auto')).toBe('codex resume 01a1');
    expect(remoteCodexCommand('codex resume 01a1 -- -s prompt')).toBe('codex resume 01a1 -- -s prompt');
  });

  test('codexEndpointConfig carries the line\'s config and permissions to the endpoint', () => {
    // A TUI attached with --remote loads neither its own -c pairs nor its permissions: the
    // endpoint's configuration is what its turns run under (measured on codex-cli 0.161.0).
    const line = `AGENT_UNATTENDED=1 zsh as.sh codex resume 01a1 -m gpt -c model_reasoning_effort=high -a never -s danger-full-access --no-alt-screen -c 'mcp_servers.team_inbox.command="/bin/node"' -c 'mcp_servers.team_inbox.args=["cli.js","mcp","serve","--seat","w"]' 'Read /x -s y.md'`;
    expect(codexEndpointConfig(line)).toEqual([
      '-c', 'model_reasoning_effort=high',
      '-c', 'approval_policy="never"',
      '-c', 'sandbox_mode="danger-full-access"',
      '-c', 'mcp_servers.team_inbox.command="/bin/node"',
      '-c', 'mcp_servers.team_inbox.args=["cli.js","mcp","serve","--seat","w"]',
    ]);
    expect(codexEndpointConfig('codex --sandbox=workspace-write --ask-for-approval on-request'))
      .toEqual(['-c', 'sandbox_mode="workspace-write"', '-c', 'approval_policy="on-request"']);
    expect(codexEndpointConfig('codex --dangerously-bypass-approvals-and-sandbox'))
      .toEqual(['-c', 'approval_policy="never"', '-c', 'sandbox_mode="danger-full-access"']);
    expect(codexEndpointConfig('codex -m gpt')).toEqual([]);
  });

  test('words after the bare -- terminator are positional, whatever they look like', () => {
    // A prompt word shaped like an attached short option is a prompt word: it must not reach
    // the endpoint as a permission override beside the line's own explicit one.
    const sandbox = 'codex -m gpt-6.1-sol -s read-only resume 01a1 -- -sdanger-full-access';
    expect(codexEndpointConfig(sandbox)).toEqual(['-c', 'sandbox_mode="read-only"']);
    expect(remoteCodexCommand(sandbox)).toBe('codex -m gpt-6.1-sol resume 01a1 -- -sdanger-full-access');
    const approval = 'codex -m gpt-6.1-sol -a untrusted resume 01a1 -- -anever';
    expect(codexEndpointConfig(approval)).toEqual(['-c', 'approval_policy="untrusted"']);
    // The spaced form after `--` was read before the attached forms existed; it is positional too.
    const spaced = 'codex -m gpt-6.1-sol -s read-only resume 01a1 -- -s danger-full-access';
    expect(codexEndpointConfig(spaced)).toEqual(['-c', 'sandbox_mode="read-only"']);
    // Every other spelling is positional after `--` as well.
    const every = `codex -s read-only -- -m gpt --sandbox=danger-full-access --ask-for-approval never --full-auto --dangerously-bypass-approvals-and-sandbox -c 'sandbox_mode="danger-full-access"' --config approval_policy=never`;
    expect(codexEndpointConfig(every)).toEqual(['-c', 'sandbox_mode="read-only"']);
  });

  test('an option before the terminator is still read, and only the first -- ends options', () => {
    expect(codexEndpointConfig('codex -s read-only -c model_reasoning_effort=high -- -sworkspace-write'))
      .toEqual(['-c', 'sandbox_mode="read-only"', '-c', 'model_reasoning_effort=high']);
    // A second `--` after the first is an ordinary positional word.
    expect(codexEndpointConfig('codex -s read-only -- -a never -- -s danger-full-access'))
      .toEqual(['-c', 'sandbox_mode="read-only"']);
  });

  test('a non-Codex seat is never marked, whatever the policy value', () => {
    const plan = upPlan({
      ...input(),
      seats: [seat({ cli: 'claude-code', launch: 'claude' })],
    });
    expect(launchOp(plan).do).not.toHaveProperty('codexEndpoint');
  });

  test('the policy default that shapes the line and the marker is the same decision', () => {
    // `off` shapes the line with `--no-daemon`; the marker follows the same resolved value, so a
    // seat that runs without the shared daemon is never attached to an endpoint by this plan.
    const plan = upPlan(input({}, { codexDaemon: 'off' }));
    const launch = launchOp(plan);
    expect(launch.kind === 'run' ? launch.argv.at(-1) : '').toContain('--no-daemon');
    expect(launch.do).not.toHaveProperty('codexEndpoint');
  });
});

describe('the TUI-only rate-limit nudge switch', () => {
  const NUDGE = 'notice.hide_rate_limit_model_nudge=true';

  test('the TUI launch words carry it, and the app-server start words never do', () => {
    for (const desktopControl of [true, false]) {
      const launch = launchOp(upPlan(input({}, { desktopControl })));
      if (launch.do?.do !== 'launch') throw new Error('the plan launches no seat');
      const command = launch.do.command;
      expect(command).toContain(`-c ${NUDGE}`);
      // The managed app-server starts from the seat's line closed by its pins: never the nudge.
      const start = codexEndpointStartConfig(command, desktopControl);
      expect(start.some((word) => word.startsWith('notice.'))).toBe(false);
      expect(codexEndpointConfig(command)).not.toContain(NUDGE);
      // The TUI that attaches to that server keeps it on its own line.
      expect(remoteCodexCommand(command)).toContain(`-c ${NUDGE}`);
    }
  });

  test('a line that sets the key itself keeps its own value, and the server gets neither', () => {
    const launch = launchOp(upPlan(input({}, { launch: 'codex -c notice.hide_rate_limit_model_nudge=false' })));
    if (launch.do?.do !== 'launch') throw new Error('the plan launches no seat');
    const command = launch.do.command;
    expect(command).toContain('-c notice.hide_rate_limit_model_nudge=false');
    expect(command).not.toContain(NUDGE);
    expect(codexEndpointStartConfig(command).some((word) => word.startsWith('notice.'))).toBe(false);
  });

  // codex-cli's own override parser (codex-rs/utils/cli/src/config_override.rs) takes `-c` and
  // `--config` spaced, attached or `=`-joined, and a parent table set whole.
  const commandOf = (line: string): string => {
    const launch = launchOp(upPlan(input({}, { launch: line })));
    if (launch.do?.do !== 'launch') throw new Error('the plan launches no seat');
    return launch.do.command;
  };
  const serverWords = (command: string): string[] => codexEndpointStartConfig(command);

  test.each([
    'codex -cnotice.hide_rate_limit_model_nudge=false',
    'codex -c=notice.hide_rate_limit_model_nudge=false',
    'codex --config=notice.hide_rate_limit_model_nudge=false',
    'codex --config notice.hide_rate_limit_model_nudge=false',
    "codex -c 'notice={hide_rate_limit_model_nudge=false}'",
    "codex -c 'notice = { \"hide_rate_limit_model_nudge\" = false }'",
  ])('the line\'s own value stands in every spelling, and the server gets none of it: %s', (line) => {
    const command = commandOf(line);
    expect(command).not.toContain(NUDGE);
    expect(serverWords(command).some((word) => word.includes('hide_rate_limit_model_nudge'))).toBe(false);
  });

  test('a notice table without the key keeps its fields and takes the TUI pair after it; the server gets the table as written', () => {
    const command = commandOf("codex -c 'notice={hide_full_access_warning=true}'");
    // The pair rides after the table, so the CLI adds the field to it and keeps the sibling.
    expect(command.indexOf(`-c ${NUDGE}`)).toBeGreaterThan(command.indexOf('notice={hide_full_access_warning=true}'));
    expect(serverWords(command)).toContain('notice={hide_full_access_warning=true}');
    expect(serverWords(command).some((word) => word.includes('hide_rate_limit_model_nudge'))).toBe(false);
  });

  test('a notice table holding the key keeps it on the TUI line; the server table loses that field and keeps its siblings', () => {
    const line = "codex -c 'notice={hide_rate_limit_model_nudge=true, hide_full_access_warning=true}'";
    const command = commandOf(line);
    expect(command).not.toContain(NUDGE);
    expect(command).toContain('notice={hide_rate_limit_model_nudge=true, hide_full_access_warning=true}');
    expect(serverWords(command)).toContain('notice={hide_full_access_warning=true}');
    expect(codexEndpointConfig(line)).toEqual(['-c', 'notice={hide_full_access_warning=true}']);
    // A table holding the key alone goes to the server as the empty table it leaves.
    expect(codexEndpointConfig("codex -c 'notice={hide_rate_limit_model_nudge=true}'")).toEqual(['-c', 'notice={}']);
  });

  // A quoted key is the key TOML decodes, whatever escape spells it: `\U` (which JSON has no
  // form of), `\u`, or a literal string. The sibling field rides beside it to both places. The
  // shell argument that carries it is single-quoted, double-quoted or unquoted: the TUI and the
  // server read it through the same shell-word reader, so inside double quotes a backslash goes
  // only before `$`, a backtick, `"`, a backslash or a newline, and a TOML `\U` or `\u` reaches
  // the TOML reader as written. The third column is the argument the CLI receives.
  const TABLE_U = 'notice={"hide_rate_limit_model_nud\\U00000067e"=false, hide_full_access_warning=true}';
  const TABLE_LOWER_U = 'notice={"hide_rate_limit_model_nud\\u0067e"=false, hide_full_access_warning=true}';
  const TABLE_SIBLING = 'notice={hide_full_access_warning=true}';
  const DOTTED_SIBLING = 'notice.hide_full_access_warning=true';
  test.each([
    // Single-quoted: the shell hands every character over as written.
    ["codex -c 'notice={\"hide_rate_limit_model_nud\\U00000067e\"=false, hide_full_access_warning=true}'", TABLE_SIBLING, TABLE_U],
    ["codex -c 'notice={\"hide_rate_limit_model_nud\\u0067e\"=false, hide_full_access_warning=true}'", TABLE_SIBLING, TABLE_LOWER_U],
    ["codex -c 'notice.\"hide_rate_limit_model_nud\\U00000067e\"=false' -c notice.hide_full_access_warning=true", DOTTED_SIBLING, 'notice."hide_rate_limit_model_nud\\U00000067e"=false'],
    // Double-quoted: `\"` is a quote, and the backslash of `\U`, `\u` stays; `\\U` is the same `\U`.
    ["codex -c \"notice={'hide_rate_limit_model_nudge'=false, hide_full_access_warning=true}\"", TABLE_SIBLING, "notice={'hide_rate_limit_model_nudge'=false, hide_full_access_warning=true}"],
    ["codex -c \"'notice'.'hide_rate_limit_model_nudge'=false\" -c notice.hide_full_access_warning=true", DOTTED_SIBLING, "'notice'.'hide_rate_limit_model_nudge'=false"],
    ['codex -c "notice={\\"hide_rate_limit_model_nud\\U00000067e\\"=false, hide_full_access_warning=true}"', TABLE_SIBLING, TABLE_U],
    ['codex -c "notice={\\"hide_rate_limit_model_nud\\u0067e\\"=false, hide_full_access_warning=true}"', TABLE_SIBLING, TABLE_LOWER_U],
    ['codex -c "notice={\\"hide_rate_limit_model_nud\\\\U00000067e\\"=false, hide_full_access_warning=true}"', TABLE_SIBLING, TABLE_U],
    ['codex -c "notice.\\"hide_rate_limit_model_nud\\U00000067e\\"=false" -c notice.hide_full_access_warning=true', DOTTED_SIBLING, 'notice."hide_rate_limit_model_nud\\U00000067e"=false'],
    // Unquoted: every backslash takes the next character, so the TOML backslash is written `\\`;
    // the comma is escaped too, so no shell reads the braces as a brace expansion.
    ['codex -c notice={\\"hide_rate_limit_model_nud\\\\U00000067e\\"=false\\,\\ hide_full_access_warning=true}', TABLE_SIBLING, TABLE_U],
    ['codex -c notice.\\"hide_rate_limit_model_nud\\\\u0067e\\"=false -c notice.hide_full_access_warning=true', DOTTED_SIBLING, 'notice."hide_rate_limit_model_nud\\u0067e"=false'],
  ])('an escaped or literal quoted key keeps the line\'s own value, and the server gets only the sibling: %s', (line, sibling, received) => {
    const command = commandOf(line);
    // The TUI keeps the user's own value, byte for byte, and adds no default of its own.
    expect(command).toContain(line);
    const tui = cliWordList('codex', command) ?? [];
    const program = tui.indexOf('codex');
    expect(program).toBeGreaterThanOrEqual(0);
    expect(tui.slice(program + 1, program + 3)).toEqual(['-c', received]);
    expect(command).not.toContain(NUDGE);
    // A resumed TUI that attaches keeps the argument as the line spells it; only the permission
    // word, which is the server's, leaves its line.
    const resumed = line.replace(/^codex /, 'codex resume ');
    expect(remoteCodexCommand(`${resumed} -s read-only`)).toBe(resumed);
    // The server gets the sibling alone, byte for byte, and no word of the key.
    expect(codexEndpointConfig(line)).toEqual(['-c', sibling]);
    const server = serverWords(command);
    expect(server.filter((word) => word.startsWith('notice'))).toEqual([sibling]);
    expect(server.some((word) => word.includes('hide_rate_limit_model_nud'))).toBe(false);
  });

  test('a TOML escape in a double-quoted or unquoted override value reaches the server as the CLI receives it', () => {
    // The TOML text is `developer_instructions="line\nnexté"`: a shell keeps the backslash of
    // `\n` and `\u` inside double quotes, and an unquoted line spells each one `\\`.
    const value = 'developer_instructions="line\\nnext\\u00e9"';
    const lines: [string, string[]][] = [
      ['codex -c \'developer_instructions="line\\nnext\\u00e9"\'', ['-c', value]],
      ['codex -c "developer_instructions=\\"line\\nnext\\u00e9\\""', ['-c', value]],
      ['codex -c developer_instructions=\\"line\\\\nnext\\\\u00e9\\"', ['-c', value]],
      ['codex --config="developer_instructions=\\"line\\nnext\\u00e9\\""', [`--config=${value}`]],
    ];
    for (const [line, received] of lines) {
      expect(cliWordList('codex', line)?.slice(1)).toEqual(received);
      expect(codexEndpointConfig(line)).toEqual(['-c', value]);
    }
  });

  test('every spelling of an ordinary config pair reaches the server, and the attached TUI keeps it', () => {
    for (const line of [
      'codex -c model_reasoning_summary=detailed',
      'codex --config model_reasoning_summary=detailed',
      'codex -cmodel_reasoning_summary=detailed',
      'codex -c=model_reasoning_summary=detailed',
      'codex --config=model_reasoning_summary=detailed',
    ]) {
      expect(codexEndpointConfig(line)).toEqual(['-c', 'model_reasoning_summary=detailed']);
    }
    // The attached spelling of a permission key is the server's, not the resumed TUI's.
    expect(remoteCodexCommand('codex resume -csandbox_mode="read-only" -cmodel_reasoning_summary=detailed'))
      .toBe('codex resume -cmodel_reasoning_summary=detailed');
  });
});
