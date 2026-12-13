// The wrapper's model id is read off the one surface the CLI draws it on: the model line directly
// under the welcome box's version line (`▐▛███▛█ Claude Code v…`, then `▝▜██████▀ <id> · API Usage
// Billing`). A banner-shaped line anywhere else — a quoted example above the header, an older box
// left in the scrollback — is not the current surface, and a pane holding more than one header
// cannot say which conversation is current: it reads nothing. Unread is never a drift.
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { launchProgram } from '../src/launch/line.ts';
import { bannerModel, modelDiffers, positiveModelObservation, recordSignedModel, seatModel, signedSeatModel, signedSeatModelObservation, wrapperSeat } from '../src/status/statusline.ts';

const screen = (name: string) => readFileSync(join(import.meta.dir, 'fixtures/banner', name), 'utf8');
const capture = (path: string) => readFileSync(join(import.meta.dir, 'fixtures', path), 'utf8');

/** A wrapper seat: Claude Code behind a launcher named for the declared model. */
const GLM = { cli: 'claude-code', model: 'GLM', version: '5.3', launch: '/synthetic/claude-glm' };

const TOOLS = '~/.config/team/acme/tools';
const DEEPSEEK = {
  cli: 'claude-code', model: 'DeepSeek Flash', version: 'V4.1',
  launch: `zsh ${TOOLS}/as-account.sh zsh ${TOOLS}/claude-deepseek.sh`,
};
const providerFrame = (id: string) => ` ▐▛███▛█   Claude Code v2.1.302
▝▜██████▀  ${id} · API Usage Billing
 ▝▝   ▝▝   /synthetic/project

${'❯ '}
────────────────────────────────────────
  main · /synthetic/project
`;

describe('a provider launcher behind the account wrapper', () => {
  test('the nested launch reads the visible DeepSeek alias without inventing a measured version', () => {
    const frame = providerFrame('deepseek-flash');
    // The outer program remains the account script. Only model provenance follows its argv.
    expect(launchProgram(DEEPSEEK.launch)).toBe('as-account.sh');
    expect(bannerModel(frame)).toBe('deepseek-flash');
    expect(wrapperSeat(DEEPSEEK)).toBe(true);
    const expected = { model: 'DeepSeek Flash', version: 'V4.1' };
    expect(seatModel(DEEPSEEK, frame)).toEqual(expected);
    expect(signedSeatModel(DEEPSEEK, frame)).toEqual(expected);
    expect(recordSignedModel(DEEPSEEK, { cli: 'claude-code', launch: DEEPSEEK.launch }, frame)).toEqual(expected);
    const reading = signedSeatModelObservation(DEEPSEEK, frame);
    expect(reading).toEqual({ source: 'provider', model: expected, fields: { model: 'provider', version: 'declaration' } });
    expect(positiveModelObservation(reading)).toBe(false);
  });

  test('a different provider family or version remains a mismatch behind the account wrapper', () => {
    for (const id of ['deepseek-chat', 'deepseek-v4.2-flash', 'glm-5.3']) {
      const observed = recordSignedModel(DEEPSEEK, { cli: 'claude-code', launch: DEEPSEEK.launch }, providerFrame(id));
      expect(observed).not.toBeNull();
      expect(modelDiffers(observed!, DEEPSEEK)).toBe(true);
    }
    const native = recordSignedModel(DEEPSEEK, { cli: 'claude-code', launch: `zsh ${TOOLS}/as-account.sh claude` },
      providerFrame('deepseek-flash') + '  main · /synthetic/project · Opus 5.5\n');
    expect(native).toEqual({ model: 'Claude Opus', version: '5.5' });
    expect(modelDiffers(native!, DEEPSEEK)).toBe(true);
    expect(recordSignedModel(DEEPSEEK, { cli: 'claude-code', launch: 'claude' }, providerFrame('deepseek-flash'))).toBeNull();
  });

  test('an unrelated wrapper, argument, or opaque shell line does not prove a provider launcher', () => {
    const unknown = [
      `zsh ${TOOLS}/unknown-wrapper.sh zsh ${TOOLS}/claude-deepseek.sh`,
      `zsh ${TOOLS}/as-account.sh zsh ${TOOLS}/generic-wrapper.sh ${TOOLS}/claude-deepseek.sh`,
      `zsh ${TOOLS}/as-account.sh echo ${TOOLS}/claude-deepseek.sh`,
      `zsh ${TOOLS}/as-account.sh --provider=deepseek ${TOOLS}/claude-deepseek.sh`,
      `zsh ${TOOLS}/as-account.sh ANTHROPIC_MODEL=deepseek-flash zsh ${TOOLS}/claude-deepseek.sh`,
      `zsh ${TOOLS}/as-account.sh zsh ${TOOLS}/claude-kimi.sh`,
      `zsh ${TOOLS}/as-account.sh zsh $PROVIDER_LAUNCHER`,
      `${DEEPSEEK.launch}; echo other`,
      `${DEEPSEEK.launch} && echo other`,
      `${DEEPSEEK.launch} --model $(echo deepseek-flash)`,
      `zsh -c 'echo ${TOOLS}/as-account.sh zsh ${TOOLS}/claude-deepseek.sh'`,
    ];
    for (const launch of unknown) {
      const seat = { ...DEEPSEEK, launch };
      expect(wrapperSeat(seat), launch).toBe(false);
      expect(signedSeatModel(seat, providerFrame('deepseek-flash')), launch).toBeNull();
    }
  });
});

