import { describe, expect, test } from 'bun:test';
import {
  modelDiffers, positiveModelObservation, recordSignedModel,
  signedSeatModel, signedSeatModelObservation,
} from '../src/status/statusline.ts';

const GLM = { cli: 'claude-code', model: 'GLM', version: '5.3', launch: '/synthetic/claude-glm.sh' };
const DEEPSEEK = {
  cli: 'claude-code', model: 'DeepSeek Flash', version: 'V4.1',
  launch: 'zsh /synthetic/as-account.sh zsh /synthetic/claude-deepseek.sh',
};
const frame = (field: string, width = 48) => [
  'A completed synthetic turn.', '─'.repeat(width), '❯ ', '─'.repeat(width),
  `  main · /synthetic/project · ${field} · S: $0.1`, '',
].join('\n');

describe('provider ids in the closing composer footer', () => {
  test('a complete provider id is measured for both a direct CLI and a proven wrapper', () => {
    for (const launch of ['claude', GLM.launch]) {
      const seat = { ...GLM, launch };
      const reading = signedSeatModelObservation(seat, frame('glm-5.3'));
      const source = launch === 'claude' ? 'screen' : 'provider';
      expect(reading).toEqual({ source, model: { model: 'GLM', version: '5.3' }, fields: { model: source, version: source } });
      expect(positiveModelObservation(reading)).toBe(true);
    }
  });

  test('a different ordered version contradicts the declaration, including a cut suffix', () => {
    for (const field of ['glm-5.5', 'glm-5.5…', 'glm-3.5']) {
      const reading = signedSeatModelObservation(GLM, frame(field));
      expect(modelDiffers(reading.model, GLM), field).toBe(true);
      // An ellipsis cannot establish a full observed version for drift repair.
      expect(positiveModelObservation(reading), field).toBe(!field.endsWith('…'));
    }
  });

  test('a cut inside the last numeric token cannot contradict a longer declared token', () => {
    const seat = { ...GLM, version: '5.30' };
    const reading = signedSeatModelObservation(seat, frame('glm-5.3…'));
    expect(positiveModelObservation(reading)).toBe(false);
    expect(modelDiffers(signedSeatModel(seat, frame('glm-5.3…')), seat)).toBe(false);
  });

  test('an exact version followed by a cut never proves a full match or a missing variant', () => {
    for (const [seat, field] of [[GLM, 'glm-5.3…'], [DEEPSEEK, 'deepseek-v4.1…']] as const) {
      const reading = signedSeatModelObservation(seat, frame(field));
      expect(reading.model).toBeNull();
      expect(reading.fields).toEqual({ model: 'provider', version: 'unread' });
      expect(positiveModelObservation(reading)).toBe(false);
      expect(modelDiffers(signedSeatModel(seat, frame(field)), seat)).toBe(false);
    }
  });

  test('an opening rule and a prompt-body imitation do not establish a footer', () => {
    const screen = ['─'.repeat(48), '❯ explain:', '  main · /synthetic/project · glm-5.5'].join('\n');
    expect(signedSeatModelObservation(GLM, screen).source).toBe('declaration');
    expect(modelDiffers(signedSeatModel(GLM, screen), GLM)).toBe(false);
  });

  test('a transcript rule without a framed composer does not establish a footer', () => {
    const screen = ['An example:', '─'.repeat(48), '  main · /synthetic/project · glm-5.5', '❯ '].join('\n');
    expect(signedSeatModelObservation(GLM, screen).source).toBe('declaration');
  });

  test('different rule widths do not establish a closing composer', () => {
    expect(signedSeatModelObservation(GLM, frame('glm-5.5').replace('─'.repeat(48), '─'.repeat(24))).source)
      .toBe('declaration');
  });

  test('the first footer wins over a later imitation at narrow and wide widths', () => {
    for (const width of [24, 120]) {
      const reading = signedSeatModelObservation(GLM, frame('glm-5.3', width) + '\n  other · folder · glm-5.5');
      expect(positiveModelObservation(reading)).toBe(true);
      expect(modelDiffers(reading.model, GLM)).toBe(false);
    }
  });

  test('a letter-bearing model word stays name evidence before the version', () => {
    const seat = { ...GLM, model: 'GLM 2B', version: '2.5' };
    const partial = signedSeatModelObservation(seat, frame('glm-2b…'));
    expect(partial.model).toBeNull();
    expect(partial.fields).toEqual({ model: 'provider', version: 'unread' });
    expect(positiveModelObservation(partial)).toBe(false);
    const full = signedSeatModelObservation(seat, frame('glm-2b-2.5'));
    expect(positiveModelObservation(full)).toBe(true);
    expect(modelDiffers(full.model, seat)).toBe(false);
  });

  test('a truncated family is visible evidence, never a borrowed version or a drift', () => {
    const reading = signedSeatModelObservation(DEEPSEEK, frame('deepseek-flas…'));
    expect(reading).toEqual({ source: 'provider', model: null, fields: { model: 'provider', version: 'unread' }, seen: 'deepseek-flas…' });
    expect(positiveModelObservation(reading)).toBe(false);
    expect(signedSeatModel(DEEPSEEK, frame('deepseek-flas…'))).toBeNull();
  });

  test('a fully visible other provider is a contradiction', () => {
    expect(modelDiffers(signedSeatModel(DEEPSEEK, frame('other-v9.2-chat')), DEEPSEEK)).toBe(true);
  });

  test('a missing footer remains unobserved, with the wrapper declaration labelled', () => {
    const reading = signedSeatModelObservation(DEEPSEEK, 'A synthetic turn without a footer.');
    expect(reading.source).toBe('declaration');
    expect(reading.fields).toEqual({ model: 'declaration', version: 'declaration' });
    expect(positiveModelObservation(reading)).toBe(false);
    expect(signedSeatModel({ ...DEEPSEEK, launch: 'claude' }, 'No footer.')).toBeNull();
  });

  test('native Claude footer behavior is unchanged for wrapper and direct launches', () => {
    expect(signedSeatModel(GLM, frame('Opus 5.5'))).toEqual({ model: 'GLM', version: '5.3' });
    expect(signedSeatModel({ ...GLM, launch: 'claude' }, frame('Opus 5.5')))
      .toEqual({ model: 'Claude Opus', version: '5.5' });
  });

  test('recorded launch provenance wins over a changed file declaration', () => {
    expect(recordSignedModel(GLM, { cli: 'claude-code', launch: 'unknown-launcher' }, frame('glm-5.3'))).toBeNull();
    expect(recordSignedModel(GLM, { cli: 'claude-code', launch: 'claude' }, frame('glm-5.5')))
      .toEqual({ model: 'glm', version: '5.5' });
  });
});
