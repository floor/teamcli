#!/usr/bin/env python3
"""Lifecycle acceptance matrix (7 verbs x 2 callers x 3 placements = 42 cells).

  python3 scripts/lifecycle-matrix.py --plan
  python3 scripts/lifecycle-matrix.py --effects
  python3 scripts/lifecycle-matrix.py --effects --team /path/to/team
  python3 scripts/lifecycle-matrix.py --live

Every synthetic run creates isolated throwaway homes (HOME1 for local +
coordinator/lead callers, HOME2 for the synthetic remote peer) and starts
private scratch terminal-host sessions named per run (`--session <scratch>` on
every terminal-host command). Live sessions, live panes, the live HOME, the
credential store, and the real lead signer are never touched.

Synthetic seats run a plain shell loop stub named `claude` inside each scratch
HOME's bin directory (never a real agent CLI, never with owner credentials).

Scoring:
  Every cell scores one of: pass, fail, waits-on-signer, owner-setup, not-run.
  Only pass counts toward green. The summary prints all five counts.
  Any fail or unwaived not-run cell exits 1. Only cells belonging to a named
  owner-reserved class listed with its ruling (bare ssh: owner-ruling (a)) may
  be not-run without failing the run.

Modes:
  default    admission + dry-run probe through real placed scratch panes
  --effects  full real up -> add -> swap -> pause -> resume -> restart ->
             remove -> down sequence on synthetic stub seats
  --live     read-only `team status` on live teams; refuses `--effects`
  --plan     print the 42-cell matrix without invoking team
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import platform
import pwd
import shlex
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
import uuid
from pathlib import Path

VERBS = ('up', 'add', 'swap', 'pause', 'restart', 'remove', 'down')
CALLERS = ('lead', 'coordinator')
SCORES = ('pass', 'fail', 'waits-on-signer', 'owner-setup', 'not-run')
OWNER_RULING_SSH = 'owner-ruling (a)'
NOW = '2026-12-16T00:00:00Z'
REPO_ROOT = Path(__file__).resolve().parent.parent
REMOTE_HELPER = REPO_ROOT / 'scripts' / 'lifecycle-matrix-remote.ts'
REMOTE_PRELOAD = REPO_ROOT / 'scripts' / 'lifecycle-matrix-preload.ts'


def machine_label(explicit: str = '') -> str:
    if explicit:
        return explicit
    sys_name = platform.system().lower()
    host = socket.gethostname().split('.')[0].lower()
    return f'{sys_name}:{host}'


def row(caller, verb, placement, expected, machine, ruling=''):
    item = {
        'caller': caller,
        'verb': verb,
        'placement': placement,
        'expected': expected,
        'machine': machine,
    }
    if ruling:
        item['ruling'] = ruling
    return item


def cells(label: str = 'this-machine'):
    rows = []
    for caller in CALLERS:
        for verb in VERBS:
            rows.append(row(caller, verb, 'local', 'admit', label))
            if caller == 'lead':
                rows.append(row(caller, verb, 'machine', 'waits-on-signer', label))
            else:
                rows.append(row(caller, verb, 'machine', 'admit', label))
            rows.append(row(caller, verb, 'ssh', OWNER_RULING_SSH, 'bare-ssh', ruling=OWNER_RULING_SSH))
    return rows


def score_of(expected, kind, ruling=''):
    if kind == 'not-run':
        return 'not-run'
    if expected == OWNER_RULING_SSH:
        return 'not-run' if ruling == OWNER_RULING_SSH else 'fail'
    if expected == 'waits-on-signer':
        return 'waits-on-signer' if kind == 'waits-on-signer' else 'fail'
    if expected == 'needs-one-time-allow':
        return 'owner-setup' if kind == 'needs-one-time-allow' else 'fail'
    if expected == 'admit':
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


def observe(code, text):
    flat = ' '.join(text.split())
    if 'unknown option --machine' in flat:
        return 'no-verb', flat[:220]
    if 'no remote main orchestrator is allowed' in flat:
        return 'needs-one-time-allow', flat[:220]
    if 'only the placed entity main' in flat and 'on another machine' in flat:
        return 'waits-on-signer', flat[:220]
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


def print_tables(rows):
    groups = []
    for item in rows:
        if item['machine'] not in groups:
            groups.append(item['machine'])
    for group_name in groups:
        group = [item for item in rows if item['machine'] == group_name]
        print(f'# {group_name}')
        print(f"{'caller':<12} {'verb':<8} {'placement':<10} {'expected':<22} {'result':<22} {'score':<16} {'exit':<4} text")
        for item in group:
            exit_text = '' if item.get('exit') in (None, '') else str(item['exit'])
            text = item.get('text') or ''
            print(
                f"{item['caller']:<12} {item['verb']:<8} {item['placement']:<10} "
                f"{item['expected']:<22} {item['result']:<22} {item['score']:<16} {exit_text:<4} {text}"
            )
        print()


def real_account_home() -> Path:
    return Path(pwd.getpwuid(os.getuid()).pw_dir).resolve()


def real_daemon_snapshot() -> dict[str, object]:
    """Read-only snapshot of the real account's daemon PID and daemon.sock inode."""
    real_home = real_account_home()
    cfg = real_home / '.config' / 'team'
    sock = cfg / 'daemon.sock'
    state_file = cfg / 'daemon.state.json'
    sock_inode: int | None = None
    sock_dev: int | None = None
    try:
        st = os.lstat(sock)
        sock_inode = st.st_ino
        sock_dev = st.st_dev
    except FileNotFoundError:
        pass
    pid: int | None = None
    try:
        data = json.loads(state_file.read_text())
        raw_pid = data.get('pid')
        if isinstance(raw_pid, int):
            pid = raw_pid
    except Exception:
        pass
    return {
        'home': str(real_home),
        'socket': str(sock),
        'inode': sock_inode,
        'dev': sock_dev,
        'pid': pid,
    }


def format_daemon_snapshot(tag: str, snap: dict[str, object]) -> str:
    pid_txt = 'none' if snap['pid'] is None else str(snap['pid'])
    ino_txt = 'absent' if snap['inode'] is None else str(snap['inode'])
    return f"# real daemon {tag}: pid={pid_txt} socket={snap['socket']} inode={ino_txt}"


