// Mistral, through `vibe`. It reads its prompt from a file and prints one JSON array at the end,
// so a seat on it shows `starting` until its turn is over.
//
// From its help (3.1.4) and one turn recorded on 2026-12-16: an array that holds `sessionId` and the
// assistant's text. The rest is open (design, questions 2, 3 and 5): the model it ran, its limit,
// and whether a resume or an interrupt keeps the context. It can name the tools a seat may use, not
// the commands. It has no option that adds to its system prompt, so the brief opens the first
// message of a conversation. `vibe` finds its key by itself; TeamCLI never reads it.
import type { CliAdapter, RunEvent } from './adapter.ts';
import { explicitContext, failure, list, string } from './json.ts';

/** The text of one message, whether it is a string or a list of parts. */
const textOf = (content: unknown): string => string(content) || list(content).map((part) => string(part.text)).join('');

export const vibe: CliAdapter = {
  command: 'vibe',
  signIn: 'vibe --setup',
  interrupts: false,
  whole: true,

  argv({ recipe, role, effort, bypass, read, write, cwd, conversation, promptFile }) {
    const folders = [...new Set([...read, ...write])].filter((folder) => folder !== cwd);
    return [
      '--prompt-file', promptFile, '--output', 'json', '--trust',
      ...(bypass ? ['--auto-approve'] : ['--approval-policy', 'accept-edits']),
      ...(role.extra.vibe ?? []).flatMap((tool) => ['--enabled-tools', tool]),
      ...folders.flatMap((folder) => ['--add-dir', folder]),
      // A conversation keeps the model and the effort it began with.
      ...(conversation.resume ? ['--resume', conversation.id] : ['--model', recipe.model, ...(effort ? ['--thinking', effort] : [])]),
    ];
  },

  env: () => ({}),

  input: (text, { role, conversation }) => (conversation.resume || role.brief === '' ? text : `${role.brief}\n\n---\n\n${text}`),

  parse(text): RunEvent[] {
    let document: unknown;
    try {
      document = JSON.parse(text);
    } catch {
      const error = text.trim().slice(0, 2000);
      return error === '' ? [] : [{ type: 'ended', outcome: failure(error), text: error, tokens: 0 }];
    }
    const entries = Array.isArray(document) ? list(document) : list([document]);
    const conversation = entries.map((entry) => string(entry.sessionId)).find((id) => id !== '');
    const answer = entries.filter((entry) => entry.role === 'assistant').map((entry) => textOf(entry.content) || string(entry.text)).findLast((one) => one !== '');
    const error = entries.map((entry) => string(entry.error) || string(entry.message)).find((one) => one !== '') ?? 'vibe gave no answer';
    const context = entries.map(explicitContext).findLast((one) => one !== null) ?? null;
    return [
      ...(conversation === undefined ? [] : [{ type: 'started', conversation, model: null } as const]),
      answer === undefined
        ? { type: 'ended', outcome: failure(error), text: error, tokens: 0, ...(context ? { context } : {}) }
        : { type: 'ended', outcome: 'done', text: answer, tokens: 0, ...(context ? { context } : {}) },
    ];
  },

  show: () => null,

  lostConversation: (text) => /session.{0,60}not found|no session/i.test(text),
};
