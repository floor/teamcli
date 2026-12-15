// Inline mail from one proven MCP seat. No tool argument can supply caller identity, a file,
// an owner card, a client grant, or CLI options. Commands retain their ordinary admission.
import { realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { runAck } from '../commands/ack.ts';
import { runReply } from '../commands/reply.ts';
import { runSend, type SendHost } from '../commands/send.ts';
import type { TeamFile } from '../file/types.ts';
import type { Io } from '../io.ts';
import { folderOfDrop } from '../send/drop-folder.ts';
import { readSealedRecord, recordAuthOfSealed } from '../send/record.ts';
import { isTalkyCarrierEnabled } from '../send/talky-route.ts';
import { messageKeyState } from '../store/keys.ts';
import { inboxFolderHeld, messageNameOk } from './inbox.ts';

export const INLINE_MAIL_BYTES = 256 * 1024;
export const MAIL_TOOLS = ['inbox_ack', 'inbox_reply', 'inbox_send'] as const;
export type MailTool = (typeof MAIL_TOOLS)[number];
export const isMailTool = (name: unknown): name is MailTool => MAIL_TOOLS.some(tool => tool === name);
export type MailContext = {
  root: string; home: string; session: string; seat: string; dropDir: string;
  loadTeam(): TeamFile | null;
  alive(): string | null;
  /** Returns a freshly proven seat caller, never the incoming JSON's identity or environment. */
  commandIo(): Io | null;
  send: SendHost;
};
const error = (text: string) => ({ content: [{ type: 'text', text }], isError: true });
const result = (text: string) => ({ content: [{ type: 'text', text }] });
const unavailable = () => error('No delivered message with that id is available to this seat.');

export const MAIL_TOOL_SCHEMAS = [
  { name: 'inbox_ack', description: 'Acknowledge one message delivered to this seat, by its exact id.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false } },
  { name: 'inbox_reply', description: 'Reply inline to one message delivered to this seat. Optional close closes its thread after the reply. At most 256 KiB of UTF-8 text; no files.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' }, message: { type: 'string', maxLength: INLINE_MAIL_BYTES }, close: { type: 'boolean' } }, required: ['id', 'message'], additionalProperties: false } },
  { name: 'inbox_send', description: 'Send inline to seat, seat@team or seat@team@node as this seat through team send and all its ordinary admission gates. The optional node selects an existing machine route, never new authority. Declare Work-Kind in the body when required. At most 256 KiB of UTF-8 text; no files.',
    inputSchema: { type: 'object', properties: { to: { type: 'string', description: 'seat, seat@team or seat@team@node; node is a lowercase machine name (letters, digits, dots and dashes), at most 63 characters.' }, message: { type: 'string', maxLength: INLINE_MAIL_BYTES }, subject: { type: 'string' } }, required: ['to', 'message'], additionalProperties: false } },
];

/** Only this seat's two mail trees and own archives are searched. A missing, foreign, malformed
 * or tampered message has the same response, so another seat's id is never an existence oracle. */
function deliveredHere(context: MailContext, id: string): boolean {
  try {
    if (!inboxFolderHeld(context.root, context.session, context.seat)) return false;
    const path = join(folderOfDrop(context.dropDir, id), id);
    const read = readSealedRecord(path);
    const key = messageKeyState(context.home);
    if (!read.ok || !read.sealed || key.kind !== 'key') return false;
    const auth = recordAuthOfSealed(read.sealed, key.key);
    if (auth.kind !== 'ok') return false;
    const payload = auth.value.payload;
    const canonical = (path: string) => { try { return realpathSync(path); } catch { return resolve(path); } };
    return payload.id === id && payload.to === context.seat && payload.session === context.session
      && canonical(payload.root) === canonical(context.root);
  } catch { return false; }
}

