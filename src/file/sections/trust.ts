import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { absoluteTrustProblem, insideProject, isLegacyTrustEntry, trustProblem } from '../paths.ts';
import type { Section } from './section.ts';

export const trust: Section = {
  name: 'trust',
  owner: true,
  after: [],
  validate(entry, ctx) {
    const trustItems = ctx.check.list(entry, 'trust');
    const hasLegacy = trustItems.some((item) => isLegacyTrustEntry(item.value));
    const hasAbsolute = trustItems.some((item) => !isLegacyTrustEntry(item.value));
    if (hasLegacy && hasAbsolute) {
      // Auto-resolve relative trust entries that stay strictly inside the declared repo root
      // (no `..` escape, no glob `*`), so mixed relative/absolute entries do not block swap/add.
      const canResolveInRepo = ctx.rootDir !== undefined && trustItems.every((item) =>
        !isLegacyTrustEntry(item.value)
        || (insideProject(item.value) && !item.value.includes('*') && trustProblem(item.value) === null),
      );
      if (!canResolveInRepo) {
        for (const item of trustItems) {
          ctx.check.fail(item.line, `trust: "${item.value}" cannot mix legacy patterns and absolute paths`);
        }
        return trustItems.map((item) => item.value);
      }
      const home = ctx.home ?? homedir();
      const resolved = trustItems.map((item) => ({
        line: item.line,
        value: isLegacyTrustEntry(item.value) ? resolve(ctx.rootDir!, item.value) : item.value,
      }));
      for (const item of resolved) {
        const problem = absoluteTrustProblem(item.value, home, ctx.fs, ctx.rootDir);
        if (problem) ctx.check.fail(item.line, `trust: "${item.value}" ${problem}`);
      }
      return resolved.map((item) => item.value);
    }
    if (hasLegacy) {
      for (const item of trustItems) {
        const problem = trustProblem(item.value);
        if (problem) ctx.check.fail(item.line, `trust: "${item.value}" ${problem}`);
      }
    } else if (hasAbsolute) {
      const home = ctx.home ?? homedir();
      for (const item of trustItems) {
        const problem = absoluteTrustProblem(item.value, home, ctx.fs, ctx.rootDir);
        if (problem) ctx.check.fail(item.line, `trust: "${item.value}" ${problem}`);
      }
    }
    return trustItems.map((item) => item.value);
  },
  schema: {
    type: 'array',
    items: { type: 'string', minLength: 1 },
    $comment: "absolute paths the seats may work in, including the team's lobby (the default ~/.config/team/lobby) and the project root",
  },
};
