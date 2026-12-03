# Helpers for scripts/acceptance/lead-everyday.sh. Prints labels, timings, counts and hashes only:
# never a launch line, a message key, a token or a credential.
#
# Configuration (environment):
#   TEAM_ACCEPT_ROOT     the test team's root folder (required)
#   TEAM_ACCEPT_SESSION  its session name (required)
#   TEAM_ACCEPT_GENERAL  a general grant file the run acts under (required)
#   TEAM_ACCEPT_KEY      the key that grant is used with (required)
#   TEAM_ACCEPT_HEAD     the commit the installed daemon must report (optional; checked when set)
#   TEAM_ACCEPT_LEAD     the lead seat (default: orchestrator)
#   TEAM_ACCEPT_CODEX    two Codex seats, space separated (default: "builder operator")
#   TEAM_ACCEPT_CLAUDE   one Claude seat, used by point 4 only (default: reviewer)

: "${TEAM_ACCEPT_ROOT:?set TEAM_ACCEPT_ROOT}" "${TEAM_ACCEPT_SESSION:?set TEAM_ACCEPT_SESSION}"
: "${TEAM_ACCEPT_GENERAL:?set TEAM_ACCEPT_GENERAL}" "${TEAM_ACCEPT_KEY:?set TEAM_ACCEPT_KEY}"
ROOT=$(cd "$TEAM_ACCEPT_ROOT" && pwd -P)
SESSION=$TEAM_ACCEPT_SESSION
LEAD=${TEAM_ACCEPT_LEAD:-orchestrator}
read -r CODEX_A CODEX_B <<< "${TEAM_ACCEPT_CODEX:-builder operator}"
CLAUDE=${TEAM_ACCEPT_CLAUDE:-reviewer}
TOK="$(date -u +%H%M%S)$((RANDOM % 900 + 100))"
RUN="$ROOT/.agents/acceptance/run-$TOK"
mkdir -p "$RUN"
RESULTS="$RUN/results.txt"
: > "$RESULTS"

say() { echo "$*" | tee -a "$RUN/run.log" >&2; }
now_ms() { date +%s%3N; }
tg() { team "$@" --general "$TEAM_ACCEPT_GENERAL" --key "$TEAM_ACCEPT_KEY"; }
mask() { sed -E "s/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/<id>/g; s#$HOME#~#g"; }
safe() { grep -viE 'decrypt|sops|age-key|_TOKEN=|API_KEY=|--append-system-prompt' | mask; }

# result <point> <PASS|FAIL> <text>: one line per point, kept for the summary.
result() { printf '%s %s %s\n' "$2" "$1" "$3" >> "$RESULTS"; say "$2 $1 $3"; }

state_file() { echo "$ROOT/.agents/team.state.json"; }
pane_of() {
  python3 -I -c "import json,sys;print(json.load(open(sys.argv[1]))['sessions'][sys.argv[2]]['seats'].get(sys.argv[3],{}).get('pane',''))" \
    "$(state_file)" "$SESSION" "$1" 2>/dev/null
}
stage_of() {
  python3 -I -c "import json,sys;print(json.load(open(sys.argv[1]))['sessions'][sys.argv[2]]['seats'].get(sys.argv[3],{}).get('stage',''))" \
    "$(state_file)" "$SESSION" "$1" 2>/dev/null
}
screen() { herdr --session "$SESSION" pane read "$1" --source "${2:-visible}" --lines "${3:-40}" 2>/dev/null; }
# shows <pane> <word>: the word alone on a Codex answer row.
shows() { screen "$1" | grep -qE "^[[:space:]]*•[[:space:]]*$2[[:space:]]*$"; }
# wait_shows <pane> <word> <limit ms> <t0 ms>: prints the ms since t0, or "none".
wait_shows() {
  local p=$1 w=$2 limit=$3 t0=$4
  while [ $(( $(now_ms) - t0 )) -lt "$limit" ]; do
    shows "$p" "$w" && { echo $(( $(now_ms) - t0 )); return 0; }
    sleep 0.2
  done
  echo none; return 1
}

# The seat's two mail folders, stamped first.
mail_dirs() { echo "$ROOT/.agents/send-stamped/$SESSION/$1 $ROOT/.agents/send-drops/$SESSION/$1"; }
# record_with <seat> <text>: the id of the newest record in the seat's folders whose body holds text.
record_with() {
  local d f
  for d in $(mail_dirs "$1"); do
    [ -d "$d" ] || continue
    for f in $(grep -l -F -- "$2" "$d"/[0-9a-f]*-*-*-*-* 2>/dev/null); do
      f=$(basename "$f")
      case "$f" in *.*) continue ;; esac
      echo "$f"
    done
  done | tail -1
}
# receipt <seat> <id> <read|replied|delivered>: true when that receipt stands beside the record.
receipt() {
  local d
  for d in $(mail_dirs "$1"); do [ -f "$d/$2.$3.json" ] && return 0; done
  return 1
}
records_with() {
  local d
  for d in $(mail_dirs "$1"); do grep -l -F -- "$2" "$d"/[0-9a-f]*-*-*-*-* 2>/dev/null; done | xargs -r -n1 basename | grep -vc '\.' || true
}
log_lines() { wc -l < "$ROOT/.agents/team.log"; }
log_since() { sed -n "$(( $1 + 1 )),\$p" "$ROOT/.agents/team.log" | grep -a -E -- "$2"; }

