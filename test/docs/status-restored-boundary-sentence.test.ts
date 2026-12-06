// The status page's STATE and binding sections, word for word: the closed set a row's state is
// spelled from, how a pass binds a seat to its pane, what a pane herdr resumed reads, the repair
// forms, and the rule that nothing either report says starts a seat. The words the page quotes
// are the code's own — built in src/status/compare.ts — so each is pinned on the page and to the
// source, and neither can drift from the other unnoticed.
import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'bun:test';
import { STATE_WORDS } from '../../src/status/compare.ts';

// Whitespace runs collapse before the match, so the sentences survive line wrapping but not
// rewording: every other character is compared as written.
function prose(path: string): string {
  return readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\s+/g, ' ');
}

const PAGE = '../../docs/commands/status.md';
const COMPARE = '../../src/status/compare.ts';

describe('the status page STATE and binding sentences', () => {
  test('every word of the closed set is on the page, and the page names no word the code drops', () => {
    const page = prose(PAGE);
    for (const word of STATE_WORDS.filter((one) => one !== 'elsewhere')) expect(page).toContain(`\`${word}`);
    for (const gone of ['finished, not yet seen', 'restored, not launched by team', 'nothing is typed there']) {
      expect(page).not.toContain(gone);
      expect(prose(COMPARE)).not.toContain(`'${gone}'`);
    }
  });

  test('the binding rule stands, verbatim, and the source reads the binding through the one shared helper', () => {
    expect(prose(PAGE)).toContain(
      'Each pass binds a seat to its pane by the conversation its records bind — its registry record where one exists, the copy stored with its launch where none does — against the `agent_session` herdr reports for each pane.',
    );
    expect(prose(PAGE)).toContain(
      'The two records must agree: a record for another team, seat, CLI or herdr session, or a state naming another session than the record, binds nothing, and a state\'s copy never overrules a record it disagrees with.',
    );
    expect(prose(COMPARE)).toContain('continuitySessionOf(continuityIds, seat.name, recorded?.agent_session)');
  });

  test('a resumed pane is the seat while it runs the seat\'s CLI; the unnamed line is the code\'s own', () => {
    expect(prose(PAGE)).toContain('is the seat while it holds the seat\'s conversation, or, where no conversation is known on one side, while it is the pane the state recorded and runs the seat\'s own CLI: how the process started is launch history, never a row state.');
    expect(prose(PAGE)).toContain('`<seat>: the agent in <pane> is unnamed`');
    expect(prose(COMPARE)).toContain("is ${agent.name ? `named \"${agent.name}\"` : 'unnamed'}");
  });

  test('the repair forms and the no-start rule stand, verbatim', () => {
    const page = prose(PAGE);
    expect(page).toContain(
      '`team restart <seat> --abandon` for a seat that is not a lead while herdr still names that seat on the pane the state recorded, `look at the pane` where it does not, and, for a lead\'s own seat, a note naming what the pane runs and no difference at all.',
    );
    expect(page).toContain(
      'The flag is named in the repair, never assumed: a plain restart only leaves that pane as it is, and `--abandon` is what takes the process in front.',
    );
    expect(page).toContain('Nothing either report says starts a seat.');
  });
});