def live_body():
    path = real_account_home() / '.config' / 'team' / 'teams.yaml'
    if not path.exists():
        return None
    return path.read_bytes()


def synthetic_in(body):
    if not body:
        return False
    text = body.decode(errors='replace')
    return (
        'lifecycle-home-' in text
        or 'lm-r-' in text
        or 'lm-s-' in text
        or 'lm-p-' in text
        or 'registered_by: matrix' in text
    )


def find_bun(explicit: str = '') -> str:
    if explicit:
        return explicit
    for candidate in (
        shutil.which('bun.real'),
        str(Path.home() / '.bun' / 'bin' / 'bun.real'),
        shutil.which('bun'),
        str(Path.home() / '.bun' / 'bin' / 'bun'),
    ):
        if candidate and Path(candidate).is_file() and os.access(candidate, os.X_OK):
            return candidate
    raise SystemExit('bun executable not found; pass --bun')


def find_herdr() -> str:
    found = shutil.which('herdr')
    if not found:
        raise SystemExit('herdr executable not found on PATH')
    return found


def base_path_without_real_clis(bindir: Path, team_bin: Path, bun_bin: Path, herdr_bin: Path) -> str:
    parts = [str(bindir)]
    for extra in (team_bin.parent, bun_bin.parent, herdr_bin.parent):
        s = str(extra)
        if s not in parts:
            parts.append(s)
    for part in os.environ.get('PATH', '').split(os.pathsep):
        if part and part not in parts:
            parts.append(part)
    return os.pathsep.join(parts)


def install_shell_rc(home: Path, bindir: Path):
    line = (
        f'export PATH={shlex.quote(str(bindir))}:"$PATH"\n'
        'export TEAM_NO_SYSTEM_SECRETS=1\n'
        'export TEAM_NO_SYSTEM_TRASH=1\n'
    )
    for rc in ('.zshenv', '.zprofile', '.zshrc', '.profile', '.bashrc'):
        (home / rc).write_text(line)


def install_stub_cli(bun_bin: str, bindir: Path, source_dir: Path) -> Path:
    """Compiles a minimal interactive stub binary named `claude` (no real CLI, no credentials).

    Compiling with `bun build --compile` ensures both argv[0] and kernel process
    comm equal `claude` on macOS and Linux, and raw-mode input keeps the idle
    composer frame intact under bracketed paste, ctrl+c, /exit, and SIGTERM.
    """
    src = source_dir / 'stub-claude.ts'
    out = bindir / 'claude'
    src.write_text(
        'const args = process.argv.slice(2);\n'
        'if (args.includes("--version") || args.includes("-v")) {\n'
        '  process.stdout.write("2.1.302 (Claude Code)\\n");\n'
        '  process.exit(0);\n'
        '}\n'
        'if (args[0] === "auth" && args[1] === "status") {\n'
        '  process.stdout.write(\'{"loggedIn":true}\\n\');\n'
        '  process.exit(0);\n'
        '}\n'
        'let modelLabel = "Opus 5.5";\n'
        'const mIdx = args.indexOf("--model");\n'
        'if (mIdx >= 0 && args[mIdx + 1]) {\n'
        '  const m = args[mIdx + 1]!.toLowerCase();\n'
        '  if (m.includes("sonnet") && (m.includes("5-0") || m.includes("5.0"))) modelLabel = "Sonnet 5.0";\n'
        '}\n'
        'let buf = "";\n'
        'let header = "";\n'
        'const draw = () => {\n'
        '  const top = header ? `${header}\\r\\n` : "";\n'
        '  const shown = buf.slice(-46);\n'
        '  process.stdout.write(\n'
        '    "\\x1b]0;✳ Claude Code\\x07" +\n'
        '    `\\x1b[2J\\x1b[H${top}` +\n'
        '    "─────────────────────────────────────────────────────\\r\\n" +\n'
        '    `❯ ${shown}\\r\\n` +\n'
        '    "─────────────────────────────────────────────────────\\r\\n" +\n'
        '    `  ⏵⏵ bypass permissions on (shift+tab to cycle) · ${modelLabel}\\r\\n`,\n'
        '  );\n'
        '};\n'
        'for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {\n'
        '  process.on(sig, () => process.exit(0));\n'
        '}\n'
        'draw();\n'
        'if (process.stdin.isTTY) process.stdin.setRawMode(true);\n'
        'process.stdin.resume();\n'
        'process.stdin.setEncoding("utf8");\n'
        'process.stdin.on("data", (chunk: string) => {\n'
        '  const cleaned = chunk.replace(/\\x1b\\[[0-9;?]*[ -/]*[@-~]/g, "");\n'
        '  let changed = false;\n'
        '  for (const ch of cleaned) {\n'
        '    if (ch === "\\x03" || ch === "\\x15") {\n'
        '      buf = "";\n'
        '      changed = true;\n'
        '    } else if (ch === "\\x04") {\n'
        '      process.exit(0);\n'
        '    } else if (ch === "\\r" || ch === "\\n") {\n'
        '      const line = buf.trim();\n'
        '      if (line === "/exit") {\n'
        '        process.stdout.write("\\r\\nGoodbye\\r\\n");\n'
        '        process.exit(0);\n'
        '      }\n'
        '      buf = "";\n'
        '      if (line !== "") header = "⏺ Received.";\n'
        '      changed = true;\n'
        '    } else if (ch === "\\x7f" || ch === "\\b") {\n'
        '      buf = buf.slice(0, -1);\n'
        '      changed = true;\n'
        '    } else if (ch >= " ") {\n'
        '      buf += ch;\n'
        '      changed = true;\n'
        '    }\n'
        '  }\n'
        '  if (changed) draw();\n'
        '});\n'
        'process.stdin.on("end", () => process.exit(0));\n'
    )
    res = subprocess.run(
        [bun_bin, 'build', '--compile', str(src), '--outfile', str(out)],
        capture_output=True,
        text=True,
        timeout=30,
        stdin=subprocess.DEVNULL,
    )
    if res.returncode != 0:
        raise RuntimeError(f'failed to compile stub claude: {res.stderr or res.stdout}')
    os.chmod(out, 0o755)
    return out