export async function runInboxMail(name: MailTool, raw: unknown, context: MailContext): Promise<unknown> {
  const stale = context.alive();
  if (stale !== null) return error(stale);
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return error(`${name} needs an argument object`);
  const args = raw as Record<string, unknown>;
  const allowed = name === 'inbox_send' ? ['to', 'message', 'subject'] : name === 'inbox_reply' ? ['id', 'message', 'close'] : ['id'];
  if (Object.keys(args).some(key => !allowed.includes(key))) return error(`${name} takes only ${allowed.join(', ')}; caller and file overrides are not allowed`);
  if (name !== 'inbox_ack') {
    if (typeof args.message !== 'string' || args.message.trim() === '') return error(`${name} needs non-empty inline message text`);
    if (args.subject !== undefined && typeof args.subject !== 'string') return error('subject must be inline text');
    if (Buffer.byteLength(args.message, 'utf8') + Buffer.byteLength(typeof args.subject === 'string' ? args.subject : '', 'utf8') > INLINE_MAIL_BYTES) {
      return error('inline mail exceeds the 256 KiB UTF-8 text cap; nothing was written');
    }
  }
  if (name === 'inbox_send') {
    if (typeof args.to !== 'string' || args.to.length > 512 || !/^[A-Za-z0-9_][A-Za-z0-9_.-]*(?:@[A-Za-z0-9_][A-Za-z0-9_.-]*(?:@[a-z0-9][a-z0-9.-]{0,62})?)?$(?![\s\S])/.test(args.to)) return error('to must name one seat, seat@team or seat@team@node, never a CLI option');
  } else {
    if (typeof args.id !== 'string' || !messageNameOk(args.id)) return unavailable();
    if (args.close !== undefined && typeof args.close !== 'boolean') return error('close must be a boolean');
  }
  const io = context.commandIo();
  if (!io || io.caller?.kind !== 'seat' || io.caller.name !== context.seat || io.caller.session !== context.session) return error('the inbox server cannot prove its bound seat; nothing was written');
  const team = context.loadTeam();
  if (!team) return error('the current team cannot be read; nothing was written');
  if (isTalkyCarrierEnabled({ home: context.home, root: context.root, team, env: io.env })) {
    return error('inline inbox mail refuses TalkyAI: its command shortcut does not yet enforce the ordinary admission gates; nothing was written');
  }
  if (name !== 'inbox_send' && !deliveredHere(context, args.id as string)) return unavailable();
  const again = context.alive();
  if (again !== null) return error(again);
  let out = ''; let err = '';
  // Pin the checked carrier for this operation. A late environment/config change cannot
  // divert a proven legacy call into the currently ungated TalkyAI shortcut.
  const command: Io = { cwd: context.root, env: { ...io.env, TALKYAI_CARRIER: '0' }, stdinIsTTY: false, caller: io.caller,
    stdout: text => { out += text; }, stderr: text => { err += text; } };
  try {
    let code: number;
    if (name === 'inbox_send') {
      // The command's trusted inline entry keeps the body out of option parsing without
      // changing its ordinary route or introducing a file/standard-input source.
      code = await runSend([args.to as string, ...(args.subject === undefined ? [] : [`--subject=${args.subject}`])], command, { ...context.send, inlineMessage: args.message as string });
      return code === 0 ? result((out + err).trim()) : error((err + out).trim() || 'team send refused');
    }
    if (name === 'inbox_ack') {
      code = await runAck([args.id as string], command, { home: context.home, now: context.send.now });
    } else {
      code = await runReply([args.id as string], command, { home: context.home, now: context.send.now, send: context.send, inlineMessage: args.message as string });
      if (code === 0 && args.close === true) {
        const changed = context.alive();
        if (changed !== null) return error(`reply sent; thread close refused: ${changed}`);
        code = await runReply([args.id as string, '--close'], command, { home: context.home, now: context.send.now, send: context.send });
        if (code !== 0) return error('reply sent; thread close refused for this seat');
      }
    }
    // The commands re-read and authenticate the record themselves. If it changed after our
    // scoped lookup, never return their broader lookup's foreign-recipient diagnostics.
    return code === 0 ? result(out.trim() || 'message acknowledged') : unavailable();
  } catch {
    return name === 'inbox_send' ? error('team send could not complete; no delivery was confirmed') : unavailable();
  }
}
