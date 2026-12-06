// The owner's approval card (src/client/approval-card.ts): at most three plain lines, and the
// owner's rule for every one — a title that is an action verb and its object, a question that
// names who wants it and why and ends `OK?`, and a scope that names the team and says whether a
// permission changes. A card never carries a raw key, a path, a flag, `once` or the credential
// store's name; the record (request id, arguments, root, HEAD, hashes) stays in the request file
// and the audit folder, and `team approvals details` prints it.
//
// The kinds are read from the code, not from a list here: every OWNER_ACTIONS entry and every
// CARD_KINDS entry is rendered, so a kind added without a catalog template fails this file.

import { describe, expect, test } from 'bun:test';
import {
  CARD_KINDS, CARD_MAX_LINES, answerCard, cardLines, cardPrompt, cardWhole, grantCard, PROMPT_MAX, ownerActionCard, ownerActionDetails,
  teamCreateCard, teamCreateDetails, type ApprovalCard,
  ownerActionChange,
  promptCarriesChange,
} from '../src/client/approval-card.ts';
import { actionArgsHash, OWNER_ACTIONS, ownerActionSummary, type OwnerAction, type OwnerActionParams } from '../src/client/owner-action.ts';
import { GRANT_PROMPT_MAX } from '../src/client/grant-prompt.ts';
import { allowWords } from '../src/remote-main/record.ts';
import { teamCreateHash, type TeamCreateParams } from '../src/client/team-create.ts';

const HEAD = 'a'.repeat(40);
const HASH = 'b'.repeat(64);
const REQUEST_ID = `oa_${'ab'.repeat(12)}`;
const ROOT = '/synthetic/repo';
const WORDS = ['set', 'seats.lead', '{"role":"builder","cli":"fake"}'];

/** The first word of every title: an action verb, in plain words. */
const VERBS = ['Add', 'Approve', 'Change', 'Create', 'Forget', 'Import', 'Install', 'Issue', 'Migrate', 'Re-attach', 'Relaunch', 'Remove', 'Restart', 'Revoke', 'Send', 'Set', 'Start', 'Stop', 'Test', 'Turn', 'Use'];

/** The kinds whose answer changes more than the team's own running state. */
const CHANGING = new Set(['team-create', 'team-import', 'team-migrate', 'team-config', 'team-revoke-approval', 'team-general-grant']);

