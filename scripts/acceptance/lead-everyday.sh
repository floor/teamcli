#!/usr/bin/env bash
# The 0.5.x lead acceptance run: the finish line's automatable "done" points, live, on a
# test team whose seats are real Codex CLIs, and one Claude seat for point 4 only. It runs under a
# general grant from a terminal outside the team's session, restores the team on any exit, and
# prints one PASS or FAIL line per point. Exit 0 only when all seven pass.
#
#   TEAM_ACCEPT_ROOT=... TEAM_ACCEPT_SESSION=... TEAM_ACCEPT_GENERAL=... TEAM_ACCEPT_KEY=... \
#     bash scripts/acceptance/lead-everyday.sh
#
# Points: 1 a finished seat's report wakes its lead; 2 status words are true; 3 a swap delivers
# mail; 4 a dead channel is withdrawn and told; 5 idle with open work is told; 6 a CI wait refuses
# without a login; 7 an alarm reaches the outbox. The test team must be down, on an active floor,
# with a lead, two Codex seats and one Claude seat (lib.sh names them). Point 4 runs behind the
# two-read billing stop and fails as "blocked: billing" when it does not hold.
set -u
HERE=$(cd "$(dirname "$0")" && pwd -P)
. "$HERE/lib.sh"
cd "$ROOT" || exit 2

# ---------------------------------------------------------------------------------------------
say "=== lead acceptance run $TOK, $(date -u +%FT%TZ)"
GITHEAD=$(team daemon status --json 2>/dev/null | python3 -I -c "import json,sys;print(json.load(sys.stdin)['daemon'].get('gitHead') or '')" 2>/dev/null)
BUILD_ID=$(cat "$(dirname "$(readlink -f "$(command -v team)")")/../dist/build-id" 2>/dev/null | cut -c1-16)
say "installed daemon: gitHead ${GITHEAD:-unknown}; installed build id ${BUILD_ID:-unknown}"
if [ -n "${TEAM_ACCEPT_BUILD_ID:-}" ] && [ "${TEAM_ACCEPT_BUILD_ID:0:16}" != "$BUILD_ID" ]; then
  say "preflight: the installed build id is not $TEAM_ACCEPT_BUILD_ID; install the build under test first"; exit 2
fi
if [ -n "${TEAM_ACCEPT_HEAD:-}" ] && [ "${GITHEAD#"$TEAM_ACCEPT_HEAD"}" = "$GITHEAD" ]; then
  say "preflight: the daemon does not run $TEAM_ACCEPT_HEAD; install it first"; exit 2
fi
if herdr session list 2>/dev/null | grep -qE "^$SESSION[[:space:]]+running"; then
  say "preflight: session $SESSION is running; take the team down first"; exit 2
fi
FLOOR=$(team queues status 2>&1 | head -1)
case "$FLOOR" in *"active"*) ;; *) say "preflight: the floor is not active ($FLOOR)"; exit 2 ;; esac

# ---------------------------------------------------------------------------------------------
# Snapshot, then the run's record. Restore runs on any exit from here on.
seats_json > "$RUN/seats-before.json"
for s in $(all_seats); do f=$(hookfile "$s"); [ -n "$f" ] && cp -p "$f" "$RUN/$s-hook.bak"; done
for s in $(all_seats); do echo "$s $(filehash "$s")"; done > "$RUN/hash-before.txt"
tg policy --json > "$RUN/policy-before.json" 2>&1
team config get watch.team_idle > "$RUN/team-idle-before.txt" 2>&1
sha256sum "$HOME/.config/team/teams.yaml" | cut -c1-16 > "$RUN/registry-before.txt"
bun "$HERE/verify-alarms.ts" '' 2>/dev/null | grep -c . > "$RUN/outbox-before.txt" || true
bun "$HERE/verify-alarms.ts" '' 2>/dev/null | awk '{print $1}' | sort > "$RUN/outbox-start-ids.txt" || true
LEASE="$ROOT/.agents/leases/acceptance-$TOK.json"