def install_team_wrapper(bindir: Path, bun_bin: str, explicit_team: str) -> Path:
    """Returns a stable executable path for `team` inside the scratch HOME."""
    if explicit_team:
        target = Path(explicit_team).resolve()
        if not target.is_file():
            raise SystemExit(f'--team not found: {explicit_team}')
        wrapper = bindir / 'team'
        wrapper.write_text(
            '#!/bin/sh\n'
            f'exec {shlex.quote(str(target))} "$@"\n'
        )
        os.chmod(wrapper, 0o755)
        return wrapper
    wrapper = bindir / 'team'
    cli_ts = REPO_ROOT / 'src' / 'cli.ts'
    wrapper.write_text(
        '#!/bin/sh\n'
        f'exec {shlex.quote(bun_bin)} run {shlex.quote(str(cli_ts))} "$@"\n'
    )
    os.chmod(wrapper, 0o755)
    return wrapper


def install_ssh_bridge(bindir: Path, bun_bin: str, run_root: Path, peer_home: Path, peer_key: Path, peer_path: str):
    """Routes synthetic `ssh ... team remote-main ...` calls to the second synthetic HOME."""
    bridge = bindir / 'ssh'
    bridge.write_text(
        f'#!{sys.executable}\n'
        'import os, shlex, subprocess, sys\n'
        'args = sys.argv[1:]\n'
        'if not args:\n'
        '    sys.stderr.write("synthetic ssh bridge: missing args\\n")\n'
        '    sys.exit(255)\n'
        'cmd_str = args[-1]\n'
        'tokens = shlex.split(cmd_str)\n'
        'idx = -1\n'
        'for i in range(len(tokens) - 1):\n'
        '    if tokens[i] == "team" and tokens[i + 1] == "remote-main":\n'
        '        idx = i + 2\n'
        '        break\n'
        'if idx < 0:\n'
        '    sys.stderr.write(f"synthetic ssh bridge: unexpected command: {cmd_str}\\n")\n'
        '    sys.exit(255)\n'
        'remote_args = tokens[idx:]\n'
        'env = os.environ.copy()\n'
        f'env["HOME"] = {str(peer_home)!r}\n'
        f'env["XDG_CONFIG_HOME"] = {str(peer_home / ".config")!r}\n'
        f'env["PATH"] = {peer_path!r}\n'
        'env["TEAM_NO_SYSTEM_SECRETS"] = "1"\n'
        'env["TEAM_NO_SYSTEM_TRASH"] = "1"\n'
        'for k in ("HERDR_SOCKET_PATH", "HERDR_SESSION", "HERDR_PANE_ID"):\n'
        '    env.pop(k, None)\n'
        'proc = subprocess.run([\n'
        f'    {bun_bin!r}, "--preload", {str(REMOTE_PRELOAD)!r}, {str(REMOTE_HELPER)!r},\n'
        f'    "run", {str(run_root)!r}, {str(peer_home)!r}, {str(peer_key)!r}, "--", *remote_args,\n'
        '], env=env)\n'
        'sys.exit(proc.returncode)\n'
    )
    os.chmod(bridge, 0o755)


def team_yaml(entity, project, session, lobby, root, lead, worker):
    worker_block = ''
    if worker:
        worker_block = (
            f'  - name: {worker}\n'
            '    role: builder\n'
            '    cli: claude-code\n'
            '    launcher: claude-code\n'
            '    vendor: anthropic\n'
            '    model: Claude Opus\n'
            '    version: "5.5"\n'
            '    cwd: .\n'
            '    launch: claude\n'
        )
    return (
        'format: 1\n'
        f'entity: {entity}\n'
        f'project: {project}\n'
        f'session: {session}\n'
        f'coordinator: {lead}\n'
        f'operator: {lead}\n'
        f'lobby: {lobby}\n'
        'trust:\n'
        f'  - {lobby}\n'
        f'  - {root}\n'
        'workspace:\n'
        '  mode: shared\n'
        'seats:\n'
        f'  - name: {lead}\n'
        '    role: orchestrator\n'
        '    leads: true\n'
        '    cli: claude-code\n'
        '    launcher: claude-code\n'
        '    vendor: anthropic\n'
        '    model: Claude Opus\n'
        '    version: "5.5"\n'
        '    cwd: .\n'
        '    launch: claude\n'
        f'{worker_block}'
    )


def init_repo(root: Path):
    subprocess.run(['git', 'init', '-q', '-b', 'main'], cwd=root, check=True, capture_output=True)
    subprocess.run(['git', 'config', 'user.email', 'matrix@example.invalid'], cwd=root, check=True, capture_output=True)
    subprocess.run(['git', 'config', 'user.name', 'Matrix'], cwd=root, check=True, capture_output=True)
    (root / 'README.md').write_text('synthetic lifecycle matrix fixture\n')
    subprocess.run(['git', 'add', 'README.md'], cwd=root, check=True, capture_output=True)
    subprocess.run(['git', 'commit', '-q', '-m', 'init'], cwd=root, check=True, capture_output=True)


def write_team(base, folder, entity, project, session, lead, worker, lobby):
    root = (base / folder).resolve()
    agents = root / '.agents'
    agents.mkdir(parents=True)
    init_repo(root)
    (agents / 'team.yaml').write_text(team_yaml(entity, project, session, lobby, str(root), lead, worker))
    state = {'format': 1, 'sessions': {session: {'seats': {}, 'worktrees': {}}}}
    (agents / 'team.state.json').write_text(json.dumps(state, indent=2) + '\n')
    return root


def team_id(root: Path) -> str:
    return hashlib.sha256(str(root.resolve()).encode()).hexdigest()[:12]


