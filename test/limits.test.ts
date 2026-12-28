import { expect, test } from 'bun:test';
import { isLimit } from '../src/cli/limits.ts';

test.each([
  // Recorded on 2026-12-16 and 17 (the CLI test of the design).
  'API Error: Request rejected (429) · [1308][Usage limit reached for 5 hour. Your limit will reset at 2026-12-17 07:33:01]',
  'You’ve hit your usage limit. Visit https://chatgpt.com/settings/usage ...',
  "Increase limits for faster responses: You're out of usage. Switch to Auto, or ask your admin to increase your limit to continue.",
  // Not seen yet: the phrases the design lists.
  'RESOURCE_EXHAUSTED: try again later',
  'Your account is out of credits',
  'Quota exceeded for this project',
  'rate limit hit',
])('a limit: %s', (text) => expect(isLimit(text)).toBe(true));

test.each([
  'There is an issue with the selected model (glm-5.3). It may not exist',
  'No conversation found with session ID: c1',
  'fetch failed: ECONNRESET',
  'the port 4290 is in use',
  '',
])('not a limit: %s', (text) => expect(isLimit(text)).toBe(false));