restore() {
  set +e
  say "=== restore $(date -u +%T)"
  tg down > "$RUN/down.log" 2>&1; say "team down exit=$?"
  [ -f "$LEASE" ] && mv "$LEASE" "$RUN/" && say "lease moved into the run folder"
  if grep -q '^ok$' "$RUN/team-idle-set.txt" 2>/dev/null; then
    tg config unset watch.team_idle > "$RUN/team-idle-unset.log" 2>&1; say "team_idle unset exit=$?"
  fi
  local value
  value=$(python3 -I -c "import json,sys;print(json.dumps(json.load(open(sys.argv[1]))['value']))" "$RUN/seats-before.json")
  tg config set seats "$value" > "$RUN/set-back.log" 2>&1; say "seat record put back exit=$?"
  seats_json > "$RUN/seats-after.json"
  local same
  same=$(python3 -I -c "import json,sys;print(json.load(open(sys.argv[1]))['value']==json.load(open(sys.argv[2]))['value'])" "$RUN/seats-before.json" "$RUN/seats-after.json")
  for s in $(all_seats); do
    f=$(hookfile "$s")
    [ -n "$f" ] && [ -f "$RUN/$s-hook.bak" ] && ! cmp -s "$f" "$RUN/$s-hook.bak" && cp -p "$RUN/$s-hook.bak" "$f" && say "$s settings file put back"
  done
  for s in $(all_seats); do echo "$s $(filehash "$s")"; done > "$RUN/hash-after.txt"
  tg policy --json > "$RUN/policy-after.json" 2>&1
  local policies
  policies=$(python3 -I -c "import json,sys;print(json.load(open(sys.argv[1])).get('policies')==json.load(open(sys.argv[2])).get('policies'))" "$RUN/policy-before.json" "$RUN/policy-after.json" 2>/dev/null)
  team config get watch.team_idle > "$RUN/team-idle-after.txt" 2>&1
  # This run's alarms are acknowledged, so the outbox is as the run found it: every team-idle alarm
  # of this team that was not waiting when the run started. An episode can climb more than once in
  # a run (the team sits idle with open work again while point 4 waits), not only point 7's.
  bun "$HERE/verify-alarms.ts" "evt-team-idle-$LEAD-" 2>/dev/null | awk '{print $1}' | sort \
    | comm -13 "$RUN/outbox-start-ids.txt" - > "$RUN/alarm-ids-run.txt"
  for id in $(cat "$RUN/alarm-ids-run.txt" 2>/dev/null); do
    team alarms ack "$id" > "$RUN/ack-$id.log" 2>&1; say "alarm $id acknowledged exit=$?"
  done
  local outbox_after
  outbox_after=$(bun "$HERE/verify-alarms.ts" '' 2>/dev/null | grep -c .)
  {
    echo "restore seat record equals its snapshot: $same"
    if cmp -s "$RUN/hash-before.txt" "$RUN/hash-after.txt"; then echo "restore settings hashes equal the start: True"; else echo "restore settings hashes equal the start: False"; fi
    echo "restore policies equal the start: $policies"
    if cmp -s "$RUN/team-idle-before.txt" "$RUN/team-idle-after.txt"; then echo "restore team_idle as at the start: True"; else echo "restore team_idle as at the start: False"; fi
    echo "restore waiting alarms: start $(cat "$RUN/outbox-before.txt"), now $outbox_after"
    echo "restore registry hash: start $(cat "$RUN/registry-before.txt"), now $(sha256sum "$HOME/.config/team/teams.yaml" | cut -c1-16)"
    echo "restore session: $(herdr session list 2>/dev/null | grep -E "^$SESSION[[:space:]]" | awk '{print $2}')"
  } >> "$RESULTS"
  say "=== results ($RUN)"
  grep -E '^(PASS|FAIL) ' "$RESULTS" | sort -k2,2n
  grep -E '^restore ' "$RESULTS"
  local failed
  failed=$(grep -cE '^FAIL ' "$RESULTS")
  local passed
  passed=$(grep -cE '^PASS ' "$RESULTS")
  say "summary: $passed passed, $failed failed of 7"
  [ "$failed" = 0 ] && [ "$passed" = 7 ] && exit 0
  exit 1
}
trap restore EXIT

tg config set seats "$(record_for true)" > "$RUN/set.log" 2>&1 || { say "the run's record was refused"; safe < "$RUN/set.log" | tail -2; exit 1; }
seat_line | tee -a "$RUN/run.log" >&2
if tg config set watch.team_idle 120s > "$RUN/team-idle-set.log" 2>&1; then echo ok > "$RUN/team-idle-set.txt"; fi
T0=$(date +%s); tg up > "$RUN/up.log" 2>&1; say "team up exit=$? in $(( $(date +%s) - T0 )) s"
for s in "$LEAD" "$CODEX_A" "$CODEX_B"; do ready_wait "$s" 120 || say "$s did not read ready"; done