def registry_record(root: Path, entity, project, session, lobby, project_id=None, lifecycle='defined'):
    roster = []
    text = (root / '.agents' / 'team.yaml').read_text()
    for line in text.splitlines():
        if line.startswith('  - name: '):
            seat = line.split(': ', 1)[1].strip()
            role = 'orchestrator' if seat == 'orchestrator' else 'builder'
            leads = ', leads: true' if role == 'orchestrator' else ''
            roster.append(
                f'      - {{ agent: agt_{seat}, seat: {seat}, role: {role}{leads} }}'
            )
    roster_text = '    roster:\n' + '\n'.join(roster) if roster else '    roster: []'
    pid_line = '    project_id: null\n' if project_id is None else f'    project_id: {json.dumps(project_id)}\n'
    return (
        f'  {team_id(root)}:\n'
        f'    project: {project}\n'
        f'{pid_line}'
        '    projects: []\n'
        f'    entity: {entity}\n'
        f'    session: {session}\n'
        f'    root: {json.dumps(str(root))}\n'
        f'    lobby: {json.dumps(str(lobby))}\n'
        f'{roster_text}\n'
        f'    lifecycle: {lifecycle}\n'
        f'    provenance: {{ registered_by: matrix, registered_at: {json.dumps(NOW)}, updated_at: {json.dumps(NOW)} }}\n'
    )


def scratch_env(home: Path, path_str: str) -> dict[str, str]:
    env = os.environ.copy()
    env['HOME'] = str(home)
    env['XDG_CONFIG_HOME'] = str(home / '.config')
    env['PATH'] = path_str
    env['TEAM_NO_SYSTEM_SECRETS'] = '1'
    env['TEAM_NO_SYSTEM_TRASH'] = '1'
    for key in ('HERDR_SOCKET_PATH', 'HERDR_SESSION', 'HERDR_PANE_ID', 'AGENT_UNATTENDED'):
        env.pop(key, None)
    return env


def run_herdr(herdr_bin: str, session: str, args: list[str], env: dict[str, str], timeout: int = 15) -> subprocess.CompletedProcess:
    return subprocess.run(
        [herdr_bin, '--session', session, *args],
        env=env,
        capture_output=True,
        text=True,
        timeout=timeout,
        stdin=subprocess.DEVNULL,
    )


class ScratchDaemon:
    """Owns one isolated foreground `team daemon run` inside a throwaway HOME.

    Never installed or registered with launchd/systemd; its socket and state live
    strictly under `self.home`, never touching the live daemon, socket, or roots.
    """

    def __init__(self, name: str, bun_bin: str, team_bin: Path, run_root: Path, home: Path, env: dict[str, str]):
        self.name = name
        self.bun_bin = bun_bin
        self.team_bin = team_bin
        self.run_root = run_root
        self.home = home.resolve()
        self.env = env
        self.socket_path = (self.home / '.config' / 'team' / 'daemon.sock').resolve()
        self.proc: subprocess.Popen | None = None
        self.pid: int | None = None
        self.verified_gone: bool = False

    def assert_socket_isolated(self):
        real_sock = (real_account_home() / '.config' / 'team' / 'daemon.sock').resolve()
        if not self.socket_path.is_relative_to(self.home):
            raise RuntimeError(f'scratch daemon socket {self.socket_path} is outside synthetic home {self.home}')
        if self.socket_path == real_sock:
            raise RuntimeError(f'scratch daemon socket {self.socket_path} matches the real daemon socket')

    def start(self):
        self.assert_socket_isolated()
        self.proc = subprocess.Popen(
            [
                self.bun_bin,
                '--preload',
                str(REMOTE_PRELOAD),
                str(REMOTE_HELPER),
                'daemon',
                str(self.run_root),
                str(self.home),
                'run',
            ],
            cwd=str(self.home),
            env=self.env,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
        )
        self.pid = self.proc.pid
        deadline = time.monotonic() + 20.0
        while time.monotonic() < deadline:
            if self.proc.poll() is not None:
                raise RuntimeError(f'scratch daemon {self.name} in {self.home} exited early ({self.proc.returncode})')
            if self.socket_path.exists():
                self.assert_socket_isolated()
                res = subprocess.run(
                    [str(self.team_bin), 'daemon', 'status'],
                    cwd=str(self.home),
                    env=self.env,
                    capture_output=True,
                    text=True,
                    timeout=5,
                    stdin=subprocess.DEVNULL,
                )
                out = (res.stdout or '').lower()
                if res.returncode == 0 and 'running' in out and 'not running' not in out:
                    return
            time.sleep(0.15)
        raise RuntimeError(f'scratch daemon {self.name} in {self.home} did not become ready in time')

    def stop(self):
        if self.proc is not None and self.proc.poll() is None:
            try:
                os.killpg(self.proc.pid, signal.SIGTERM)
            except Exception:
                try:
                    self.proc.terminate()
                except Exception:
                    pass
            try:
                self.proc.wait(timeout=5)
            except Exception:
                try:
                    os.killpg(self.proc.pid, signal.SIGKILL)
                except Exception:
                    pass
                try:
                    self.proc.wait(timeout=2)
                except Exception:
                    pass
        if self.pid is not None:
            deadline = time.monotonic() + 3.0
            while time.monotonic() < deadline:
                try:
                    os.kill(self.pid, 0)
                except ProcessLookupError:
                    self.verified_gone = True
                    return
                except PermissionError:
                    break
                time.sleep(0.05)
            self.verified_gone = False


