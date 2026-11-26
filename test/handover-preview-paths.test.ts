import { afterEach, describe, expect, test } from 'bun:test';
import { messageFirstLine, setPreviewWorkspacesForTest, wrapCopy } from '../src/queue/handover.ts';

// A delivered copy's first line is what a reader sees at a glance; the machine's part of a file
// path there pushes the content out of view. The preview shows a path relative to the workspace
// its teams live in; the body under the first line keeps it whole.
const sender = { name: 'Polydamas', label: 'Polydamas @material' };
const home = process.env.HOME ?? '';

afterEach(() => setPreviewWorkspacesForTest(null));

describe('the first line shows paths without the machine part', () => {
  test('a path in the workspace is shown relative to it', () => {
    setPreviewWorkspacesForTest(['/srv/acme', '/srv']);
    expect(messageFirstLine(sender, 'Wrote `/srv/acme/briefs/material/sensor-report.md` for review.'))
      .toBe('Polydamas @material: Wrote `briefs/material/sensor-report.md` for review.');
  });

  test('a home-relative path in the workspace is shown the same way', () => {
    setPreviewWorkspacesForTest([`${home}/work`]);
    expect(messageFirstLine(sender, 'See ~/work/briefs/handover-2026-11-26.md now'))
      .toBe('Polydamas @material: See briefs/handover-2026-11-26.md now');
  });

  test('a path outside every workspace loses only the home folder', () => {
    setPreviewWorkspacesForTest(['/srv/acme']);
    expect(messageFirstLine(sender, `Read ${home}/.config/team/notes/a.md`))
      .toBe('Polydamas @material: Read ~/.config/team/notes/a.md');
  });

  test('a short path and a URL stay as they are', () => {
    setPreviewWorkspacesForTest(['/srv/acme']);
    const text = 'Edit /tmp/x and read https://github.com/floor/material/pull/494/files today';
    expect(messageFirstLine(sender, text)).toBe(`Polydamas @material: ${text}`);
  });

  test('the body under the first line keeps the whole path', () => {
    setPreviewWorkspacesForTest(['/srv/acme']);
    const copy = wrapCopy('Wrote /srv/acme/briefs/material/sensor-report.md', 'id-1', 1, sender);
    expect(copy.split('\n')[0]).toBe('Polydamas @material: Wrote briefs/material/sensor-report.md');
    expect(copy).toContain('/srv/acme/briefs/material/sensor-report.md');
  });
});
