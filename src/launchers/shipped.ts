// Launchers that ship with TeamCLI: one per vendor CLI, generic, configured by the seat.
// A shipped launcher is code of this package, so it needs no owner cover: nothing in a team's
// folder can change what it runs. The seat's own settings (its role, its effort) choose among
// the options the launcher exposes; they live in the team record and go through `team config`.
import type { LauncherDefinition } from './types.ts';
import type { LaunchAccount } from './accounts.ts';
import { keychainLookupCommand } from '../secrets/store-darwin.ts';
import { NO_SECRET_STORE, type SecretLookup, type SecretStore } from '../secrets/store.ts';
import type { Seat } from '../file/types.ts';
import { profileFor, resolveModelOverride } from '../profiles/profile.ts';
import { isLite } from '../lite.ts';
import { GROK_GIT_PUSH_DENY } from '../settings/grok-local-git.ts';
import { PROVIDER_SWITCHES } from '../settings/claude-auth.ts';

/** What a seat may ask of a shipped launcher. `keyCommand` is the machine store's own command
 *  that prints the account's key (`accountKeyCommand`); absent, it is the Keychain's lookup. */
export type ShippedOptions = {
  role?: string; access?: 'read' | 'write'; effort?: string; version?: string; vendor?: string; model?: string;
  permissionMode?: Seat['permissionMode'];
  account?: LaunchAccount; keyCommand?: string;
  /** The absolute path of the seat's rules file, when its rules travel as a first message that
   *  names it. A CLI that refuses paths outside its folder is let read exactly this file. */
  rulesFile?: string;
};

/** Roles with read-only tool defaults; each CLI supplies its own command restrictions. */
const READ_ONLY_ROLES: ReadonlySet<string> = new Set(['reviewer', 'tester', 'assistant']);

/** Whether a seat reads only: its own `access` when it names one, otherwise its role's default.
 *  An assistant that relays, and so writes files, names `access: write`. */
export function readsOnly(role: string | undefined, access?: 'read' | 'write'): boolean {
  if (access !== undefined) return access === 'read';
  return role !== undefined && READ_ONLY_ROLES.has(role);
}

/** Grok Build, the Grok CLI. Lines measured on grok 1.0.77 (50ca579fa996) on 2026-11-11:
 *  the builder line ran reads, writes, git and bun unprompted with the footer
 *  `Grok 4.7 (high) · always-approve`; the reviewer line ran reads and `team` commands
 *  unprompted and the CLI itself refused a write, an edit, `git status` and `bun test`.
 *  Only the Bun test runner was measured for the reviewer's denials. The model is named
 *  because 1.0.77's welcome screen asks for it to be selected otherwise. */
function grokBuild(options: ShippedOptions): LauncherDefinition {
  // Git is allowed only by guarded seat-local settings, under the existing seat sandbox.
  // Its own branch/commit operations are available even on a read-only tool profile; push
  // stays explicitly denied for every role. Other read-only denials are unchanged.
  const readOnly = readsOnly(options.role, options.access);
  const permission = readOnly
    ? ['--permission-mode', 'dontAsk', '--allow', 'Read', '--allow', 'Bash(team *)',
       '--allow', 'Bash(echo *)', '--allow', 'Bash(true)',
       '--deny', 'Write', '--deny', 'Edit', '--deny', 'Bash(bun *)']
    : isLite()
      ? ['--permission-mode', 'dontAsk', '--allow', 'Read', '--allow', 'Edit', '--allow', 'Write',
         '--allow', 'Bash(team *)', '--allow', 'Bash(echo *)', '--allow', 'Bash(true)']
      : ['--always-approve'];
  const effort = options.effort === undefined || options.effort === '' ? [] : ['--effort', options.effort];
  // The model is the seat's own: `grok-<version>` from its record (`version: "4.7"`), the id
  // `grok models` lists on 1.0.77. A seat that names no version gets 4.7, the account default
  // `grok models` showed on 2026-11-11. A version that is not a plain dotted number is refused
  // by the caller's validation; here it is kept out of the argv.
  const version = options.version !== undefined && /^\d+(\.\d+)*$/.test(options.version) ? options.version : '4.7';
  const model = `grok-${version}`;
  // Builder/operator seats run `--always-approve` without CLI Bash `--deny` rules (which make
  // Grok prompt on every compound command); their git push denial is enforced per simple command
  // by the seat-owned PreToolUse hook in `.claude/settings.json`. Read-only and lite seats run
  // `--permission-mode dontAsk` and keep the explicit push deny rules on the launch line.
  const pushDeny = readOnly || isLite()
    ? GROK_GIT_PUSH_DENY.flatMap(rule => ['--deny', rule])
    : [];
  return {
    format: 1,
    name: 'grok-build',
    kind: 'custom',
    summary: readOnly ? `Grok Build, ${model}, read-only seat` : `Grok Build, ${model}, builder seat`,
    // `--trust`: 1.0.77's help does not list it, but the CLI takes it. Measured 2026-11-11 in a
    // fresh empty folder: with it the CLI opened straight on its prompt; without it every fresh
    // start of a seat drew the "Do you trust the contents of this directory?" dialog, in the
    // same folder each time. The folder is the seat's own, made for it by the team.
    argv: ['grok', '--trust', '--model', model, '--no-subagents', ...permission, ...pushDeny, ...effort],
  };
}