/** What no card line may ever carry, and the words for why it is refused. */
const BANNED: ReadonlyArray<readonly [RegExp | string, string]> = [
  [/\b(?:oa|tc|gr|am|gg)_[0-9a-f]{6,}\b/, 'a request id'],
  [/\b[0-9a-f]{12,}\b/, 'a hash or HEAD'],
  [/[{}[\]]/, 'a JSON shape'],
  [/":/, 'a JSON pair'],
  [/--/, 'a flag'],
  [/=/, 'a flag or assignment'],
  ['/', 'a path'],
  [/\b[a-z][a-z0-9_-]*\.[a-z][a-z0-9_-]/i, 'a raw key'],
  [/\bonce\b/i, 'the word once'],
  [/system-credential-store|keystore|keychain/i, "the credential store's name"],
];

function ownerParams(action: OwnerAction, over: Partial<OwnerActionParams> = {}): OwnerActionParams {
  return {
    kind: 'owner-action',
    actions: [action],
    root: ROOT,
    team: 'demo',
    head: HEAD,
    args: { [action]: actionArgsHash(action, WORDS) },
    words: { [action]: WORDS },
    requested_by: 'builder-5',
    ...over,
  };
}

function teamParams(): TeamCreateParams {
  return { kind: 'team-create', root: '/synthetic/docs', team: 'docs', head: HEAD };
}

/** The card's own faults, as sentences: a fourth line, an empty or long line, a banned word. */
function cardFaults(card: ApprovalCard): string[] {
  const lines = cardLines(card);
  const faults: string[] = [];
  if (lines.length > CARD_MAX_LINES) faults.push(`${lines.length} lines`);
  for (const line of lines) {
    if (line.trim() === '') faults.push('an empty line');
    if (line.length > 160) faults.push(`a line of ${line.length} characters: ${line}`);
    for (const [shape, what] of BANNED) if (typeof shape === 'string' ? line.includes(shape) : shape.test(line)) faults.push(`${what} on: ${line}`);
  }
  return faults;
}

describe('the approval card', () => {
  test('the complete owner relaunch card keeps its record out of the summary', () => {
    const action = 'team-owner-relaunch';
    const conversation = '8d692280-e575-4fa2-91fe-efd09421fb50';
    const launch = 'd'.repeat(64);
    const words = ['label=Atlas', 'seat=orchestrator', 'pane=w3:p1', `conversation=${conversation}`, `launch=${launch}`];
    const params = ownerParams(action, {
      requested_by: 'TeamCLI restore',
      args: { [action]: actionArgsHash(action, words) },
      words: { [action]: words },
      window: { created: '2026-12-02T10:00:00.000Z', expires_at: '2026-12-02T10:15:00.000Z' },
    });
    const card = ownerActionCard(params);
    expect(cardLines(card)).toEqual([
      'Relaunch Atlas',
      'TeamCLI restore wants to relaunch Atlas, resuming this conversation at the next empty idle prompt. OK?',
      'Team demo · no permission change',
    ]);
    expect(cardFaults(card)).toEqual([]);
    const summary = ownerActionSummary(params);
    expect(summary).toBe(cardLines(card).join(' — '));
    const details = ownerActionDetails({ request_id: REQUEST_ID, params, params_sha256: HASH }).join('\n');
    for (const field of [REQUEST_ID, ROOT, HEAD, HASH, conversation, launch, words.join(' ')]) {
      expect(summary).not.toContain(field);
      expect(details).toContain(field);
    }
    const prompt = cardPrompt(card);
    expect(prompt).toContain(`Resume ${conversation}`);
    expect(prompt).toContain('Ends 2026-12-02 10:15:00.000 UTC');
    expect(prompt.length).toBeLessThanOrEqual(PROMPT_MAX);
  });

  test('every owner action kind follows the rule, with the record only in the details', () => {
    for (const action of OWNER_ACTIONS) {
      const params = ownerParams(action);
      const card = ownerActionCard(params);
      expect(cardFaults(card), `${action}: ${cardLines(card).join(' | ')}`).toEqual([]);
      expect(VERBS, action).toContain(card.title.split(' ')[0]!);
      expect(card.question.endsWith('OK?'), `${action}: ${card.question}`).toBe(true);
      const scope = card.scope ?? '';
      if (action === 'development-mode') {
        // The one switch that is the machine's, not a team's: fixed words, no team.
        expect(scope).toBe('This Mac · all teams');
      } else if (action === 'team-daemon') {
        // The machine daemon is the machine's too, and names no team.
        expect(scope).toBe('This machine');
      } else if (action === 'team-entity-config') {
        // An entity's record is the entity's, not a team's.
        expect(scope).toBe('Entity demo · changes its record');
      } else if (action === 'team-remote-main') {
        // The entity's main orchestrator of another machine is the entity's word too.
        expect(scope).toBe('Entity demo · reached over ssh');
      } else if (action === 'team-send-grant') {
        // A send grant lives in this machine's grants folder, no team's.
        expect(scope).toBe('This machine · lets one sender reach one receiver');
      } else if (action === 'team-client-grant') {
        // The entity and reach are already in the grant's change line.
        expect(scope).toBe('');
      } else if (action === 'team-placed-seat-grant') {
        // The grant names an entity and changes what one placed seat may run there.
        expect(scope).toBe('Entity demo · grants lifecycle operations to a placed seat');
      } else if (action === 'team-register-reattach') {
        // A re-attach writes one seat's record of the team: its pane and process identity.
        expect(scope).toBe("Team demo · records one seat's pane");
      } else {
        expect(scope.startsWith('Team demo · '), `${action}: ${scope}`).toBe(true);
        expect(scope === 'Team demo · no permission change', `${action}: ${scope}`).toBe(!CHANGING.has(action));
      }
      // The same record, off the card: `team approvals details` and the owner page's fold print
      // it, the card never does.
      const details = ownerActionDetails({ request_id: REQUEST_ID, params, params_sha256: HASH }).join('\n');
      expect(details).toContain(REQUEST_ID);
      expect(details).toContain(ROOT);
      expect(details).toContain(HEAD);
      expect(details).toContain(WORDS.join(' '));
      expect(details).toContain(HASH);
      for (const line of cardLines(card)) {
        for (const part of [REQUEST_ID, ROOT, HEAD, HASH, WORDS.join(' ')]) expect(line).not.toContain(part);
      }
    }
  });

  test('the card says who wants it, why, and what changes', () => {
    expect(ownerActionCard(ownerParams('team-add'))).toEqual({
      title: 'Add a seat',
      question: 'builder-5 wants to add a seat. OK?',
      scope: 'Team demo · no permission change',
    });
    expect(ownerActionCard(ownerParams('team-add', { reason: 'the release review' }))).toEqual({
      title: 'Add a seat',
      question: 'builder-5 wants to add a seat for the release review. OK?',
      scope: 'Team demo · no permission change',
    });
    expect(ownerActionCard(ownerParams('team-config'))).toEqual({
      title: "Change the team's record",
      question: "builder-5 wants to change the team's record. OK?",
      scope: 'Team demo · changes the team file',
      change: `set "seats.lead" to ${JSON.stringify(WORDS[2])}`,
      configPrompt: 'Team demo — builder-5',
    });
    // A pane caller's label is `session/pane`: the card names the pane, never the path-shaped label.
    expect(ownerActionCard(ownerParams('team-up', { requested_by: 'teamcli/pane-2' })).question).toBe('pane-2 wants to start the team. OK?');
    // Two askers an overlapping request folded together are both named, in plain words.
    expect(ownerActionCard(ownerParams('team-up', { requested_by: 'builder-5, iris', requesters: ['builder-5', 'iris'] })).question).toBe('builder-5 and iris want to start the team. OK?');
  });

  test('the development-mode card says the exact words the owner fixed', () => {
    const card = (mode: string) => ownerActionCard(ownerParams('development-mode', { words: { 'development-mode': ['set', mode] } }));
    expect(card('local-fast')).toEqual({
      title: 'Turn on fast local development',
      question: 'Stop asking Touch ID for routine team changes on this Mac. OK?',
      scope: 'This Mac · all teams',
    });
    expect(card('pr-per-change')).toEqual({
      title: 'Use a pull request for every change',
      question: 'Ask for a pull request for every team change on this Mac. OK?',
      scope: 'This Mac · all teams',
    });
    expect(card('off')).toEqual({
      title: 'Turn off fast local development',
      question: 'Ask Touch ID again for routine team changes on this Mac. OK?',
      scope: 'This Mac · all teams',
    });
    for (const mode of ['local-fast', 'pr-per-change', 'off']) {
      expect(cardFaults(card(mode)), mode).toEqual([]);
    }
  });

  test('a bundled request joins its kinds in one card and names what changes', () => {
    const card = ownerActionCard(ownerParams('team-create', { actions: ['team-create', 'team-up'] }));
    expect(card).toEqual({
      title: 'Create a team, then start the team',
      question: 'builder-5 wants to create a team, then start the team. OK?',
      scope: 'Team demo · creates the team file',
    });
    expect(cardFaults(card), cardLines(card).join(' | ')).toEqual([]);
  });

  test('a team-create request and a grant render as cards too', () => {
    const params = teamParams();
    expect(teamCreateCard(params)).toEqual({
      title: 'Create a team',
      question: 'Create a team. OK?',
      scope: 'Team docs · creates the team file',
    });
    expect(teamCreateCard({ ...params, requested_by: 'builder-5', reason: 'the docs rewrite' })).toEqual({
      title: 'Create a team',
      question: 'builder-5 wants to create a team for the docs rewrite. OK?',
      scope: 'Team docs · creates the team file',
    });
    const details = teamCreateDetails({ request_id: `tc_${'cd'.repeat(12)}`, params, params_sha256: teamCreateHash(params) }).join('\n');
    expect(details).toContain('tc_cdcdcdcdcdcdcdcdcdcdcdcd');
    expect(details).toContain('/synthetic/docs');
    expect(details).toContain(HEAD);

    // A grant's question is the grant's own signing prompt — who, on which team, doing what,
    // for how long — and the card adds the answer's `OK?`. The prompt may name operations as
    // the grant does (`start/stop`), so it is not held to the card templates' no-slash rule.
    const grant = grantCard({ prompt: 'Allow Grok Bot on team floor: send to orchestrator. Expires 26 Jan 2027 08:22 (UTC).', master: false });
    expect(grant).toEqual({
      title: 'Issue a grant',
      question: 'Allow Grok Bot on team floor: send to orchestrator. Expires 26 Jan 2027 08:22 (UTC). OK?',
    });
    expect(grantCard({ prompt: 'x', master: true }).title).toBe('Issue a master grant');
    expect(grantCard({ prompt: 'x', up: true }).title).toBe('Issue a team grant');
    expect(grantCard({ prompt: 'x' })).toEqual({ title: 'Issue a grant', question: 'x. OK?' });
  });

  test('a reason is one short clause: folded, cut at a word, never a second line', () => {
    const long = 'the migration of every team record into the registry before the release candidate ships to the floor';
    const card = ownerActionCard(ownerParams('team-migrate', { reason: long }));
    expect(card.question).toBe('builder-5 wants to migrate the team for the migration of every team record into the registry before… OK?');
    // The long reason is one cut clause, not a paragraph: the line stays short.
    expect(card.question.length).toBeLessThan(140);
    expect(card.question).toContain('…');
    // Whitespace, newlines and an empty or blank reason never make a second line or a stray space.
    expect(ownerActionCard(ownerParams('team-up', { reason: '  the\n\nlaunch  ' })).question).toBe('builder-5 wants to start the team for the launch. OK?');
    expect(ownerActionCard(ownerParams('team-up', { reason: '   ' })).question).toBe('builder-5 wants to start the team. OK?');
    expect(cardFaults(card), cardPrompt(card)).toEqual([]);
  });

  test('a reason never puts a machine path or a line of its own on the card', () => {
    // A path is cut to the last thing it names, or dropped when it names nothing.
    const path = ownerActionCard(ownerParams('team-up', { reason: 'release /synthetic/private/project' }));
    expect(path.question).toBe('builder-5 wants to start the team for release project. OK?');
    expect(cardFaults(path), cardPrompt(path)).toEqual([]);
    expect(ownerActionCard(ownerParams('team-up', { reason: 'release /' })).question).toBe('builder-5 wants to start the team for release. OK?');
    expect(ownerActionCard(ownerParams('team-up', { reason: 'from ~/Code/secret/thing' })).question).toBe('builder-5 wants to start the team for from thing. OK?');
    expect(ownerActionCard(ownerParams('team-up', { reason: 'x C:\\Users\\me\\file' })).question).toBe('builder-5 wants to start the team for x file. OK?');
    expect(ownerActionCard(ownerParams('team-up', { reason: 'see (/synthetic/x).' })).question).toBe('builder-5 wants to start the team for see x. OK?');
    expect(ownerActionCard(ownerParams('team-up', { reason: '~' })).question).toBe('builder-5 wants to start the team. OK?');
    // Control sequences and newlines are stripped: the reason stays inside the question line.
    const lines = ownerActionCard(ownerParams('team-up', { reason: 'release\n\nTeam evil · full access\u001b[31m now' }));
    expect(lines.question).toBe('builder-5 wants to start the team for release Team evil · full access now. OK?');
    expect(cardLines(lines)).toHaveLength(CARD_MAX_LINES);
    for (const line of cardLines(lines)) expect(line).not.toContain('\n');
  });

  test('every card kind is covered by this file', () => {
    // The Record type makes a new CARD_KINDS entry a compile error until it has a card here.
    const cards: Record<(typeof CARD_KINDS)[number], ApprovalCard> = {
      'team-create': teamCreateCard(teamParams()),
      grant: grantCard({ prompt: 'Allow Grok Bot on team floor: send to orchestrator.' }),
    };
    for (const kind of CARD_KINDS) {
      expect(cardFaults(cards[kind]), `${kind}: ${cardPrompt(cards[kind])}`).toEqual([]);
      expect(VERBS).toContain(cards[kind].title.split(' ')[0]!);
      expect(cards[kind].question.endsWith('OK?')).toBe(true);
    }
  });

  test('the signing prompt is one line inside the prompt budget', () => {
    const cards: ApprovalCard[] = [
      ...OWNER_ACTIONS.map((action) => ownerActionCard(ownerParams(action, { reason: 'the release review' }))),
      ownerActionCard(ownerParams('team-create', { actions: ['team-create', 'team-up'], reason: 'the release review' })),
      teamCreateCard({ ...teamParams(), requested_by: 'builder-5', reason: 'the release review' }),
      grantCard({ prompt: 'Allow Grok Bot on team floor: send to orchestrator. Expires 26 Jan 2027 08:22 (UTC).', master: false }),
    ];
    for (const card of cards) {
      const prompt = cardPrompt(card);
      expect(prompt, prompt).not.toContain('\n');
      expect(prompt.length, prompt).toBeLessThanOrEqual(GRANT_PROMPT_MAX);
    }
  });

  test('the signing prompt names the answer: once, always until revoked, or deny', () => {
    const card = ownerActionCard(ownerParams('team-up'));
    expect(answerCard(card, 'once')).toEqual(card);
    expect(answerCard(card, 'always').scope).toBe('Team demo · always allows this, until revoked');
    expect(answerCard(card, 'deny').scope).toBe('Team demo · refused, nothing changes');
    const bundled = ownerActionCard(ownerParams('team-create', { actions: ['team-create', 'team-up'] }));
    expect(answerCard(bundled, 'always').scope).toBe('Team demo · always allows this, until revoked');
    expect(answerCard(bundled, 'deny').scope).toBe('Team demo · refused, nothing changes');
    for (const answered of [answerCard(card, 'always'), answerCard(card, 'deny'), answerCard(bundled, 'always')]) {
      expect(cardFaults(answered), cardPrompt(answered)).toEqual([]);
    }
  });

  test('the details carry the timestamp and the hash when the record has them', () => {
    const details = ownerActionDetails({ request_id: REQUEST_ID, params: ownerParams('team-up'), params_sha256: HASH, created: '2026-11-01T00:00:00.000Z', expires_at: null });
    const text = details.join('\n');
    expect(text).toContain('2026-11-01T00:00:00.000Z');
    expect(text).toContain('never');
    expect(text).toContain(HASH);
    expect(text).toContain('team-up: set seats.lead {"role":"builder","cli":"fake"}');
  });
});

const SERVER_ROOTS = ['/home/floor/repos/vlist', '/home/floor/repos/vlist.io', '/home/floor/teamtest',
  '/home/floor/repos/material-optimisation', '/home/floor/repos/material-conformance'];

for (const [name, roots, leaves, length] of [
  ['five measured checkouts', SERVER_ROOTS, '"vlist","vlist.io","material-optimisation","material-conformance"', 185],
  ['eight checkouts', [...SERVER_ROOTS, '/home/floor/repos/docs', '/home/floor/repos/floor', '/home/floor/repos/teamcli'], '"vlist","vlist.io","material-optimisation","material-conformance","docs","floor","teamcli"', 210],
] as const) {
  test(`daemon install for ${name} fits the Touch ID prompt whole at ${length} characters`, () => {
    const words = ['install', 'home=/home/floor', ...roots.map((root) => `registered=${root}`), 'effective-presence=on', 'effective-watch=on', 'effective-send-server=on'];
    const card = ownerActionCard(ownerParams('team-daemon', {
      team: 'daemon', machine: { id: 'm_1', name: 'hetzner' }, account: 'floor', words: { 'team-daemon': words },
    }));
    const change = `home "/home/floor"; teams now in "repos":${leaves};"teamtest";presence,watch,send-server`;
    expect(card.change).toBe(change);
    expect(card.scope).toBe('floor@hetzner');
    const answer = answerCard(card, 'once');
    const prompt = cardPrompt(answer);
    expect(prompt).toBe(`Install machine daemon — floor@hetzner — ${change}`);
    expect(prompt.length).toBe(length);
    expect(promptCarriesChange(answer)).toBe(true);
  });
}

test('absolute checkouts stay whole and cannot be mistaken for siblings', () => {
  const change = ownerActionChange('team-daemon', ['install', 'home=/home/floor', 'registered=/srv/other', 'registered=/home/floor/a, teamtest', 'registered=/home/floor2/x', 'registered=/srv/other2', 'registered=/home/floor/../outside'])!;
  expect(change.change).toContain('now "/srv/other";"a, teamtest";"/home/floor2/x";"/srv/other2";"/home/floor/../outside"');
});

test('two groups and a folder containing apparent separators have different signed displays', () => {
  const show = (...paths: string[]) => ownerActionChange('team-daemon', [
    'install', 'home=/home/floor', ...paths.map((path) => `registered=/home/floor/${path}`),
  ])!.change;
  const real = show('repos/a', 'repos/b', 'other/c', 'other/d');
  const lookalike = show('repos/a","b', 'other/c', 'other/d');
  expect(real).toBe('home "/home/floor"; teams now in "repos":"a","b";in "other":"c","d"');
  expect(lookalike).toContain(String.raw`"repos/a\",\"b";in "other":"c","d"`);
  expect(lookalike).not.toBe(real);
  expect(ownerActionChange('team-daemon', ['install', 'home=/home/floor', 'registered=a'])?.change)
    .toBe('home "/home/floor"; teams now path "a"');
  expect(show('a')).toBe('home "/home/floor"; teams now "a"');
});

test('a path cannot hide or turn around its own text, and a folder named ~ is not the home', () => {
  const change = ownerActionChange('team-daemon', ['install', 'home=/home/floor', 'registered=/home/floor/a-\u202egpj.exe', 'registered=/home/floor/b\u200bc', 'registered=/home/floor/d\u034fe', 'registered=/home/floor/f\u00a0g', 'registered=/home/floor/h\u3164i', 'registered=/home/floor/j\u2800k', 'registered=/home/floor/~/work'])!;
  expect(change.change).toMatch(/^[\x20-\x7e]+$/);
  expect(change.change).toContain('d\\u034fe');
  expect(change.change).toContain('"/home/floor/~/work"');
});

test('odd machine and account names stay distinct and quoted in the signing prompt', () => {
  const prompt = (name: string, account: string) => cardPrompt(answerCard(ownerActionCard(ownerParams('team-daemon', {
    machine: { id: 'm_1', name }, account, words: { 'team-daemon': ['install', 'home=/home/floor'] },
  })), 'once'));
  expect(prompt('hetz ner', 'flo or')).toContain(' — "flo or"@"hetz ner" — ');
  expect(prompt('hetz@ner', 'flo@or')).toContain(' — "flo@or"@"hetz@ner" — ');
  expect(prompt('hetzner', 'floor')).toContain(' — floor@hetzner — ');
  expect(prompt('hetzner\n', 'floor\n')).toContain(` — ${String.raw`"floor\n"@"hetzner\n"`} — `);
  expect(prompt('hetz\n\u202ener', 'Floor')).toContain(` — ${String.raw`"Floor"@"hetz\n\u202ener"`} — `);
});

test('the short daemon signing prompt names every effective flag and keeps the digest', () => {
  const words = ['install', 'home=/home/floor', `registered=/srv/${'x'.repeat(200)}`,
    'effective-presence=on', 'effective-watch=on', 'effective-send-server=on'];
  const answered = answerCard(ownerActionCard(ownerParams('team-daemon', {
    machine: { id: 'm_1', name: 'hetzner' }, account: 'floor', words: { 'team-daemon': words },
  })), 'once');
  expect(promptCarriesChange(answered)).toBe(false);
  const prompt = cardPrompt(answered);
  expect(prompt).toMatch(/^Install machine daemon — floor@hetzner — install, hosting the teams registered for this account \(1 now\), with presence, watch, send-server, digest [0-9a-f]{12}, shown in full on screen$/);
  expect(prompt.length).toBeLessThanOrEqual(GRANT_PROMPT_MAX);
});

test('the lead-key remote main prompt fits with the longest machine name, which the full card keeps whole', () => {
  // A machine name runs to 63 characters, and a default one is the host's own name: the prompt
  // must fit on any host, so the short form spells the start of a long name and marks the cut.
  const promptFor = (from: string) => {
    const words = allowWords({ entity: 'acme', seat: 'chief', team: 'acme', fromMachine: from,
      leadKeys: { from: 'a'.repeat(64), local: 'b'.repeat(64) } });
    const card = ownerActionCard(ownerParams('team-remote-main', {
      team: 'floor', account: 'floor', machine: { id: 'm_1', name: 'hetzner' },
      args: { 'team-remote-main': actionArgsHash('team-remote-main', words) }, words: { 'team-remote-main': words },
    }));
    return { card, prompt: cardPrompt(answerCard(card, 'once')) };
  };
  const longest = `m${'0123456789'.repeat(6)}ab`;
  expect(longest).toHaveLength(63);
  const long = promptFor(longest);
  expect(long.prompt.length, long.prompt).toBeLessThanOrEqual(PROMPT_MAX);
  expect(long.prompt).toContain(`chief@acme on ${longest.slice(0, 21)}... and placed leads of acme over SSH`);
  expect(long.prompt).toContain('peer key aaaaaaaaaaaa, local key bbbbbbbbbbbb');
  expect(long.card.change).toContain(`"${longest}"`);
  const short = promptFor('mac-mini');
  expect(short.prompt).toContain('chief@acme on mac-mini and placed leads of acme over SSH');
  expect(short.prompt.length).toBeLessThanOrEqual(PROMPT_MAX);
});

describe('exact config approval prompts', () => {
  const remote = { root: '/home/runner/repos/demo.io', team: 'demo.io', account: 'runner', machine: { id: `m_${'1'.repeat(24)}`, name: 'build-host' } };
  const requested = (path: string, raw: string) => ownerActionCard(ownerParams('team-config', {
    ...remote,
    requested_by: "unplaced (this machine's owner signs on another machine, and a terminal here is not the owner)",
    words: { 'team-config': ['set', path, raw] },
  }));

  test('the exported trust request shape fits with every new folder and the full requester reason stays on the card', () => {
    const card = requested('trust', '[/home/runner/.config/team/lobbies/runner, /home/runner/.config/team/lobby, /home/runner/repos/demo.io, /home/runner/worktrees/demo.io]');
    const prompt = cardPrompt(answerCard(card, 'once'));
    expect(prompt).toBe('Team demo.io on runner@build-host — an unplaced call — set "trust" to ["~/.config/team/lobbies/runner", "~/.config/team/lobby", "~/repos/demo.io", "~/worktrees/demo.io"] (home "/home/runner")');
    expect(prompt.length).toBeLessThanOrEqual(PROMPT_MAX);
    expect(cardWhole(card)).toContain("unplaced (this machine's owner signs on another machine, and a terminal here is not the owner)");
    expect(cardPrompt(answerCard(card, 'deny'))).toBe(`refused, nothing changes — ${prompt}`);
    expect(cardPrompt(answerCard(card, 'always'))).toBe(`always allows this, until revoked — ${prompt}`);
  });

  test('quotes and escapes hostile values and keeps paths outside the home whole', () => {
    const value = [
      '/home/runner/inside',
      '/home/runner-neighbor/a"b' + String.fromCharCode(10, 0x202e) + 'c',
      '/home/runner/../outside',
    ];
    const card = requested('trust', JSON.stringify(value));
    const change = card.change!;
    expect(change).toContain('"~/inside"');
    expect(change).toContain(String.raw`"/home/runner-neighbor/a\"b\n\u202ec"`);
    expect(change).toContain('"/home/runner/../outside"');
    expect(change).not.toMatch(/[^ -~]/);

    const literal = requested('trust', '[/home/runner/a, ~/a, /home/runner/a]');
    expect(literal.change).toBe('set "trust" to ["/home/runner/a", "~/a", "/home/runner/a"]');

    const label = requested('seats.demo.env.LABEL', 'a"b' + String.fromCharCode(10, 0x202e) + 'c');
    expect(label.change).toBe(String.raw`set "seats.demo.env.LABEL" to "a\"b\n\u202ec"`);
  });

  test('set and unset name the whole entity key and file', () => {
    const file = 'file=/home/runner/.config/team/entities.yaml';
    const entity = (words: string[]) => ownerActionCard(ownerParams('team-entity-config', {
      ...remote,
      team: 'demo',
      words: { 'team-entity-config': words },
    }));
    expect(cardPrompt(entity(['set', 'demo.names.pool', '[one, two]', file]))).toBe(
      'Entity demo on runner@build-host — builder-5 — set "demo.names.pool" to ["one", "two"] in "~/.config/team/entities.yaml" (home "/home/runner")',
    );
    expect(cardPrompt(entity(['unset', 'demo.worktrees', file]))).toBe(
      'Entity demo on runner@build-host — builder-5 — unset "demo.worktrees" in "~/.config/team/entities.yaml" (home "/home/runner")',
    );
    const unset = ownerActionCard(ownerParams('team-config', { words: { 'team-config': ['unset', 'seats.demo.delivery_order'] } }));
    expect(cardPrompt(unset)).toBe('Team demo — builder-5 — unset "seats.demo.delivery_order"');
  });

  test('an oversized list is still rendered complete, without a signing summary', () => {
    const values = Array.from({ length: 24 }, (_, n) => `/outside/path-${n}`);
    const card = requested('trust', JSON.stringify(values));
    const prompt = cardPrompt(answerCard(card, 'once'));
    expect(prompt.length).toBeGreaterThan(PROMPT_MAX);
    expect(card.changeShort).toBeUndefined();
    expect(prompt.endsWith(`set "trust" to [${values.map((value) => JSON.stringify(value)).join(', ')}]`)).toBe(true);
  });
});