class ScratchSession:
    """Owns one isolated scratch herdr server under a throwaway HOME."""

    def __init__(self, herdr_bin: str, session: str, env: dict[str, str]):
        self.herdr_bin = herdr_bin
        self.session = session
        self.env = env
        self.proc: subprocess.Popen | None = None

    def start(self):
        self.proc = subprocess.Popen(
            [self.herdr_bin, '--session', self.session, 'server'],
            env=self.env,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
        )
        deadline = time.monotonic() + 15.0
        while time.monotonic() < deadline:
            res = run_herdr(self.herdr_bin, self.session, ['workspace', 'list'], self.env, timeout=5)
            if res.returncode == 0:
                return
            time.sleep(0.1)
        raise RuntimeError(f'scratch herdr session {self.session} did not start in time')

    def create_placed_caller(self, team_root: Path, seat_name: str, control_dir: Path) -> dict[str, str]:
        control_dir.mkdir(parents=True, exist_ok=True)
        res = run_herdr(
            self.herdr_bin,
            self.session,
            ['workspace', 'create', '--cwd', str(team_root), '--label', f'{seat_name} · matrix', '--no-focus'],
            self.env,
        )
        if res.returncode != 0:
            raise RuntimeError(f'workspace create failed in {self.session}: {res.stderr or res.stdout}')
        created = json.loads(res.stdout)
        result = created.get('result', created)
        ws = result.get('workspace', result)
        root_pane = result.get('root_pane', {})
        ws_id = ws.get('workspace_id') or ws.get('id') or result.get('workspace_id')
        pane_id = root_pane.get('pane_id') or ws.get('pane_id') or result.get('pane_id')
        if not ws_id or not pane_id:
            raise RuntimeError(f'unexpected workspace create output in {self.session}: {res.stdout.strip()}')

        rep = run_herdr(
            self.herdr_bin,
            self.session,
            ['pane', 'report-agent', '--source', 'matrix', '--agent', 'claude-code', '--state', 'idle', pane_id],
            self.env,
        )
        if rep.returncode != 0:
            raise RuntimeError(f'pane report-agent failed: {rep.stderr or rep.stdout}')
        ren = run_herdr(
            self.herdr_bin,
            self.session,
            ['agent', 'rename', pane_id, seat_name],
            self.env,
        )
        if ren.returncode != 0:
            raise RuntimeError(f'agent rename failed: {ren.stderr or ren.stdout}')

        # Wait for pane shell to be ready, then start the tiny command dispatcher loop inside the pane.
        time.sleep(0.35)
        loop_script = control_dir / 'dispatcher.sh'
        ready_file = control_dir / 'ready'
        cmd_file = control_dir / 'cmd.sh'
        out_file = control_dir / 'stdout.txt'
        err_file = control_dir / 'stderr.txt'
        exit_file = control_dir / 'exit.txt'
        boot_file = control_dir / 'booted'
        loop_script.write_text(
            '#!/bin/sh\n'
            f'touch {shlex.quote(str(boot_file))}\n'
            'while true; do\n'
            f'  if [ -f {shlex.quote(str(ready_file))} ]; then\n'
            f'    rm -f {shlex.quote(str(ready_file))}\n'
            f'    sh {shlex.quote(str(cmd_file))} >{shlex.quote(str(out_file))} 2>{shlex.quote(str(err_file))}\n'
            '    rc=$?\n'
            f'    printf "%s\\n" "$rc" >{shlex.quote(str(exit_file))}.tmp\n'
            f'    mv {shlex.quote(str(exit_file))}.tmp {shlex.quote(str(exit_file))}\n'
            '  fi\n'
            '  sleep 0.05\n'
            'done\n'
        )
        os.chmod(loop_script, 0o755)
        run_herdr(self.herdr_bin, self.session, ['pane', 'send-text', pane_id, f'sh {shlex.quote(str(loop_script))}'], self.env)
        run_herdr(self.herdr_bin, self.session, ['pane', 'send-keys', pane_id, 'enter'], self.env)
        deadline = time.monotonic() + 10.0
        while time.monotonic() < deadline and not boot_file.exists():
            time.sleep(0.05)
        if not boot_file.exists():
            raise RuntimeError(f'caller dispatcher did not start in pane {pane_id} of {self.session}')

        # Record the placed pane in team.state.json so TeamCLI verifies caller pane ownership.
        state_path = team_root / '.agents' / 'team.state.json'
        state = json.loads(state_path.read_text())
        sess_state = state.setdefault('sessions', {}).setdefault(self.session, {'seats': {}, 'worktrees': {}})
        sess_state.setdefault('seats', {})[seat_name] = {
            'stage': 'ready',
            'pane': pane_id,
            'workspace': ws_id,
        }
        state_path.write_text(json.dumps(state, indent=2) + '\n')

        return {
            'session': self.session,
            'workspace': ws_id,
            'pane': pane_id,
            'ready': str(ready_file),
            'cmd': str(cmd_file),
            'out': str(out_file),
            'err': str(err_file),
            'exit': str(exit_file),
        }

    def stop(self):
        try:
            run_herdr(self.herdr_bin, self.session, ['session', 'stop', self.session], self.env, timeout=10)
        except Exception:
            pass
        if self.proc is not None and self.proc.poll() is None:
            try:
                os.killpg(self.proc.pid, signal.SIGTERM)
            except Exception:
                try:
                    self.proc.terminate()
                except Exception:
                    pass
            try:
                self.proc.wait(timeout=3)
            except Exception:
                try:
                    os.killpg(self.proc.pid, signal.SIGKILL)
                except Exception:
                    pass


def wait_seat_idle(herdr_bin: str, session: str, env: dict[str, str], seat_name: str, timeout: float = 5.0):
    """Waits briefly for herdr's agent-status detector (~1 s debounce) to settle to idle."""
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        res = run_herdr(herdr_bin, session, ['agent', 'list'], env, timeout=5)
        if res.returncode == 0:
            try:
                data = json.loads(res.stdout)
                agents = data.get('result', data).get('agents', [])
                for agent in agents:
                    if agent.get('name') == seat_name and agent.get('agent_status') in ('idle', 'done'):
                        return
            except Exception:
                pass
        time.sleep(0.2)


def run_in_placed_pane(caller_pane: dict[str, str], team_bin: Path, argv: list[str], cwd: Path, timeout: int = 120):
    ready_file = Path(caller_pane['ready'])
    cmd_file = Path(caller_pane['cmd'])
    out_file = Path(caller_pane['out'])
    err_file = Path(caller_pane['err'])
    exit_file = Path(caller_pane['exit'])
    for p in (ready_file, exit_file, out_file, err_file):
        if p.exists():
            p.unlink()
    quoted = ' '.join(shlex.quote(arg) for arg in [str(team_bin), *argv])
    cmd_file.write_text(
        '#!/bin/sh\n'
        f'cd {shlex.quote(str(cwd))} || exit 2\n'
        f'{quoted}\n'
    )
    os.chmod(cmd_file, 0o755)
    ready_file.write_text('go\n')

    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if exit_file.exists():
            code = int(exit_file.read_text().strip() or '1')
            stdout = out_file.read_text(errors='replace') if out_file.exists() else ''
            stderr = err_file.read_text(errors='replace') if err_file.exists() else ''
            text = (stderr + '\n' + stdout).strip() if stderr and stdout else (stderr or stdout).strip()
            kind, shown = observe(code, text)
            return kind, shown, code
        time.sleep(0.05)
    return 'other', f'timed out after {timeout}s', 124