/** The Claude model id for a seat's model and version: `Claude Opus` + `5.5` is `claude-opus-5-5`.
 *  Only the families Claude Code names (Opus, Sonnet, Haiku, Fable) and a plain dotted version. */
function claudeModelId(model: string | undefined, version: string | undefined): string | null {
  const family = /^Claude (Opus|Sonnet|Haiku|Fable)$/.exec(model ?? '')?.[1];
  if (family === undefined || version === undefined || !/^\d+(\.\d+)*$/.test(version)) return null;
  return `claude-${family.toLowerCase()}-${version.replaceAll('.', '-')}`;
}

/** Claude Code's permission words for a seat. A read-only seat (reviewer, tester, assistant)
 *  runs without the bypass: `--permission-mode dontAsk` refuses, with no prompt, every tool not
 *  allowed; it may read, search and run `team`, and writes, edits, git and bun are denied. Each
 *  list is one comma-separated word so no later word of the line is read into it. Every other
 *  seat keeps the bypass the unattended seats have run with. */
function claudePermissions(role: string | undefined, access?: 'read' | 'write'): string[] {
  if (!readsOnly(role, access)) return ['--dangerously-skip-permissions'];
  return [
    '--permission-mode', 'dontAsk',
    // `mcp__team-inbox`: the seat's own channel tools (ack, inbox check and read). Without them
    // a channel message cannot be acknowledged and comes back on every redelivery.
    '--allowedTools', 'Read,Glob,Grep,Bash(team *),mcp__team-inbox',
    '--disallowedTools', 'Write,Edit,NotebookEdit,Bash(git *),Bash(bun *)',
    // The tool denials alone leave a shell redirection free to write a file (measured
    // 2026-11-11: Write refused, `probe.txt` still written through Bash). Claude Code's sandbox
    // stops that write. `team` reaches its terminal host and its daemon over local sockets,
    // which the sandbox closes by default, so those stay open; it runs outside the sandbox. The
    // excluded command is named in three spellings because `["team"]` alone did not take effect
    // (the seat's send still could not find its team); with these three it was delivered.
    // Measured live 2026-11-11 on Claude Code 2.1.322: team send delivered; `printf … > file`,
    // `git status` and the Write tool were each refused, and no file was written.
    // The sandbox and the edit denials go in the seat's settings file (shippedClaudeSettings),
    // beside TeamCLI's hooks: the CLI reads one --settings, and a second one here would drop the
    // hooks that give the seat its socket route (measured 2026-11-11: "no live route").
  ];
}

/** Claude Code. The CLI's own permission prompts are skipped as on every unattended seat; the
 *  model is the seat's. For Anthropic the model id is built from the seat's model and version.
 *  For another provider (DeepSeek, Moonshot, Z.ai) the provider's env words come from the
 *  claude-code profile's `vendors` table and are set in front of the CLI by `shippedEnv`. */
function claudeCode(options: ShippedOptions): LauncherDefinition {
  const model = claudeModelId(options.model, options.version);
  const provider = options.vendor !== undefined && options.vendor !== 'anthropic' ? ` on ${options.vendor}` : '';
  return {
    format: 1,
    name: 'claude-code',
    kind: 'custom',
    summary: `Claude Code${provider}`,
    argv: ['claude', ...(model === null ? [] : ['--model', model]),
      ...(options.permissionMode === 'default' ? [] : claudePermissions(options.role, options.permissionMode === 'bypass' ? 'write' : options.access))],
  };
}

