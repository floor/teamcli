import type { CliAdapter } from './adapter.ts';
import { agy } from './agy.ts';
import { claude } from './claude.ts';
import { codex } from './codex.ts';
import { grok } from './grok.ts';
import { vibe } from './vibe.ts';

/** Every CLI this version can run, by the name a recipe gives it. */
export const ADAPTERS: Readonly<Record<string, CliAdapter>> = { claude, codex, agy, grok, vibe };