def cleanup_watch_and_bus(home: Path):
    """Best-effort cleanup of any watch/bus/daemon pids recorded inside a scratch HOME."""
    for pid_file in home.rglob('*.pid'):
        try:
            pid = int(pid_file.read_text().strip())
            if pid > 1:
                os.kill(pid, signal.SIGTERM)
        except Exception:
            pass


def verb_command(caller: str, verb: str, placement: str, effects: bool, peer_team: str) -> list[str]:
    dry = [] if effects or verb == 'pause' else ['--dry-run']
    if placement == 'machine':
        if verb == 'up':
            return ['up', '--machine', 'peer-box', '--team', peer_team, *dry]
        if verb == 'add':
            return ['add', 'extra', '--preset', 'claude-code', '--model', 'Claude Sonnet', '--version', '5.0', '--machine', 'peer-box', '--team', peer_team, *dry]
        if verb == 'swap':
            return ['swap', f'worker@{peer_team}', 'claude-code', '--model', 'Claude Sonnet', '--version', '5.0', '--machine', 'peer-box', *dry]
        if verb == 'pause':
            return ['pause', '--team', peer_team, '--machine', 'peer-box', '--reason', 'matrix']
        if verb == 'restart':
            return ['restart', f'worker@{peer_team}', '--machine', 'peer-box', *dry]
        if verb == 'remove':
            target = 'extra' if effects else 'worker'
            return ['remove', f'{target}@{peer_team}', '--machine', 'peer-box', *dry]
        if verb == 'down':
            return ['down', '--machine', 'peer-box', '--team', peer_team, *dry]
    else:
        if verb == 'up':
            return ['up', *dry]
        if verb == 'add':
            return ['add', 'extra', '--preset', 'claude-code', '--model', 'Claude Sonnet', '--version', '5.0', *dry]
        if verb == 'swap':
            return ['swap', 'worker', 'claude-code', '--model', 'Claude Sonnet', '--version', '5.0', *dry]
        if verb == 'pause':
            return ['pause', '--reason', 'matrix']
        if verb == 'restart':
            return ['restart', 'worker', *dry]
        if verb == 'remove':
            target = 'extra' if effects else 'worker'
            return ['remove', target, *dry]
        if verb == 'down':
            if caller == 'lead' and effects:
                return ['down', 'worker']
            return ['down', *dry]
    raise SystemExit(f'unknown verb {verb}')


def run_helper(bun_bin: str, home: Path, env: dict[str, str], args: list[str]):
    res = subprocess.run(
        [bun_bin, '--preload', str(REMOTE_PRELOAD), str(REMOTE_HELPER), *args],
        env=env,
        capture_output=True,
        text=True,
        timeout=30,
        stdin=subprocess.DEVNULL,
    )
    if res.returncode != 0:
        raise RuntimeError(f'lifecycle-matrix-remote {" ".join(args[:2])} failed ({res.returncode}): {res.stderr or res.stdout}')


def reset_team_state(team_root: Path, session: str):
    agents = team_root / '.agents'
    state = {'format': 1, 'sessions': {session: {'seats': {}, 'worktrees': {}}}}
    (agents / 'team.state.json').write_text(json.dumps(state, indent=2) + '\n')


def ensure_private_config(home: Path) -> Path:
    cfg = home / '.config'
    cfg.mkdir(exist_ok=True)
    os.chmod(cfg, 0o700)
    team_cfg = cfg / 'team'
    team_cfg.mkdir(exist_ok=True)
    os.chmod(team_cfg, 0o700)
    return team_cfg