/** The Codex model id for a seat's model and version: `GPT Sol` + `6.1` is `gpt-6.1-sol`, and a
 *  plain `GPT` + `6` is `gpt-6` (the ids the floor seats' lines name, 2026-11-12). */
export function codexModelId(model: string | undefined, version: string | undefined): string | null {
  const family = /^GPT(?: ([A-Za-z]+))?$/.exec(model ?? '');
  if (family === null || version === undefined || !/^\d+(\.\d+)*$/.test(version)) return null;
  return family[1] === undefined ? `gpt-${version}` : `gpt-${version}-${family[1].toLowerCase()}`;
}

/** Codex. The model and its reasoning effort are the seat's. A builder runs with no approval and
 *  full access, as every unattended Codex seat has; a reader runs in Codex's own read-only
 *  sandbox. The profile adds its pinned features, the managed endpoint and the rules line. */
function codex(options: ShippedOptions): LauncherDefinition {
  const model = codexModelId(options.model, options.version);
  // Measured 2026-11-12 on codex-cli 0.167: in Codex's read-only sandbox a reader reads and its
  // writes are refused, but `team` cannot read the process list it places its caller with, so the
  // seat cannot send. Until a per-command exception exists (ACP lets TeamCLI answer each request),
  // a reader runs the builder line: its read-only limit is a rule it is given, not enforced.
  const readOnly = false;
  void readsOnly;
  const effort = options.effort !== undefined && /^[a-z]+$/.test(options.effort)
    ? ['-c', `model_reasoning_effort=${options.effort}`] : [];
  return {
    format: 1,
    name: 'codex',
    kind: 'custom',
    summary: `Codex${model === null ? '' : `, ${model}`}${readOnly ? ', read-only seat' : ''}`,
    argv: ['codex', ...(model === null ? [] : ['-m', model]), ...effort,
      ...(options.permissionMode === 'default' ? [] : ['-a', 'never', '-s', readOnly ? 'read-only' : 'danger-full-access'])],
  };
}

function muse(options: ShippedOptions): LauncherDefinition {
  const profile = profileFor('muse');
  const model = profile === null || options.model === undefined || options.version === undefined
    ? null : resolveModelOverride(profile, `${options.model} ${options.version}`);
  const effort = options.effort !== undefined && /^[a-z]+$/.test(options.effort) ? ['--effort', options.effort] : [];
  return {
    format: 1,
    name: 'muse',
    kind: 'custom',
    argv: ['muse', ...(options.permissionMode === 'bypass' ? ['--yolo'] : []), ...(model === null ? [] : ['--model', model.id]), ...effort],
  };
}

/** The Antigravity model id: `Gemini Argon` + `4` + effort `high` is `gemini-4-argon-high`, the
 *  ids `agy models` listed on 1.5.6 (2026-11-12). With no effort the seat runs `high`.
 *  `agy --help` (1.5.29): `--model` ("Model for the current CLI session") and
 *  `--effort` ("Reasoning effort for the current CLI session (none|low|medium|high|xhigh|max)"). */
export function antigravityModelId(model: string | undefined, version: string | undefined, effort: string | undefined): string | null {
  const family = /^Gemini ([A-Za-z]+)$/i.exec(model ?? '')?.[1];
  if (family === undefined || version === undefined || !/^\d+(\.\d+)*$/.test(version)) return null;
  const level = effort !== undefined && /^(none|low|medium|high|xhigh|max)$/.test(effort) ? effort : 'high';
  return `gemini-${version}-${family.toLowerCase()}-${level}`;
}

/** Antigravity, the Gemini CLI. Every seat skips the CLI's own prompts (the profile adds the flag,
 *  and pre-trusts the seat's folder); a reader also runs with the CLI's terminal sandbox. */
function antigravity(options: ShippedOptions): LauncherDefinition {
  const model = antigravityModelId(options.model, options.version, options.effort);
  const effortFlag = options.effort !== undefined && /^(none|low|medium|high|xhigh|max)$/.test(options.effort)
    ? options.effort : null;
  // Measured 2026-11-12 on agy 1.5.7: `--sandbox` limits the terminal only — a reader's edit tool
  // still wrote a file — and inside it `team` could not place its caller, so the seat could not
  // send. A reader runs the builder line until ACP lets TeamCLI refuse writes itself; its
  // read-only limit is a rule it is given, not enforced.
  const readOnly = false;
  return {
    format: 1,
    name: 'antigravity',
    kind: 'custom',
    summary: `Antigravity${model === null ? '' : `, ${model}`}${readOnly ? ', read-only seat' : ''}`,
    argv: [
      'agy',
      ...(model === null ? [] : ['--model', model]),
      ...(effortFlag === null ? [] : ['--effort', effortFlag]),
      ...(readOnly ? ['--sandbox'] : []),
    ],
  };
}

