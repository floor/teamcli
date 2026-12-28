// Codex. The prompt is read from standard input. `exec resume` has no --sandbox and no --add-dir,
// so every setting goes through -c, on the first turn and on the later ones alike.
//
// Its event lines are those of its public documentation, and its limit was recorded on
// 2026-12-16. No full turn has run yet: the account is at its limit until 21 December, so whether
// a resumed or an interrupted turn keeps its context and its profile is open (design, question 1).
// It never names the model that ran.
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { sanitizeAttentionDetail } from '../state-hooks.ts';
import type { CliAdapter, Launch, RunEvent } from './adapter.ts';
import { callLine, explicitContext, failure, json, number, object, stepContextUsed, string, sum } from './json.ts';
import { closedPaths } from './rules.ts';

/** A TOML string. JSON's escapes are a part of TOML's. */
const toml = (text: string): string => JSON.stringify(text);

// Codex protects Git metadata even beneath writable roots. Name just the linked
// worktree's index and HEAD, its branch and log, and the objects and locks Git needs.
function gitWrites({ cwd, write, role, gitDir }: Launch): string[] {
  // Linux builds a mount tree beneath every writable root. Git's index,
  // ref and log are files, so even reading instructions failed with ENOTDIR.
  // Never substitute their parent directories, which include unrelated refs.
  if (process.platform === 'linux') return [];
  if (!gitDir || !write.includes(cwd) || !role.run.includes('git')) return [];
  try {
    const common = realpathSync(gitDir);
    const file = join(realpathSync(cwd), '.git');
    if (basename(common) !== '.git' || !lstatSync(file).isFile()) return [];
    const pointer = /^gitdir: (.+)$/.exec(readFileSync(file, 'utf8').trim());
    if (!pointer) return [];
    const own = realpathSync(resolve(cwd, pointer[1]!));
    if (dirname(own) !== join(common, 'worktrees')) return [];
    if (!lstatSync(join(own, 'HEAD')).isFile() || !lstatSync(join(own, 'gitdir')).isFile()) return [];
    const back = readFileSync(join(own, 'gitdir'), 'utf8').trim();
    if (resolve(own, back) !== file) return [];
    const head = readFileSync(join(own, 'HEAD'), 'utf8').trim();
    const ref = /^ref: (refs\/heads\/[A-Za-z0-9._/-]+)$/.exec(head)?.[1];
    if (!ref || ref.split('/').some(part => !part || part.startsWith('.') || part.endsWith('.lock'))) return [];
    const local = ['index', 'index.lock', 'HEAD.lock', 'logs/HEAD', 'COMMIT_EDITMSG', 'AUTO_MERGE.lock'];
    const files = ['objects', ref, ref + '.lock', 'logs/' + ref, 'packed-refs.lock',
      ...local.map(name => join(relative(common, own), name))];
    for (const path of files) {
      let parent = common;
      for (const part of path.split('/')) {
        parent = join(parent, part);
        if (lstatSync(parent, { throwIfNoEntry: false })?.isSymbolicLink()) return [];
      }
    }
    return files.map(name => join(common, name));
  } catch {
    // Missing or unreadable metadata gives no extra write access.
    return [];
  }
}

/**
 * What confines the seat: the whole disk readable except the closed folders, and only its own
 * folders writable. The network must be on, or it could not reach TeamCLI (design, section 8).
 * Codex has no list of commands: any command runs, inside this.
 */
function profile(launch: Launch): string[] {
  const { write, ghDir } = launch;
  const rules: [string, string][] = [
    [':root', 'read'], [':tmpdir', 'write'],
    ...[...write, ...gitWrites(launch), ...(ghDir ? [ghDir] : [])].map((folder): [string, string] => [folder, 'write']),
    ...closedPaths().map((folder): [string, string] => [folder, 'deny']),
  ];
  return [
    'default_permissions="team"',
    `permissions.team.filesystem={${rules.map(([path, access]) => `${toml(path)}=${toml(access)}`).join(',')}}`,
    'permissions.team.network={enabled=true}',
  ];
}

export const codex: CliAdapter = {
  command: 'codex',
  signIn: 'codex login',
  interrupts: false,

  argv(launch) {
    const { recipe, role, effort, bypass, conversation } = launch;
    const settings = [
      `model=${toml(recipe.model)}`, 'approval_policy="never"', 'features.hooks=false',
      ...(effort ? [`model_reasoning_effort=${toml(effort)}`] : []),
      ...(role.brief ? [`developer_instructions=${toml(role.brief)}`] : []),
      ...(bypass ? ['default_permissions=":danger-full-access"'] : profile(launch)),
    ];
    return [
      'exec', ...(conversation.resume ? ['resume', conversation.id] : []),
      '--json', '--skip-git-repo-check', ...settings.flatMap((setting) => ['-c', setting]), '-',
    ];
  },

  env: () => ({}),

  parse(text): RunEvent[] {
    const line = json(text);
    if (line === null) return [];
    if (line.type === 'thread.started') return [{ type: 'started', conversation: string(line.thread_id), model: null }];
    if (line.type === 'turn.completed') {
      const context = explicitContext(line);
      return [{
        type: 'ended', outcome: 'done', text: '', tokens: sum(object(line.usage), ['input_tokens', 'output_tokens']),
        ...(context ? { context } : {}),
      }];
    }
    if (line.type === 'turn.failed') {
      const error = string(object(line.error).message);
      return [{ type: 'ended', outcome: failure(error), text: error, tokens: 0 }];
    }
    const payload = line.type === 'event_msg' ? object(line.payload) : line;
    const payloadType = string(payload.type);
    if (
      payloadType === 'exec_approval_request'
      || payloadType === 'apply_patch_approval_request'
      || payloadType === 'approval_request'
      || payloadType === 'request_user_input'
      || payloadType === 'elicitation_request'
      || payloadType === 'permission_request'
    ) {
      return [{ type: 'attention', detail: sanitizeAttentionDetail(payloadType) }];
    }
    if (payloadType === 'token_count') {
      const info = object(payload.info);
      const last = object(info.last_token_usage);
      const contextUsed = stepContextUsed(last, ['input_tokens', 'cached_input_tokens']) ?? number(last.total_tokens);
      const contextLimit = number(info.model_context_window);
      if (contextUsed !== null && contextLimit !== null && contextLimit > 0) {
        return [{ type: 'activity', contextUsed: Math.round(contextUsed), contextLimit: Math.round(contextLimit) }];
      }
    }
    const item = object(line.item);
    const said = line.type === 'item.completed' && item.type === 'agent_message' ? string(item.text) : '';
    return [{ type: 'activity', ...(said ? { said } : {}) }];
  },

  show(text) {
    const line = json(text);
    const item = object(line?.item);
    if (line?.type === 'item.completed' && item.type === 'agent_message') return string(item.text) || null;
    return line?.type === 'item.started' && item.type === 'command_execution' ? callLine('shell', item) : null;
  },

  lostConversation: (text) => /(session|thread|conversation|rollout).{0,60}not found|no (saved )?(session|thread|conversation|rollout) found/i.test(text),
};