describe('the current header surface is the only banner reading', () => {
  test('a captured wrapper pane names its provider id on the model line', () => {
    // The retained wrapper capture draws the measured box with ANSI styling; the id is read off
    // its model line after the styling is stripped.
    expect(bannerModel(capture('exit-typing/claude-code-idle-ansi.txt'))).toBe('deepseek-flash');
    expect(bannerModel(capture('claude-code/2.1.302/idle.txt'))).toBeNull();
  });

  test('the model line directly under the one welcome header names the running model', () => {
    expect(bannerModel(screen('current.txt'))).toBe('glm-5.3');
    const running = signedSeatModel(GLM, screen('current.txt'));
    expect(running).toEqual({ model: 'GLM', version: '5.3' });
    expect(modelDiffers(running, GLM)).toBe(false);
  });

  test('a quoted example above the header is not the current model', () => {
    // The quote names an older version; the header under it is the one the pane draws now, so a
    // seat declaring the quoted version is read against the current model — a real difference,
    // and the current header's, never the quote's.
    expect(bannerModel(screen('quoted.txt'))).toBe('glm-5.3');
    const declared = { ...GLM, version: '5.2' };
    const running = signedSeatModel(declared, screen('quoted.txt'));
    expect(running).toEqual({ model: 'glm', version: '5.3' });
    expect(modelDiffers(running, declared)).toBe(true);
  });

  test('a stale box above the current one is ambiguous and reads nothing', () => {
    expect(bannerModel(screen('stale.txt'))).toBeNull();
    const running = signedSeatModel(GLM, screen('stale.txt'));
    expect(running).toEqual({ model: 'GLM', version: '5.3' });
    expect(modelDiffers(running, GLM)).toBe(false);
  });

  test('prose quoting an id, or naming the version, is not the surface', () => {
    // Two prose lines that quote a banner id, and no welcome box anywhere: the pane says nothing
    // about the model it runs, so the declaration stands and no drift is claimed.
    const quoted = 'Example from an old transcript: glm-5.2 · API Usage Billing\n\nCurrent header: glm-5.3 · API Usage Billing\n';
    expect(bannerModel(quoted)).toBeNull();
    expect(modelDiffers(signedSeatModel(GLM, quoted), GLM)).toBe(false);
    const prose = 'From the transcript, Claude Code v2.1.291 said:\nglm-5.2 · API Usage Billing\n';
    expect(bannerModel(prose)).toBeNull();
  });
});