/** The alias and provider model id Vibe 3.1.4 uses for the two Mistral coding models it ships,
 *  measured via Vibe 3.1.4's `build_default_orchestrator()` in a throwaway HOME. */
export function vibeModelSpec(model: string | undefined, version: string | undefined): { alias: string; name: string; provider: string } | null {
  if (model === 'Mistral Large' && version === '4') {
    return { alias: 'mistral-large-4-0', name: 'mistral-large-4-0', provider: 'mistral' };
  }
  if (model === 'Mistral Medium' && version === '3.5') {
    return { alias: 'mistral-medium-3.5', name: 'mistral-vibe-cli-latest', provider: 'mistral' };
  }
  return null;
}

/** Valid Vibe 3.1.4 `ThinkingLevel` values (`vibe config schema`). */
export const VIBE_EFFORT_LEVELS = /^(?:off|low|medium|high|xhigh|max)$/;

/** The `VIBE_MODELS` environment override that sets `models.<alias>.thinking` per seat without
 *  touching the owner's `~/.vibe/config.toml` or redirecting `VIBE_HOME` (which would lose
 *  provider/API credentials). Measured on Vibe 3.1.4 via `EnvironmentLayer` (`env_prefix="VIBE_"`). */
export function vibeEffortEnv(model: string | undefined, version: string | undefined, effort: string | undefined): string | null {
  if (effort === undefined || !VIBE_EFFORT_LEVELS.test(effort)) return null;
  const spec = vibeModelSpec(model, version);
  if (spec === null) return null;
  const payload = JSON.stringify({
    [spec.alias]: { name: spec.name, provider: spec.provider, alias: spec.alias, thinking: effort },
  });
  return `VIBE_MODELS='${payload}'`;
}

function vibeModelAlias(model: string | undefined, version: string | undefined): string | null {
  return vibeModelSpec(model, version)?.alias ?? null;
}

/** Vibe's smart approval still stops on compound Bash calls. Unattended seats use its
 *  auto-approval flag on both new and resumed sessions. Explicit read or default permissions
 *  keep smart approval and the CLI's per-call rules. */
function vibe(options: ShippedOptions): LauncherDefinition {
  const model = vibeModelAlias(options.model, options.version);
  const readOnly = readsOnly(options.role, options.access);
  return {
    format: 1,
    name: 'vibe',
    kind: 'custom',
    summary: `Mistral Vibe${model === null ? '' : `, ${model}`}${readOnly ? ', read-only seat' : ''}`,
    argv: ['vibe', '--trust', ...(options.access === 'read' || options.permissionMode === 'default'
      ? ['--approval-policy', 'smart-approve'] : ['--auto-approve'])],
  };
}

/** The paths a rules grant may name: absolute, and only the characters a rules file's path is
 *  ever built of (src/launch/rules-file.ts), so the single-quoted value holds no quote of its own. */
const VIBE_GRANTABLE = /^\/[A-Za-z0-9._/@+-]+$/;

/** The shell word that lets Vibe's read tool open exactly one file outside the folder, or null
 *  when there is no path or it cannot be written safely. Measured on 3.1.4 through the CLI's own
 *  environment layer and file-permission resolver: a `VIBE_TOOLS__<TOOL>__<KEY>` value under the
 *  `tools` table is read as JSON, so the allowlist is a JSON list; a `vibe-path:exact:<path>`
 *  entry is the CLI's own grant of that one path (a sibling file, a longer name and the folder
 *  above it stay refused under `outside_workdir = deny`); an allowlisted path is checked before
 *  the outside-the-folder refusal. The shell, the write and edit tools get no grant. */
export function vibeRulesGrant(path: string | undefined): string | null {
  if (path === undefined || !VIBE_GRANTABLE.test(path) || path.split('/').includes('..')) return null;
  // Only the value is quoted: a shell reads `NAME=value` as an assignment only when the name and
  // the `=` stand unquoted, and a fully quoted word is run as a command instead.
  return `VIBE_TOOLS__READ_FILE__ALLOWLIST='["vibe-path:exact:${path}"]'`;
}