def execute_matrix(team_explicit: str, bun_bin: str, herdr_bin: str, effects: bool, label: str):
    run_id = uuid.uuid4().hex[:6]
    sess_head = f'lmh-{run_id}'
    sess_sub = f'lms-{run_id}'
    sess_peer = f'lmp-{run_id}'
    # Keep Unix domain socket paths well below macOS SUN_PATH_MAX (104 bytes).
    tmp_root = '/tmp' if Path('/tmp').is_dir() else (os.environ.get('TMPDIR') or None)

    sessions: list[ScratchSession] = []
    with tempfile.TemporaryDirectory(prefix='lm-r-', dir=tmp_root) as raw_root:
        run_root = Path(raw_root).resolve()
        os.chmod(run_root, 0o700)
        (run_root / '.lifecycle-matrix-run').write_text(f'{run_id}\n')
        home1 = (run_root / 'h1').resolve()
        home2 = (run_root / 'h2').resolve()
        home1.mkdir(mode=0o700)
        home2.mkdir(mode=0o700)
        if home1 == real_account_home() or home2 == real_account_home():
            raise SystemExit('refusing to use the live home')
        os.chmod(home1, 0o700)
        os.chmod(home2, 0o700)
        team_cfg1 = ensure_private_config(home1)
        team_cfg2 = ensure_private_config(home2)

        bin1 = home1 / 'bin'
        bin2 = home2 / 'bin'
        bin1.mkdir(mode=0o700)
        bin2.mkdir(mode=0o700)
        os.chmod(bin1, 0o700)
        os.chmod(bin2, 0o700)
        stub_claude = install_stub_cli(bun_bin, bin1, home1)
        shutil.copy2(stub_claude, bin2 / 'claude')
        os.chmod(bin2 / 'claude', 0o755)
        install_shell_rc(home1, bin1)
        install_shell_rc(home2, bin2)
        team1 = install_team_wrapper(bin1, bun_bin, team_explicit)
        team2 = install_team_wrapper(bin2, bun_bin, team_explicit)

        path1 = base_path_without_real_clis(bin1, team1, Path(bun_bin), Path(herdr_bin))
        path2 = base_path_without_real_clis(bin2, team2, Path(bun_bin), Path(herdr_bin))
        peer_key = home2 / '.matrix-owner-key.json'
        install_ssh_bridge(bin1, bun_bin, run_root, home2, peer_key, path2)

        env1 = scratch_env(home1, path1)
        env2 = scratch_env(home2, path2)

        # Build HOME1 (entity head `acme` + ordinary sub-team `acme-sub`).
        base1 = home1 / 'work'
        base1.mkdir()
        lobby_head = team_cfg1 / 'lobby-head'
        lobby_sub = team_cfg1 / 'lobby-sub'
        lobby_head.mkdir(mode=0o700)
        lobby_sub.mkdir(mode=0o700)
        os.chmod(lobby_head, 0o700)
        os.chmod(lobby_sub, 0o700)
        (team_cfg1 / 'entities.yaml').write_text(
            f'acme:\n  roots:\n    - {json.dumps(str(base1.resolve()))}\n'
        )
        head_root = write_team(base1, 'acme', 'acme', 'acme', sess_head, 'orchestrator', 'helper', lobby_head)
        sub_root = write_team(base1, 'acme-sub', 'acme', 'acme-sub', sess_sub, 'orchestrator', 'worker', lobby_sub)
        (team_cfg1 / 'teams.yaml').write_text(
            'teams:\n'
            + registry_record(head_root, 'acme', 'acme', sess_head, lobby_head, project_id=None, lifecycle='running')
            + registry_record(sub_root, 'acme', 'acme-sub', sess_sub, lobby_sub, project_id='prj_acme_work', lifecycle='running')
        )
        run_helper(bun_bin, home1, env1, ['setup-local-policy', str(run_root), str(home1), 'acme', 'peer-box=synthetic@peer-box'])

        # Build HOME2 (peer team `acme-peer` + synthetic one-time remote-main allow record).
        base2 = home2 / 'work'
        base2.mkdir()
        lobby_peer = team_cfg2 / 'lobby-peer'
        lobby_peer.mkdir(mode=0o700)
        os.chmod(lobby_peer, 0o700)
        (team_cfg2 / 'entities.yaml').write_text(
            f'acme:\n  roots:\n    - {json.dumps(str(base2.resolve()))}\n'
        )
        peer_root = write_team(base2, 'acme-peer', 'acme', 'acme-peer', sess_peer, 'orchestrator', 'worker', lobby_peer)
        (team_cfg2 / 'teams.yaml').write_text(
            'teams:\n'
            + registry_record(peer_root, 'acme', 'acme-peer', sess_peer, lobby_peer, project_id='prj_acme_peer', lifecycle='defined')
        )
        run_helper(bun_bin, home2, env2, ['setup-peer', str(run_root), str(home2), 'acme', 'orchestrator@acme', 'auto', str(peer_key)])

        results: dict[tuple[str, str, str], tuple[str, str, int | str]] = {}
        daemons: list[ScratchDaemon] = []
        daemon_notes: list[str] = []
        try:
            # 0. Start isolated foreground scratch daemons in HOME1 and HOME2 so seat-cleanup barriers complete.
            d1 = ScratchDaemon('home1', bun_bin, team1, run_root, home1, env1)
            d2 = ScratchDaemon('home2', bun_bin, team2, run_root, home2, env2)
            daemons.extend([d1, d2])
            d1.start()
            d2.start()

            # 1. Start scratch herdr sessions for head (coordinator) and sub (lead).
            s_head = ScratchSession(herdr_bin, sess_head, env1)
            s_sub = ScratchSession(herdr_bin, sess_sub, env1)
            sessions.extend([s_head, s_sub])
            s_head.start()
            s_sub.start()

            coord_pane = s_head.create_placed_caller(head_root, 'orchestrator', home1 / 'ctrl-head')
            lead_pane = s_sub.create_placed_caller(sub_root, 'orchestrator', home1 / 'ctrl-sub')

            # Save pristine sub team.yaml so coordinator local pass starts clean.
            sub_yaml_bytes = (sub_root / '.agents' / 'team.yaml').read_bytes()

            # 2. Lead local (7 verbs) + Lead --machine (7 verbs) from genuinely placed lead pane.
            for verb in VERBS:
                argv = verb_command('lead', verb, 'local', effects, 'acme-peer')
                kind, shown, code = run_in_placed_pane(lead_pane, team1, argv, sub_root)
                if verb == 'pause' and kind == 'admit':
                    r_kind, r_shown, r_code = run_in_placed_pane(lead_pane, team1, ['resume'], sub_root)
                    if r_kind != 'admit':
                        kind, shown, code = 'other', f'resume after pause failed ({r_code}): {r_shown}', r_code
                    else:
                        shown = f'{shown} | resume ok'[:220]
                if effects and kind == 'admit':
                    if verb in ('up', 'swap', 'restart'):
                        wait_seat_idle(herdr_bin, sess_sub, env1, 'worker')
                    elif verb == 'add':
                        wait_seat_idle(herdr_bin, sess_sub, env1, 'extra')
                results[('lead', verb, 'local')] = (kind, shown, code)

            for verb in VERBS:
                argv = verb_command('lead', verb, 'machine', effects, 'acme-peer')
                kind, shown, code = run_in_placed_pane(lead_pane, team1, argv, sub_root)
                results[('lead', verb, 'machine')] = (kind, shown, code)

            # 3. Tear down lead's sub session and reset acme-sub before coordinator local sequence.
            s_sub.stop()
            cleanup_watch_and_bus(sub_root)
            (sub_root / '.agents' / 'team.yaml').write_bytes(sub_yaml_bytes)
            reset_team_state(sub_root, sess_sub)
            if not effects:
                # Dry-run swap/restart/remove need recorded ready state for worker when not launching.
                s_sub_dry = ScratchSession(herdr_bin, sess_sub, env1)
                sessions.append(s_sub_dry)
                s_sub_dry.start()
                state_path = sub_root / '.agents' / 'team.state.json'
                state = json.loads(state_path.read_text())
                state['sessions'][sess_sub]['seats']['worker'] = {'stage': 'ready', 'pane': 'pane-worker-dry'}
                state_path.write_text(json.dumps(state, indent=2) + '\n')

            # 4. Coordinator local (7 verbs) from genuinely placed coordinator pane.
            for verb in VERBS:
                argv = verb_command('coordinator', verb, 'local', effects, 'acme-peer')
                kind, shown, code = run_in_placed_pane(coord_pane, team1, argv, sub_root)
                if verb == 'pause' and kind == 'admit':
                    r_kind, r_shown, r_code = run_in_placed_pane(coord_pane, team1, ['resume'], sub_root)
                    if r_kind != 'admit':
                        kind, shown, code = 'other', f'resume after pause failed ({r_code}): {r_shown}', r_code
                    else:
                        shown = f'{shown} | resume ok'[:220]
                if effects and kind == 'admit':
                    if verb in ('up', 'swap', 'restart'):
                        wait_seat_idle(herdr_bin, sess_sub, env1, 'worker')
                    elif verb == 'add':
                        wait_seat_idle(herdr_bin, sess_sub, env1, 'extra')
                results[('coordinator', verb, 'local')] = (kind, shown, code)

            # 5. Coordinator --machine (7 verbs) against second synthetic HOME with one-time allow record.
            s_peer = ScratchSession(herdr_bin, sess_peer, env2)
            sessions.append(s_peer)
            if not effects:
                # Dry-run swap/restart/remove on peer need worker recorded ready.
                state_path = peer_root / '.agents' / 'team.state.json'
                state = json.loads(state_path.read_text())
                state['sessions'][sess_peer]['seats']['worker'] = {'stage': 'ready', 'pane': 'pane-peer-dry'}
                state_path.write_text(json.dumps(state, indent=2) + '\n')

            for verb in VERBS:
                argv = verb_command('coordinator', verb, 'machine', effects, 'acme-peer')
                kind, shown, code = run_in_placed_pane(coord_pane, team1, argv, head_root)
                if verb == 'pause' and kind == 'admit':
                    r_kind, r_shown, r_code = run_in_placed_pane(
                        coord_pane,
                        team1,
                        ['resume', '--team', 'acme-peer', '--machine', 'peer-box'],
                        head_root,
                    )
                    if r_kind != 'admit':
                        kind, shown, code = 'other', f'remote resume after pause failed ({r_code}): {r_shown}', r_code
                    else:
                        shown = f'{shown} | remote resume ok'[:220]
                if effects and kind == 'admit':
                    if verb in ('up', 'swap', 'restart'):
                        wait_seat_idle(herdr_bin, sess_peer, env2, 'worker')
                    elif verb == 'add':
                        wait_seat_idle(herdr_bin, sess_peer, env2, 'extra')
                results[('coordinator', verb, 'machine')] = (kind, shown, code)
        finally:
            for sess in reversed(sessions):
                sess.stop()
            for daemon in reversed(daemons):
                daemon.stop()
                if daemon.pid is not None:
                    status = 'gone' if daemon.verified_gone else 'STILL-ALIVE'
                    daemon_notes.append(f'{daemon.name}: pid={daemon.pid} ({status}) socket={daemon.socket_path}')
            cleanup_watch_and_bus(home1)
            cleanup_watch_and_bus(home2)

    if any('STILL-ALIVE' in note for note in daemon_notes):
        raise RuntimeError(f'scratch daemon did not exit cleanly: {", ".join(daemon_notes)}')
    return out_rows(results, label), daemon_notes


