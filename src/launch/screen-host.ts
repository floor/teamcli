// One pure activity reading shared by launch readiness and stop preflights/rechecks.
// A profile-proven empty prompt survives an unknown host word; explicit busy words hold.
// This is evidence, never authority: callers still prove process, ownership and composer.
import { herdrUnreliable } from '../profiles/index.ts';
import type { Screen } from '../watch/screen.ts';

export type ComposerEvidence = 'empty' | 'draft' | 'unread';
export type ScreenHostReading = {
  decision: 'free' | 'working' | 'blocked' | 'unsent' | 'unknown';
  source: 'screen' | 'terminal-host' | 'profile';
  reason: string;
  composer: ComposerEvidence;
};

/** An idle profile classification proves its empty composer; unread/home frames do not. */
export function composerEvidence(kind: Screen['kind']): ComposerEvidence {
  return kind === 'idle' ? 'empty' : kind === 'unsent' ? 'draft' : 'unread';
}

export function readScreenHost(input: {
  cli?: string;
  kind: Screen['kind'];
  status: string | null | undefined;
  composer?: ComposerEvidence;
}): ScreenHostReading {
  const { kind, status } = input;
  const composer = input.composer ?? composerEvidence(kind);
  const read = (decision: ScreenHostReading['decision'], source: ScreenHostReading['source'], reason: string): ScreenHostReading =>
    ({ decision, source, reason, composer });
  if (kind === 'unsent' || composer === 'draft') return read('unsent', 'screen', 'holds unsent text in its input box');
  if (kind === 'working') return read('working', 'screen', 'shows a running turn');
  if (kind === 'unknown') return read('unknown', 'screen', 'shows a screen the profile does not recognise');
  if (kind === 'scroll back') return read('unknown', 'screen', 'has its composer hidden by scrollback');
  if (kind !== 'idle' && kind !== 'home') return read('blocked', 'screen', `shows a ${kind} screen`);
  if (status === 'working') return read('working', 'terminal-host', 'the terminal host reports a running turn');
  if (status === 'blocked') return read('blocked', 'terminal-host', 'the terminal host reports a blocked seat');
  if (kind === 'home') return read('free', 'screen', 'shows the complete home screen');
  if (composer !== 'empty') return read('unknown', 'screen', 'has no proven empty composer');
  if (status === 'idle' || status === 'done' || status === 'unknown') return read('free', 'screen', 'shows its recognized empty prompt');
  if (herdrUnreliable(input.cli)) return read('free', 'profile', 'the profile uses its empty prompt instead of the host word');
  return read('unknown', 'terminal-host', status == null || status === ''
    ? 'has no readable terminal host status' : 'has an unrecognized terminal host status');
}