/** The Vibe settings a seat runs with, as the CLI's own `VIBE_<KEY>` variables: they rank above
 *  a project's config file and change no file. Measured on 3.1.4 through the effective config a
 *  headless run exports. Under smart approval, a path outside the folder is refused and a plain
 *  shell command needs no prompt. Auto-approval bypasses Vibe's per-call checks. Reader roles
 *  still carry the write and edit denial settings. Their shell stays so `team` works, and
 *  the read-only limit on that shell is a rule it is given.
 *  The seat's rules file lies in the project state folder, outside its own folder, and its first
 *  message tells it to read that file: the read tool alone is granted exactly that one path. */
function vibeEnv(options: ShippedOptions): string[] {
  const model = vibeModelAlias(options.model, options.version);
  const effortEnv = vibeEffortEnv(options.model, options.version, options.effort);
  const rulesGrant = vibeRulesGrant(options.rulesFile);
  return [
    ...(model === null ? [] : [`VIBE_ACTIVE_MODEL=${model}`]),
    ...(effortEnv === null ? [] : [effortEnv]),
    ...(options.access === 'write' ? [] : ['VIBE_OUTSIDE_WORKDIR=deny']),
    ...(rulesGrant === null ? [] : [rulesGrant]),
    'VIBE_TOOLS__BASH__PERMISSION=always',
    'VIBE_TOOLS__WEB_FETCH__PERMISSION=never',
    'VIBE_TOOLS__WEB_SEARCH__PERMISSION=never',
    ...(readsOnly(options.role, options.access)
      ? ['VIBE_TOOLS__WRITE_FILE__PERMISSION=never', 'VIBE_TOOLS__EDIT__PERMISSION=never']
      : []),
    'VIBE_ENABLE_SUBAGENTS=false',
    'VIBE_ENABLE_AUTO_UPDATE=false',
    'VIBE_ENABLE_UPDATE_CHECKS=false',
    'VIBE_ENABLE_TELEMETRY=false',
  ];
}

const SHIPPED: Readonly<Record<string, (options: ShippedOptions) => LauncherDefinition>> = {
  'grok-build': grokBuild,
  'claude-code': claudeCode,
  codex,
  antigravity,
  muse,
  vibe,
};

export function supportsShippedPermission(name: string | undefined): boolean {
  return name === 'claude-code' || name === 'codex' || name === 'muse';
}

/** The command a provider seat's pane runs to print its account's key: the machine's secret
 *  store's own lookup of the account's entry (src/secrets/store.ts), or why this machine's store
 *  has none, so the launch refuses the seat before any workspace is made rather than starting it
 *  with an empty key. Nothing is read here; the command names the entry only. */
export function accountKeyCommand(account: LaunchAccount, store: SecretStore | null): SecretLookup {
  if (store === null) return { ok: false, reason: NO_SECRET_STORE };
  return store.lookupCommand({ keychain: account.keychain, secret: account.secret });
}

/** Pin the provider also in Claude Code's per-launch settings, which override the shell.
 * This block contains routing metadata and clears inherited credentials for other providers. */
export function claudeProviderEnv(account: LaunchAccount, declaredModel?: string): Record<string, string> | undefined {
  const profile = declaredModel === undefined ? null : profileFor('claude-code');
  const selected = profile === null || declaredModel === undefined ? undefined
    : resolveModelOverride(profile, declaredModel, undefined, account.provider)?.id ?? declaredModel;
  // An account supplies a default, not an override of the seat's explicit selection.
  const model = selected ?? account.defaultModel ?? '';
  if (!/^[A-Za-z0-9][A-Za-z0-9._:\[\]-]*$/.test(model)) return undefined;
  return {
    ANTHROPIC_BASE_URL: account.endpoint,
    ANTHROPIC_MODEL: model,
    ANTHROPIC_DEFAULT_OPUS_MODEL: account.opusModel ?? model,
    ANTHROPIC_DEFAULT_SONNET_MODEL: account.sonnetModel ?? model,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: account.haikuModel ?? model,
    CLAUDE_CODE_SUBAGENT_MODEL: account.subagentModel ?? model,
    ...(account.fableModel === undefined ? {} : { ANTHROPIC_DEFAULT_FABLE_MODEL: account.fableModel }),
    ANTHROPIC_API_KEY: '',
    CLAUDE_CODE_OAUTH_TOKEN: '',
    CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: '',
    ...Object.fromEntries(PROVIDER_SWITCHES.map((name) => [name, ''])),
    ENABLE_TOOL_SEARCH: 'false',
    CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: '1',
  };
}