def out_rows(results: dict[tuple[str, str, str], tuple[str, str, int | str]], label: str):
    out = []
    for cell in cells(label):
        if cell['placement'] == 'ssh':
            kind = OWNER_RULING_SSH
            text = 'bare ssh stays unplaced (owner-ruling (a)); server column is placed run on server + --machine'
            code = ''
            score = score_of(cell['expected'], 'not-run', ruling=cell.get('ruling', ''))
        else:
            key = (cell['caller'], cell['verb'], cell['placement'])
            if key in results:
                kind, text, code = results[key]
            else:
                kind, text, code = 'not-run', 'cell was not executed', ''
            score = score_of(cell['expected'], kind, ruling=cell.get('ruling', ''))
        out.append({
            **cell,
            'result': kind,
            'score': score,
            'exit': code,
            'text': text,
        })
    return out


def parse_args(argv):
    parser = argparse.ArgumentParser(description='Lifecycle acceptance matrix')
    parser.add_argument('--plan', action='store_true', help='print the 42-cell table without invoking team')
    parser.add_argument('--effects', action='store_true', help='run the full real lifecycle sequence on synthetic stub seats')
    parser.add_argument('--live', action='store_true', help='status of live teams only; refuses --effects')
    parser.add_argument('--team', default='', help='team executable; defaults to repo src/cli.ts via bun')
    parser.add_argument('--bun', default='', help='bun executable; defaults to bun.real or bun on PATH')
    parser.add_argument('--machine-label', default='', help='label for the table header (default: <os>:<host>)')
    return parser.parse_args(argv)


def main(argv):
    args = parse_args(argv)
    label = machine_label(args.machine_label)
    if args.live and args.effects:
        print('refusing: --live never combines with --effects')
        return 2
    if args.plan:
        planned = [{**cell, 'result': 'plan', 'score': 'plan', 'exit': '', 'text': ''} for cell in cells(label)]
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

    bun_bin = find_bun(args.bun)
    herdr_bin = find_herdr()
    before = live_body()
    real_before = real_daemon_snapshot()
    rows, daemon_notes = execute_matrix(args.team, bun_bin, herdr_bin, args.effects, label)
    real_after = real_daemon_snapshot()
    print(f'# machine {label}')
    print(f'# team {args.team or f"{bun_bin} run src/cli.ts"}')
    print(f'# effects {1 if args.effects else 0}')
    for note in daemon_notes:
        print(f'# scratch daemon {note}')
    print(format_daemon_snapshot('before', real_before))
    print(format_daemon_snapshot('after', real_after))
    print_tables(rows)

    after = live_body()
    if synthetic_in(after):
        print('FAIL live registry contains this run')
        return 1
    if before != after:
        print('live registry has no synthetic team from this run')
    else:
        print('live registry unchanged')
    if real_before['pid'] != real_after['pid'] or real_before['inode'] != real_after['inode']:
        print(
            f"FAIL real daemon changed: before(pid={real_before['pid']}, inode={real_before['inode']}) "
            f"after(pid={real_after['pid']}, inode={real_after['inode']})"
        )
        return 1
    print('real daemon unchanged')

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
            print(f'OWNER-RESERVED ({ruling}): {n} not-run')
    if fails or unwaived_not_run:
        for item in fails:
            print(f"FAIL {item['machine']} {item['caller']} {item['verb']} {item['placement']}: {item['text']}")
        for item in unwaived_not_run:
            print(f"NOT-RUN {item['machine']} {item['caller']} {item['verb']} {item['placement']}: {item['text']}")
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