# ---------------------------------------------------------------------------------------------
# Point 6: a CI wait refuses at once without a login, and records no wait.
ciwaits() { ls "$HOME/.config/team/ci-waits" 2>/dev/null | grep -c '\.json$' || true; }
WAITS0=$(ciwaits)
# The wait is a seat's command: the Codex seat runs it and leaves its output and exit code here.
T=$(now_ms)
tg send "$CODEX_B" "CIWAIT-$TOK: run exactly this one shell command and nothing else, then stop: team wait ci 1 --repo acceptance-none/acceptance-none > $RUN/wait.out 2>&1; echo \$? > $RUN/wait.rc" > "$RUN/ciwait-ask.out" 2>&1
while [ $(( $(now_ms) - T )) -lt 180000 ] && [ ! -s "$RUN/wait.rc" ]; do sleep 1; done
RC=$(cat "$RUN/wait.rc" 2>/dev/null || echo none); MS=$(( $(now_ms) - T ))
WAITS1=$(ciwaits)
if [ "$RC" != none ] && [ "$RC" != 0 ] && grep -q 'no working GitHub login' "$RUN/wait.out" && [ "$WAITS0" = "$WAITS1" ]; then
  result 6 PASS "CI wait refuses without a login (run by $CODEX_B: exit $RC, '$(grep -o 'no working GitHub login[^:;]*' "$RUN/wait.out" | head -1)'; CI wait records $WAITS0 -> $WAITS1; ${MS} ms with the seat's turn)"
else
  result 6 FAIL "CI wait without a login (run by $CODEX_B): exit $RC after $MS ms, CI wait records $WAITS0 -> $WAITS1: $(grep -v 'admitted by' "$RUN/wait.out" 2>/dev/null | head -c 200 | tr '\n' ' ' | mask)"
fi

# ---------------------------------------------------------------------------------------------
# Point 2: status words. An idle seat's send says delivered or sent, and `read` stands only after
# the seat settles it; a stopped seat's send is queued, exit 0, and kept.
idle_wait "$CODEX_B" 90
OUT=$(tg send "$CODEX_B" "STATUS-$TOK: answer on screen only with the word ACK$TOK, then acknowledge this message with team ack. Run no other command." 2>&1); RC=$?
WORD=$(echo "$OUT" | grep -E "^$CODEX_B: " | head -1 | mask)
ID=$(echo "$OUT" | grep -oE '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}' | tail -1)
EARLY=no; [ -n "$ID" ] && receipt "$CODEX_B" "$ID" read && EARLY=yes
LATE=none; T=$(now_ms)
while [ $(( $(now_ms) - T )) -lt 120000 ]; do
  if [ -n "$ID" ] && { receipt "$CODEX_B" "$ID" read || receipt "$CODEX_B" "$ID" replied; }; then LATE=$(( $(now_ms) - T )); break; fi
  sleep 1
done
OUT2=$(tg send "$CLAUDE" "STOPPED-$TOK: a note for a stopped seat; no answer needed." 2>&1); RC2=$?
WORD2=$(echo "$OUT2" | grep -v 'admitted by' | grep -E "^$CLAUDE: |team send: " | head -1 | mask)
KEPT=$(record_with "$CLAUDE" "STOPPED-$TOK")
OK=yes
[ "$RC" = 0 ] || OK=no
echo "$WORD" | grep -qE ": (delivered|sent \(unconfirmed\)|sent \(channel\))" || OK=no
[ "$EARLY" = no ] || OK=no
[ "$LATE" != none ] || OK=no
# A seat stopped in the team file is answered as such: unreachable, exit 1, nothing claimed.
[ "$RC2" = 1 ] || OK=no
echo "$WORD2" | grep -q "unreachable: $CLAUDE is stopped" || OK=no
DETAIL="idle seat: '${WORD:0:70}', read at once: $EARLY, read after: ${LATE} ms; seat stopped in the file: exit $RC2 '${WORD2:0:80}', kept: $([ -n "$KEPT" ] && echo yes || echo no)"
if [ "$OK" = yes ]; then result 2 PASS "status words are true ($DETAIL)"; else result 2 FAIL "status words ($DETAIL)"; fi