hookfile() { ls "$HOME"/.config/team/hooks/*/"$SESSION"/"$1".json 2>/dev/null | head -1; }
filehash() { local f; f=$(hookfile "$1"); if [ -n "$f" ]; then sha256sum "$f" | cut -c1-16; else echo none; fi; }
all_seats() { echo "$LEAD $CODEX_A $CODEX_B $CLAUDE"; }

seats_json() { team config get seats --json 2>/dev/null; }
# record_for <claude-stopped:true|false>: the run's seat record: the lead and both Codex seats on
# the first Codex seat's declaration, the Claude seat stopped or running.
record_for() {
  python3 -I - "$RUN/seats-before.json" "$LEAD" "$CODEX_A" "$CODEX_B" "$CLAUDE" "$1" <<'PY'
import json, sys
path, lead, a, b, claude, stopped = sys.argv[1:]
seats = json.load(open(path))['value']
donor = next(s for s in seats if s['name'] == a)
for s in seats:
    if s['name'] in (lead, a, b):
        for k in ('cli', 'vendor', 'model', 'version', 'launch'):
            s[k] = donor[k]
        s.pop('stopped', None)
    elif s['name'] == claude:
        if stopped == 'true':
            s['stopped'] = True
        else:
            s.pop('stopped', None)
    else:
        s['stopped'] = True
print(json.dumps(seats))
PY
}
seat_line() {
  seats_json | python3 -I -c "
import json,sys
for s in json.load(sys.stdin)['value']:
    print(' ', s['name'], s['cli'], s['model'], s['version'], 'stopped' if s.get('stopped') else 'running')"
}

# ready_wait <seat> <limit s>: true once the seat's record reads ready.
ready_wait() {
  local i
  for i in $(seq 1 "$2"); do [ "$(stage_of "$1")" = ready ] && return 0; sleep 1; done
  return 1
}

# The two-read billing stop for a Claude seat: a plain 3000-line read showing "Claude API" with no
# stop word, then the /status read showing the OAuth token line, with no relaunch between them.
# The /status overlay is closed before anything else is typed. Exit 0 only when both hold.
STOP_WORDS='API Usage Billing|Not logged in|Auth token: *none'
billing() {
  local p first second
  p=$(pane_of "$1")
  [ -n "$p" ] || { say "[$1] billing: no pane"; return 3; }
  first=$(screen "$p" recent 3000)
  if echo "$first" | grep -qE "$STOP_WORDS"; then say "[$1] billing: stop word in the first read"; return 3; fi
  echo "$first" | grep -qE 'Claude API' || { say "[$1] billing: the first read does not show Claude API"; return 3; }
  herdr --session "$SESSION" pane send-text "$p" "/status" >/dev/null 2>&1; sleep 0.4
  herdr --session "$SESSION" pane send-keys "$p" Enter >/dev/null 2>&1; sleep 2
  second=$(screen "$p" recent 3000)
  herdr --session "$SESSION" pane send-keys "$p" Escape >/dev/null 2>&1; sleep 0.5
  if echo "$second" | grep -qE "$STOP_WORDS"; then say "[$1] billing: stop word in the /status read"; return 3; fi
  echo "$second" | grep -qE 'Auth token: *CLAUDE_CODE_OAUTH_TOKEN' || { say "[$1] billing: the /status read does not show the OAuth token line"; return 3; }
  say "[$1] billing: both reads hold (Claude API; Auth token: CLAUDE_CODE_OAUTH_TOKEN)"
  return 0
}

# status_word <seat>: the seat's word in `team status` (idle, working, done, ...).
status_word() { tg status 2>/dev/null | awk -v s="$1" '$1 == s { print $2; exit }'; }
# idle_wait <seat> <limit s>: waits until the seat reads idle, done or finished (a turn ended), and
# says what it read.
idle_wait() {
  local t
  t=$(now_ms)
  while [ $(( $(now_ms) - t )) -lt $(( $2 * 1000 )) ]; do
    case "$(status_word "$1")" in idle|done|finished) say "$1 reads $(status_word "$1")"; return 0 ;; esac
    sleep 2
  done
  say "$1 still reads $(status_word "$1") after $2 s"
  return 1
}