/** Shell words a shipped launcher sets in front of its CLI, as `env` assignments; empty when it
 *  needs none. For a provider, everything comes from the entity's launch account
 *  (specs/accounts-and-gates.md §3.3). A key is never a value here: the word is the secret
 *  store's lookup of the account's entry (`keyCommand`), run by the pane's shell at start, so the
 *  secret never passes through TeamCLI, its records or its logs. It is one double-quoted word with
 *  nothing nested inside, so the shell and TeamCLI's own line reader split the line the same way;
 *  every store's lookup is written to need no quote of its own. */
export function shippedEnv(name: string | undefined, options: ShippedOptions): string[] {
  if (name === 'vibe') return vibeEnv(options);
  if (name !== 'claude-code') return [];
  const words: string[] = [];
  const account = options.account;
  const effort = options.effort ?? account?.effortDefault;
  if (effort !== undefined && /^[a-z]+$/.test(effort)) words.push(`CLAUDE_CODE_EFFORT_LEVEL=${effort}`);
  if (account === undefined) return words;
  const provider = claudeProviderEnv(account, options.model);
  if (provider === undefined) return words;
  words.push(
    ...Object.entries(provider).map(([key, value]) => `${key}=${value}`),
    `ANTHROPIC_AUTH_TOKEN="$(${options.keyCommand ?? keychainLookupCommand(account.keychain)})"`,
  );
  if (account.autoCompactWindow !== undefined) words.push(`CLAUDE_CODE_AUTO_COMPACT_WINDOW=${account.autoCompactWindow}`);
  if (account.maxContextTokens !== undefined) words.push(`CLAUDE_CODE_MAX_CONTEXT_TOKENS=${account.maxContextTokens}`);
  if (account.timeoutMs !== undefined) words.push(`API_TIMEOUT_MS=${account.timeoutMs}`);
  return words;
}

/** The names a seat can put in `launcher:` with no file anywhere. */
export function shippedLauncherNames(): string[] {
  return Object.keys(SHIPPED).sort();
}

export function isShippedLauncher(name: string | undefined): boolean {
  return name !== undefined && Object.prototype.hasOwnProperty.call(SHIPPED, name);
}

/** The declaration every seat-launch entry point passes into the shared planner. */
export function launcherFieldsOf(seat: Seat): Pick<Seat, 'launcher' | 'gitIdentity' | 'permissionMode' | 'access'> & Partial<Pick<Seat, 'role' | 'vendor' | 'account'>> {
  if (seat.launcher === undefined) return {};
  return {
    launcher: seat.launcher, role: seat.role, vendor: seat.vendor,
    ...(seat.access === undefined ? {} : { access: seat.access }),
    ...(seat.account === undefined ? {} : { account: seat.account }),
    ...(seat.gitIdentity === undefined ? {} : { gitIdentity: seat.gitIdentity }),
    ...(seat.permissionMode === undefined ? {} : { permissionMode: seat.permissionMode }),
  };
}

/** The shipped launcher `name` as this seat configures it, or null when TeamCLI ships none
 *  by that name. */
export function shippedLauncher(name: string | undefined, options: ShippedOptions): LauncherDefinition | null {
  if (!isShippedLauncher(name)) return null;
  return SHIPPED[name as string]!(options);
}

/** The Claude Code settings a read-only seat on the claude-code launcher adds to its settings
 *  file: Claude Code's sandbox with Edit and Write denied, and `team` run outside it with local
 *  sockets open so the seat can still send (measured live 2026-11-11 on Claude Code 2.1.322:
 *  a shell write, git and the Write tool refused; team send delivered). Undefined for any other
 *  seat. The excluded command is named in three spellings; `["team"]` alone did not take effect. */
export function shippedClaudeSettings(launcher: string | undefined, role: string | undefined, access?: 'read' | 'write', mode?: Seat['permissionMode']): Record<string, unknown> | undefined {
  if (launcher !== 'claude-code' || mode !== undefined || !readsOnly(role, access)) return undefined;
  return {
    sandbox: {
      enabled: true,
      autoAllowBashIfSandboxed: false,
      excludedCommands: ['team', 'team *', 'team:*'],
      network: { allowAllUnixSockets: true },
    },
    // `Edit(**)` covers every file-writing tool; Claude Code 2.1.322 warns that a `Write(**)`
    // rule "never matches" (seen on the tester's screen 2026-11-12), so only Edit is named.
    permissions: { deny: ['Edit(**)'] },
  };
}