# ---------------------------------------------------------------------------------------------
# Point 1: a finished seat's report wakes its lead: the report lands in the lead's inbox and the
# lead settles it.
idle_wait "$CODEX_A" 90; idle_wait "$LEAD" 90
T=$(now_ms)
tg send "$CODEX_A" "REPORT-$TOK: run exactly this one shell command and nothing else, then stop: team send $LEAD 'REPORT-$TOK from $CODEX_A: done.'" > "$RUN/report-ask.out" 2>&1
RID=""; ARRIVED=none; SETTLED=none
while [ $(( $(now_ms) - T )) -lt 240000 ]; do
  [ -z "$RID" ] && RID=$(record_with "$LEAD" "REPORT-$TOK from") && [ -n "$RID" ] && ARRIVED=$(( $(now_ms) - T ))
  if [ -n "$RID" ] && { receipt "$LEAD" "$RID" read || receipt "$LEAD" "$RID" replied; }; then SETTLED=$(( $(now_ms) - T )); break; fi
  sleep 1
done
if [ "$SETTLED" != none ]; then
  result 1 PASS "a finished seat's report wakes its lead (report in the lead's inbox at ${ARRIVED} ms, settled by the lead at ${SETTLED} ms)"
else
  result 1 FAIL "the report: in the lead's inbox: $ARRIVED ms; settled by the lead: $SETTLED"
fi

# ---------------------------------------------------------------------------------------------
# Point 3: a message sent one second into a swap is held, carried by the new CLI's first turn,
# and answered under 10 s, exactly once.
A=$(( 8000 + RANDOM % 900 )); B=$(( RANDOM % 90 + 10 )); WANT=$(( A + B ))
# A swap leaves a working seat as it is: the seat reads idle first.
idle_wait "$CODEX_A" 90
N=$(log_lines); T0=$(now_ms)
( tg swap "$CODEX_A" codex > "$RUN/swap.log" 2>&1; echo "$? $(( $(now_ms) - T0 ))" > "$RUN/swap.mark" ) &
sleep 1
tg send "$CODEX_A" "SWAP-$TOK: answer on screen only, with just the number; do not run team reply or any other command: $A + $B" > "$RUN/swap-send.out" 2>&1; SRC=$?
wait
read -r SWAP_RC READY_MS < "$RUN/swap.mark"
P=$(pane_of "$CODEX_A"); GOT=none
while [ $(( $(now_ms) - T0 )) -lt 60000 ]; do
  [ "$(screen "$P" | grep -E '^[[:space:]]*•[[:space:]]*[0-9]+[[:space:]]*$' | tail -1 | tr -dc '0-9')" = "$WANT" ] && { GOT=$(( $(now_ms) - T0 )); break; }
  sleep 0.1
done
HELD=$(grep -c 'its CLI is starting' "$RUN/swap-send.out")
FIRST=$(log_since "$N" "$CODEX_A: mail landed during its launch; its first turn carries it" | wc -l)
COPIES=$(records_with "$CODEX_A" "SWAP-$TOK")
D3="swap exit $SWAP_RC, ready ${READY_MS} ms, send exit $SRC held $HELD, first turn $FIRST, answered ${GOT} ms, records $COPIES"
if [ "$SWAP_RC" = 0 ] && [ "$GOT" != none ] && [ "$GOT" -lt 10000 ] && [ "$HELD" -ge 1 ] && [ "$FIRST" = 1 ] && [ "$COPIES" = 1 ]; then
  result 3 PASS "a swap delivers mail ($D3)"
else
  result 3 FAIL "a swap delivers mail ($D3)"
fi
tg send "$CODEX_A" "SETTLE-$TOK: read every unread message with inbox_read and acknowledge each with team ack, then stop. Run no other command." > /dev/null 2>&1
sleep 20

# ---------------------------------------------------------------------------------------------
# Points 5 and 7: every seat idle with open work (a lease) is told once per episode; with no
# entity orchestrator on this machine, the climb is kept in the alarm outbox, signed.
python3 -I -c "
import datetime, json, sys
until = (datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(hours=2)).strftime('%Y-%m-%dT%H:%M:%SZ')
open(sys.argv[1], 'w').write(json.dumps({'seat': sys.argv[2], 'until': until}) + '\n')" "$LEASE" "$CODEX_B"
bun "$HERE/verify-alarms.ts" "evt-team-idle-$LEAD-" 2>/dev/null | awk '{print $1}' | sort > "$RUN/alarms-before.txt"
N=$(log_lines); T=$(now_ms); FOUND=none
while [ $(( $(now_ms) - T )) -lt 480000 ]; do
  [ "$(log_since "$N" 'team idle with open work' | wc -l)" -ge 1 ] && { FOUND=$(( $(now_ms) - T )); break; }
  sleep 5
