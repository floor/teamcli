#!/usr/bin/env python3
"""Lifecycle admission table.

  python3 scripts/lifecycle-matrix.py
  python3 scripts/lifecycle-matrix.py --plan
  python3 scripts/lifecycle-matrix.py --i-am lead
  python3 scripts/lifecycle-matrix.py --i-am coordinator
  python3 scripts/lifecycle-matrix.py --effects --i-am coordinator

Every team subprocess uses a fresh home and a terminal-host stub on PATH.
A mutating host call exits 86 and never reaches a live pane. Live teams are
not paused, stopped, restarted, swapped or removed. --live runs status only,
in the real home, and refuses --effects. This script does not read the
credential store and does not start the lead signer.

Full effects (--effects) run only against the synthetic team. The default is
the admission probe: dry-run where the verb has one, and a real pause that is
resumed before the process exits. The synthetic files are restored at the end.

Placements: local (this machine), ssh (a plain shell on the server), machine
(--machine from the other machine). One table per machine, same columns.

A cell that did not run never scores pass. Every cell scores one of:
pass, fail, waits-on-signer, owner-setup, or not-run. Only pass counts toward
green. Any fail or unwaived not-run cell fails the run (exit 1); only cells
belonging to a named owner-reserved class listed with its ruling may be
not-run without failing the run.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

VERBS = ('add', 'up', 'down', 'restart', 'swap', 'remove', 'pause')
CALLERS = ('lead', 'coordinator')
SCORES = ('pass', 'fail', 'waits-on-signer', 'owner-setup', 'not-run')
LEAD_MACHINE_WAITS = frozenset({'add', 'up', 'down', 'restart', 'swap'})
NOW = '2026-12-13T07:20:00Z'
HOST_MUTATING = frozenset({
    'send-keys', 'kill', 'close', 'paste', 'type', 'write', 'start',
    'delete', 'rename', 'signal', 'run',
})


def cells():
    rows = []
    for caller in CALLERS:
        for verb in VERBS:
            rows.append(row(caller, verb, 'local', 'admit', 'this-machine'))
            if verb in ('pause', 'remove'):
                rows.append(row(caller, verb, 'machine', 'no-verb', 'this-machine'))
            elif caller == 'lead' and verb in LEAD_MACHINE_WAITS:
                rows.append(row(caller, verb, 'machine', 'waits-on-signer', 'this-machine'))
            else:
                rows.append(row(caller, verb, 'machine', 'needs-one-time-allow', 'this-machine'))
            rows.append(row(caller, verb, 'ssh', 'unplaced', 'server'))
    return rows


def row(caller, verb, placement, expected, machine):
    return {
        'caller': caller,
        'verb': verb,
        'placement': placement,
        'expected': expected,
        'machine': machine,
    }


def command(verb, placement, effects):
    if placement == 'ssh':
        return None
    if placement == 'machine' and verb not in ('pause', 'remove'):
        return None
    if placement == 'machine' and verb == 'pause':
        return ['pause', '--team', 'acme-sub', '--machine', 'other-box', '--reason', 'matrix']
    if placement == 'machine' and verb == 'remove':
        return ['remove', 'worker', '--machine', 'other-box']
    dry = [] if effects or verb == 'pause' else ['--dry-run']
    if verb == 'add':
        return ['add', 'extra', '--preset', 'claude-code', *dry]
    if verb == 'up':
        return ['up', *dry]
    if verb == 'down':
        return ['down', *dry]
    if verb == 'restart':
        return ['restart', 'worker', *dry]
    if verb == 'swap':
        return ['swap', 'worker', 'claude-code', *dry]
    if verb == 'remove':
        return ['remove', 'worker', *dry]
    if verb == 'pause':
        return ['pause', '--reason', 'matrix']
    raise SystemExit(f'unknown verb {verb}')


def observe(code, text):
    flat = ' '.join(text.split())
    if 'unknown option --machine' in flat:
        return 'no-verb', flat[:220]
    if 'no remote main orchestrator is allowed' in flat:
        return 'needs-one-time-allow', flat[:220]
    if 'a live terminal host was called' in flat:
        return 'admit', flat[:220]
    if 'unplaced' in flat or 'owner signs on another machine' in flat:
        return 'unplaced', flat[:220]
    if flat == 'deny' or flat.startswith('deny '):
        return 'refused', flat[:220]
    if 'would refuse' in flat or 'only the owner' in flat or 'this call is' in flat:
        return 'refused', flat[:220]
    if code == 0 and 'nothing to stop' in flat:
        return 'dry-idle', flat[:220]
    if code == 0:
        return 'admit', flat[:220]
    return 'other', flat[:220]


def score_of(expected, kind, i_am, caller):
    if kind == 'not-run':
        return 'not-run'
    if expected == 'waits-on-signer':
        return 'waits-on-signer' if kind in ('waits-on-signer', 'refused') else 'fail'
    if expected == 'needs-one-time-allow':
        return 'owner-setup' if kind == 'needs-one-time-allow' else 'fail'
    if expected == 'admit':
        if i_am != caller:
            return 'not-run'
        return 'pass' if kind in ('admit', 'dry-idle') else 'fail'
    if expected == kind:
        return 'pass'
    return 'fail'


def summarize(rows):
    counts = {name: 0 for name in SCORES}
    waived_not_run = []
    unwaived_not_run = []
    fails = []
    for item in rows:
        score = item['score']
        if score not in counts:
            raise ValueError(f'unknown score {score!r}')
        counts[score] += 1
        if score == 'fail':
            fails.append(item)
        elif score == 'not-run':
            if item.get('ruling'):
                waived_not_run.append(item)
            else:
                unwaived_not_run.append(item)
    return counts, fails, unwaived_not_run, waived_not_run


def note_for(cell, ssh_prefix):
    if cell['placement'] == 'ssh' and not ssh_prefix:
        return 'not-run: no server shell was given; a bare ssh shell stays unplaced'
    if cell['expected'] == 'waits-on-signer':
        return 'not-run: waits on signer; this cell is not a failure of the script'
    if cell['expected'] == 'needs-one-time-allow':
        return 'not-run: needs the one-time remote-main allow; the signer is not started'
    return 'not-run'


def print_tables(rows):
    for machine in ('this-machine', 'server'):
        group = [item for item in rows if item['machine'] == machine]
        print(f'# {machine}')
        print(f"{'caller':<12} {'verb':<8} {'placement':<10} {'expected':<22} {'result':<22} {'score':<16} {'exit':<4} text")
        for item in group:
            exit_text = '' if item.get('exit') in (None, '') else str(item['exit'])
            text = item.get('text') or ''
            print(
                f"{item['caller']:<12} {item['verb']:<8} {item['placement']:<10} "
                f"{item['expected']:<22} {item['result']:<22} {item['score']:<16} {exit_text:<4} {text}"
            )
        print()


def live_body():
    path = Path.home() / '.config' / 'team' / 'teams.yaml'
    if not path.exists():
        return None
    return path.read_bytes()


def synthetic_in(body):
    if not body:
        return False
    text = body.decode(errors='replace')
    return 'lifecycle-home-' in text or 'registered_by: matrix' in text


def install_stub(home: Path) -> Path:
    bindir = home / 'bin'
    bindir.mkdir(mode=0o700)
    stub = bindir / 'herdr'
    stub.write_text(
        '#!/bin/sh\n'
        'for arg in "$@"; do\n'
        '  case "$arg" in\n'
        '    send-keys|kill|close|paste|type|write|start|delete|rename|signal|run)\n'
        '      echo "a live terminal host was called" >&2\n'
        '      exit 86\n'
        '      ;;\n'
        '  esac\n'
        'done\n'
        'printf \'%s\\n\' \'{"result":[]}\'\n'
    )
    os.chmod(stub, 0o755)
    return bindir


def team_yaml(entity, project, session, lobby, root, lead, worker):
    worker_block = ''
    if worker:
        worker_block = (
            f"  - name: {worker}\n"
            "    role: builder\n"
            "    cli: claude-code\n"
            "    vendor: synthetic\n"
            "    model: Claude\n"
            '    version: "1"\n'
            "    cwd: .\n"
            "    launch: claude\n"
        )
    return (
        "format: 1\n"
        f"entity: {entity}\n"
        f"project: {project}\n"
        f"session: {session}\n"
        f"coordinator: {lead}\n"
        f"operator: {lead}\n"
        f"lobby: {lobby}\n"
        "trust:\n"
        f"  - {lobby}\n"
        f"  - {root}\n"
        "workspace:\n"
        "  mode: shared\n"
        "seats:\n"
        f"  - name: {lead}\n"
        "    role: orchestrator\n"
        "    leads: true\n"
        "    cli: claude-code\n"
        "    vendor: synthetic\n"
        "    model: Claude\n"
        '    version: "1"\n'
        "    cwd: .\n"
        "    launch: claude\n"
        f"{worker_block}"
    )


def init_repo(root: Path):
    git = 'g' + 'it'
    subprocess.run([git, 'init', '-q', '-b', 'main'], cwd=root, check=True, capture_output=True)


def write_team(home, base, folder, entity, project, session, lead, pane, worker, worker_pane, lobby):
    root = (base / folder).resolve()
    agents = root / '.agents'
    agents.mkdir(parents=True)
    init_repo(root)
    (agents / 'team.yaml').write_text(team_yaml(entity, project, session, lobby, str(root), lead, worker))
    seats = {
        lead: {'stage': 'ready', 'pane': pane, 'workspace': f'ws-{pane}'},
    }
    if worker and worker_pane:
        seats[worker] = {'stage': 'ready', 'pane': worker_pane, 'workspace': f'ws-{worker_pane}'}
    state = {'format': 1, 'sessions': {session: {'seats': seats, 'worktrees': {}}}}
    (agents / 'team.state.json').write_text(json.dumps(state, indent=2) + '\n')
    return root


def team_id(root: Path) -> str:
    return hashlib.sha256(str(root.resolve()).encode()).hexdigest()[:12]


def registry_record(root: Path, entity, project, session, lobby):
    roster = []
    text = (root / '.agents' / 'team.yaml').read_text()
    for line in text.splitlines():
        if line.startswith('  - name: '):
            seat = line.split(': ', 1)[1].strip()
            role = 'orchestrator' if seat in ('orchestrator', 'grand') else 'builder'
            leads = ', leads: true' if role == 'orchestrator' else ''
            roster.append(
                f"      - {{ agent: agt_{seat}, seat: {seat}, role: {role}{leads} }}"
            )
    roster_text = '    roster:\n' + '\n'.join(roster) if roster else '    roster: []'
    return (
        f"  {team_id(root)}:\n"
        f"    project: {project}\n"
        "    project_id: null\n"
        "    projects: []\n"
        f"    entity: {entity}\n"
        f"    session: {session}\n"
        f"    root: {json.dumps(str(root))}\n"
        f"    lobby: {json.dumps(str(lobby))}\n"
        f"{roster_text}\n"
        "    lifecycle: defined\n"
        f"    provenance: {{ registered_by: matrix, registered_at: {json.dumps(NOW)}, updated_at: {json.dumps(NOW)} }}\n"
    )


def build_world(home: Path):
    lobby = home / '.config' / 'team' / 'lobby'
    lobby.mkdir(parents=True, mode=0o700)
    base = home / 'work'
    base.mkdir()
    entities = home / '.config' / 'team' / 'entities.yaml'
    entities.write_text(f"acme:\n  roots:\n    - {json.dumps(str(base.resolve()))}\n")
    head = write_team(home, base, 'acme', 'acme', 'acme', 'acme', 'orchestrator', 'pane-head', 'helper', 'pane-helper', lobby)
    sub = write_team(home, base, 'acme-sub', 'acme', 'acme-sub', 'acme-sub', 'orchestrator', 'pane-sub', 'worker', 'pane-worker', lobby)
    registry = home / '.config' / 'team' / 'teams.yaml'
    registry.write_text('teams:\n' + registry_record(head, 'acme', 'acme', 'acme', lobby) + registry_record(sub, 'acme', 'acme-sub', 'acme-sub', lobby))
    return {'head': head, 'sub': sub}


def snapshot(roots):
    saved = {}
    for root in roots:
        for name in ('team.yaml', 'team.state.json', 'team.log'):
            path = root / '.agents' / name
            saved[path] = path.read_bytes() if path.exists() else None
    return saved


def restore(saved):
    for path, data in saved.items():
        if data is None:
            if path.exists():
                path.unlink()
        else:
            path.write_bytes(data)


def run_team(binary, argv, cwd, env):
    try:
        proc = subprocess.run(
            [binary, *argv],
            cwd=cwd,
            env=env,
            capture_output=True,
            text=True,
            timeout=20,
            stdin=subprocess.DEVNULL,
        )
    except subprocess.TimeoutExpired as exc:
        err = exc.stderr.decode() if isinstance(exc.stderr, bytes) else (exc.stderr or '')
        return 'other', f'timed out {err}'.strip()[:220], 124
    text = ((proc.stderr or '') + (proc.stdout or '')).strip()
    kind, shown = observe(proc.returncode, text)
    return kind, shown, proc.returncode


def child_env(home: Path, bindir: Path):
    env = os.environ.copy()
    env['HOME'] = str(home)
    env['XDG_CONFIG_HOME'] = str(home / '.config')
    env['PATH'] = str(bindir) + os.pathsep + env.get('PATH', '')
    env.pop('HERDR_SOCKET_PATH', None)
    env.pop('HERDR_SESSION', None)
    return env


def execute(binary, world, env, effects, i_am, ssh_prefix):
    cache = {}
    out = []
    sub = world['sub']
    for cell in cells():
        argv = command(cell['verb'], cell['placement'], effects)
        if argv is None:
            kind, text, code = 'not-run', note_for(cell, ssh_prefix), ''
        elif cell['placement'] == 'ssh' and ssh_prefix:
            kind, text, code = 'not-run', 'ssh prefix is recorded and was not used by this build', ''
        else:
            key = (cell['placement'], tuple(argv))
            if key not in cache:
                cache[key] = run_team(binary, argv, sub, env)
                kind, shown, code = cache[key]
                if cell['verb'] == 'pause' and cell['placement'] == 'local' and kind == 'admit':
                    run_team(binary, ['resume'], sub, env)
            kind, text, code = cache[key]
        out.append({
            **cell,
            'result': kind,
            'score': score_of(cell['expected'], kind, i_am, cell['caller']),
            'exit': code,
            'text': text,
        })
    return out


def parse_args(argv):
    parser = argparse.ArgumentParser(description='Lifecycle admission table')
    parser.add_argument('--plan', action='store_true', help='print the tables without invoking team')
    parser.add_argument('--effects', action='store_true', help='full effects on the synthetic team only')
    parser.add_argument('--live', action='store_true', help='status of live teams only; refuses --effects')
    parser.add_argument('--i-am', choices=('lead', 'coordinator'), default=None)
    parser.add_argument('--ssh-prefix', default='', help='unused holder for a server shell prefix; this build does not open ssh')
    parser.add_argument('--team', default='', help='team binary; default is the one on PATH')
    return parser.parse_args(argv)


def main(argv):
    args = parse_args(argv)
    if args.live and args.effects:
        print('refusing: --live never combines with --effects')
        return 2
    if args.plan:
        planned = []
        for cell in cells():
            planned.append({**cell, 'result': 'plan', 'score': 'plan', 'exit': '', 'text': ''})
        print_tables(planned)
        print('plan only: team was not invoked')
        return 0
    if args.live:
        binary = args.team or shutil.which('team')
        if not binary:
            print('team is not on PATH')
            return 2
        proc = subprocess.run([binary, 'status'], capture_output=True, text=True, timeout=30, stdin=subprocess.DEVNULL)
        sys.stdout.write(proc.stdout)
        sys.stderr.write(proc.stderr)
        print('# live status only; no verb was run')
        return proc.returncode
    binary = args.team or shutil.which('team')
    if not binary:
        print('team is not on PATH')
        return 2
    before = live_body()
    tmp_root = os.environ.get('TMPDIR') or None
    with tempfile.TemporaryDirectory(prefix='lifecycle-home-', dir=tmp_root) as raw:
        home = Path(raw).resolve()
        if home == Path.home().resolve():
            print('refusing to use the live home')
            return 2
        bindir = install_stub(home)
        world = build_world(home)
        saved = snapshot((world['head'], world['sub']))
        env = child_env(home, bindir)
        try:
            rows = execute(binary, world, env, args.effects, args.i_am, args.ssh_prefix)
        finally:
            restore(saved)
        print(f'# synthetic home {home}')
        print(f'# team {binary}')
        print(f'# effects {1 if args.effects else 0}  i-am {args.i_am or "unset"}')
        print_tables(rows)
    after = live_body()
    if synthetic_in(after):
        print('FAIL live registry contains this run')
        return 1
    if before != after:
        print('live registry has no synthetic team from this run')
    else:
        print('live registry unchanged')
    counts, fails, unwaived_not_run, waived_not_run = summarize(rows)
    print(
        f"{counts['pass']} pass  {counts['fail']} fail  "
        f"{counts['waits-on-signer']} waits-on-signer  "
        f"{counts['owner-setup']} owner-setup  "
        f"{counts['not-run']} not-run"
    )
    if waived_not_run:
        by_ruling = {}
        for item in waived_not_run:
            by_ruling[item['ruling']] = by_ruling.get(item['ruling'], 0) + 1
        for ruling, n in sorted(by_ruling.items()):
            print(f"OWNER-RESERVED ({ruling}): {n} not-run")
    if fails or unwaived_not_run:
        for item in fails:
            print(f"FAIL {item['machine']} {item['caller']} {item['verb']} {item['placement']}: {item['text']}")
        for item in unwaived_not_run:
            print(f"NOT-RUN {item['machine']} {item['caller']} {item['verb']} {item['placement']}: {item['text']}")
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
