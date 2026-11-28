// Commands Claude Code cannot read with certainty are refused before it asks a person
// (docs: projects/teamcli/practice/command-guard-unparseable.md). On 2026-11-28 a helper's two
// one-line mutation and inventory checks stopped on Claude Code's "can't be sure it read this
// command the way the shell will" question, which waits for a human even with permissions
// bypassed. The guard denies such a line with its rule, and the model rewrites it.
import { describe, expect, test } from 'bun:test';
import { refusedByGuard } from '../src/launch/command-guard.ts';
import { guardDecision } from '../src/launch/command-guard-hook.ts';

const GUIDANCE = 'split this into simple commands, one per call, or write the steps to a script file and run `bash <file>`';

// The two real lines, as they were sent (paths shortened to the same shapes).
const MUTATION_LOOP = 'cd /Users/x/Code/floor/worktrees/atlas-first-run && S=/private/tmp/scratchpad/mut; for F in src/profiles/claude-code.yaml src/watch/screen-core.ts src/watch/unread.ts; do B=$S/$(echo $F | tr / _); cp $F $B; git show HEAD:$F > $F; echo "== $F reverted"; bun test test/wake-guard-screens.test.ts test/unread-wake.test.ts -t "paused|out of quota" 2>&1 | grep -E "^\\(fail\\)|^ *[0-9]+ (pass|fail)" | head -12; cp $B $F; done; git status --short | head -3; bun test test/wake-guard-screens.test.ts 2>&1 | tail -3';
const INVENTORY = 'cd /Users/x/Code/floor/worktrees/atlas-first-run && L=/private/tmp/scratchpad/t5.log; bunx tsc --noEmit -p . 2>&1 | head -3; bun run build >/dev/null 2>&1; echo build=$?; FILES=($(grep -l "claude-code.yaml\\|token-fallback" test/*.test.ts) test/pause*.test.ts test/channel-admit.test.ts); FILES=(${(u)FILES}); bun test $FILES > $L 2>&1; echo exit $?; grep -E "^\\(fail\\)" $L | head; tail -4 $L; I=$S/../inv2.log; bun test test/host/effect-inventory.test.ts > $I 2>&1; diff <(grep -v "ms\\]\\|^Ran" $S/../inv-before.log) <(grep -v "ms\\]\\|^Ran" $I) && echo INV-IDENTICAL';

describe('the lines that stopped on Claude Code\'s question are refused, with the way out', () => {
  test('the mutation loop: a long chain that overwrites files', () => {
    expect(refusedByGuard(MUTATION_LOOP)?.rule).toBe('unparseable-chain');
  });

  test('the inventory check: zsh array flags and process substitution', () => {
    const match = refusedByGuard(INVENTORY);
    expect(match?.rule).toBe('unparseable-zsh-flags');
    expect(refusedByGuard(INVENTORY.replace('FILES=(${(u)FILES}); ', ''))?.rule).toBe('unparseable-substitution');
  });

  test('the hook denies with the rule and the guidance, and rewrites nothing', () => {
    const decision = guardDecision({ tool_name: 'Bash', tool_input: { command: INVENTORY } });
    expect(decision).toEqual({ decision: 'deny', rule: 'unparseable-zsh-flags', reason: expect.stringContaining(GUIDANCE) });
  });

  for (const [name, line, rule] of [
    ['process substitution into a command', 'tee >(wc -l) < notes.txt', 'unparseable-substitution'],
    ['a zsh flag inside double quotes', 'echo "${(j:,:)names}"', 'unparseable-zsh-flags'],
    ['seven segments with one overwrite', 'a; b; c; d; e; f; g > out.txt', 'unparseable-chain'],
  ] as const) {
    test(`${name} is refused`, () => {
      expect(refusedByGuard(line)?.rule).toBe(rule);
    });
  }
});

describe('everyday commands stay allowed', () => {
  for (const line of [
    'git log --oneline -3',
    'git status --short',
    'bun test test/unread-wake.test.ts',
    'bun test test/unread-wake.test.ts -t "paused seat" 2>&1 | grep -E "fail|pass" | head -20',
    "ssh hetzner 'cd /srv/team && git pull; bun install; bun run build; ls; df -h; uptime; whoami > /tmp/who'",
    'team send lead "done; tests pass && build ok > see log"',
    "cat > notes/plan.md <<'EOF'\nstep 1; step 2; step 3; step 4; step 5; step 6; step 7 > x\ndiff <(a) <(b)\necho ${(u)list}\nEOF",
    'cd /repo && git add -- a.ts && git commit -m "fix" -- a.ts',
    'bun test a.test.ts > /tmp/log 2>&1; tail -5 /tmp/log',
    'a; b; c; d; e; f; g; h',
    'a && b && c && d && e && f && g >> appended.log',
    'echo $(date) $((1 + 2)) > stamp.txt',
    'git show HEAD:src/a.ts > /tmp/a.ts',
    'make 2>&1 >/dev/null; a; b; c; d; e; f',
    'echo "a <(b) c" && echo \'${(u)x}\'',
    '(cd sub; a; b; c; d; e; f; g > out)',
  ]) {
    test(JSON.stringify(line.slice(0, 60)), () => {
      expect(refusedByGuard(line)).toBeNull();
    });
  }
});