done
[ "$FOUND" != none ] && sleep 70
LINES=$(log_since "$N" 'team idle with open work' | wc -l)
NAMES=$(log_since "$N" 'team idle with open work' | grep -c "$CODEX_B (")
if [ "$FOUND" != none ] && [ "$LINES" = 1 ] && [ "$NAMES" = 1 ]; then
  result 5 PASS "idle with open work is told (one line after ${FOUND} ms, naming $CODEX_B's open work; still one a minute later)"
else
  result 5 FAIL "idle with open work: first line ${FOUND} ms, lines $LINES, naming $CODEX_B: $NAMES"
fi
bun "$HERE/verify-alarms.ts" "evt-team-idle-$LEAD-" 2>/dev/null | sort > "$RUN/alarms-after.txt"
NEW=$(awk '{print $1}' "$RUN/alarms-after.txt" | comm -13 "$RUN/alarms-before.txt" -)
echo "$NEW" | grep -v '^$' > "$RUN/alarm-ids.txt"
NEWN=$(grep -c . "$RUN/alarm-ids.txt")
VERIFIED=$(for id in $NEW; do grep -c "^$id verified$" "$RUN/alarms-after.txt"; done | grep -c '^1$')
DOCTOR=$(team doctor 2>&1 | grep -cE "alarm outbox.*waiting")
if [ "$NEWN" = 1 ] && [ "$VERIFIED" = 1 ] && [ "$DOCTOR" -ge 1 ]; then
  result 7 PASS "an alarm reaches the outbox (1 new record for this episode, signature verified, team doctor names it waiting)"
else
  result 7 FAIL "the outbox: new records $NEWN, verified $VERIFIED, doctor rows $DOCTOR"
fi
[ -f "$LEASE" ] && mv "$LEASE" "$RUN/"

# ---------------------------------------------------------------------------------------------
# Point 4: a dead channel is withdrawn and told. One Claude seat, behind the billing stop; an
# offer pushed and read without its token, while the seat sits idle at an empty prompt.
tg config set seats "$(record_for false)" > "$RUN/set4.log" 2>&1
tg up > "$RUN/up4.log" 2>&1; say "team up for $CLAUDE exit=$?"
if ! ready_wait "$CLAUDE" 180; then
  result 4 FAIL "$CLAUDE did not read ready"
else
  sleep 15
  if ! billing "$CLAUDE"; then
    tg down > "$RUN/stop-down.log" 2>&1; say "BILLING HARD STOP: team down exit=$?"
    result 4 FAIL "(blocked: billing) the two-read billing stop did not hold; the team was taken down"
  else
    notices() { local d; for d in $(mail_dirs "$LEAD"); do grep -l "$CLAUDE: its channel is not proven" "$d"/[0-9a-f]*-*-*-*-* 2>/dev/null; done | wc -l; }
    NB=$(notices)
    PLANT=$(bun "$HERE/plant-unacked-offer.ts" "$ROOT" "$SESSION" "$CLAUDE" 2>&1 | tail -1)
    say "planted: $(echo "$PLANT" | mask)"
    T=$(now_ms); W=none
    while [ $(( $(now_ms) - T )) -lt 480000 ]; do
      if grep -qs withdrawn "$ROOT"/.agents/send-stamped/"$SESSION"/"$CLAUDE"/.channel-liveness/*.json && [ "$(notices)" -gt "$NB" ]; then W=$(( $(now_ms) - T )); break; fi
      sleep 5
    done
    [ "$W" != none ] && sleep 70
    NA=$(notices)
    if [ "$W" != none ] && [ $(( NA - NB )) = 1 ]; then
      result 4 PASS "a dead channel is withdrawn and told (withdrawn and the lead told at ${W} ms; one notice a minute later; 0 Claude turns asked)"
    else
      result 4 FAIL "a dead channel: withdrawn and told at ${W}; lead notices $NB -> $NA"
    fi
  fi
fi
exit 0
