# Linux containment pilot

## Host boundary and broker handoff

The scratch launcher accepts prepared, detached source trees and an argument vector. The preview
checks that the write list stays within the read list and that the start directory is readable.
It refuses links, hard links, special files, and checkout controls in a prepared tree. The check
command reports an unverified host wall separately from the program's permissions. It never refuses
a seat on that basis.

One outer bubblewrap instance starts a private PID and mount namespace, a private home and temporary
directories, and a scrubbed environment. The first milestone contains files. Seats share the host
network for this milestone. The resolver configuration and CA certificates are read-only, and
`team check` reports `network: host, not contained`. Network allowlisting is a later milestone.
The host checks the private launcher pipe against procfs, then releases the program through a
host-owned marker.
Closing a pipe by itself would release bubblewrap's `--block-fd`. The child checks the marker so
withdrawal and pipe failure cannot turn into permission to start.

The supervisor reserves a stable team and seat key with a fresh generation before spawning.
`holdsWalledReservation` is suitable for staging a disabled route. `onReserved` supplies a
host-only staging directory for approved config files, the Linear socket and the seat mail
socket. Only the exact files and sockets are mounted. `onVerified` runs before release.
`onRetired` drops the route, and a peer must still match the generation, both namespaces, and the live wall's ancestry.

The broker reads `linearFleet()`. A complete census and authority over all admission are required
before the owner can switch on `requireWalls()`. That transition refuses every unwalled reservation
in this supervisor for its remaining lifetime. Losing the census closes broker access and does
not reopen unwalled admission. A scratch supervisor has no machine authority and cannot close the
fleet gate.

## Hetzner scratch evidence

Bubblewrap 0.9.0. All file and socket plants were synthetic. Detached runtime copies were staged
without credential files, sign-ins, or browser profiles.

| Probe | Result |
| --- | --- |
| Shell, child, and mount visibility | Declared reads and writes worked. A read-only root stayed read-only. The planted file, its Unix socket, an escaping symlink and the host process entry stayed outside. The supplied agent and session bus variables were absent. The host Git helper and `gh` were masked. A planted checkout control refused the scratch plan. |
| CLI executable start | Claude Code 2.1.333, Codex 0.167.0, Grok 1.0.92, Cursor 2026.11.22-e9042b2 and Antigravity 1.5.22 printed their versions inside a verified wall. Vibe and Muse were not on the server service path. All five binaries wrote to a scratch PTY. Antigravity showed a sign-in prompt. Gemini CLI and vendor resume were unmeasured. |
| Model turn | Claude Code 2.1.333 on `deepseek-flash` returned `CONTAINMENT PASSED 7597` after wall verification in both print mode and a scratch terminal session. The terminal run was verified from the assistant entry in its private scratch transcript. DNS worked with the host network, and host procfs, the credential store and other inherited credentials stayed outside. |
| Git, Bun and locks | Git created a private branch and linked worktree without host hooks. Bun 1.4.4 executed code. The hold script acquired and released locks under the private home. The host scheduler's lock crossing and shared Git handover are pending. |
| Playwright | Chromium and Firefox rendered a local page. WebKit 26.6 rendered a local page with the Mesa EGL vendor manifest staged read-only. The GPU device stayed outside the wall. |
| TeamCLI and overlays | Ordinary inbox and send refused the fresh scratch caller. With the seat mail socket, `team drops --read` and `team send <seat> <text>` exchanged signed scratch mail through the ordinary send and drop handlers using a host-selected fixture placement. The unwalled process of the same UID was refused before and after wall publication. The listener was gone at retirement. |
| Admission withdrawal | Withdrawing the reservation before release left the command's marker absent. |

The initial runtime bundle was rejected because it contained WebKit symlinks. The smaller
runtime mounts passed after copying checked dependency targets. Cursor originally warned that
system CA certificates were unavailable. It passed without that warning after adding the
read-only system certificate directory. Firefox initially lacked GTK and reported its attempted
nested user namespace was unavailable. WebKit initially lacked four loader libraries. After those were staged, the process reached EGL
initialization. A system-call trace showed both default EGL vendor directories absent. Supplying
only the managed Mesa JSON manifest via `__EGL_VENDOR_LIBRARY_FILENAMES` let the browser load
its bundled `libEGL_mesa.so.0` and render with `EGL_PLATFORM=surfaceless` and
`LIBGL_ALWAYS_SOFTWARE=1`. The trace still showed `/dev/dri` absent. An initial direct TeamCLI send was missing the packaged relay module. After staging it, the ordinary send reached its caller gate and refused. The short smoke commands took 2–9 ms to finish preflight and release the verified wall. Interactive startup and memory costs remain unmeasured.

The model turn used the installed shipped Claude Code launcher and the entity's normal account
wrapper. Hetzner had no local provider declaration, so the scratch planner used the existing
entity declaration's routing metadata. The host launcher resolved the provider authentication
through its usual route, and the scratch adapter restricted inherited environment names to that
provider launch. The scratch launch kept model tools disabled.

## Before live rollout

- The scratch launcher is separate from the live start and restore paths. Production needs
  owner-signed effective folder and mode records, service-owned prepared copies, and a host
  census paired with admission that survives daemon restart. A directory walk and same-UID
  file permissions do not seal a live tree against a concurrent writer.
- The scratch mail callback used a fixture placement. The production callback still needs to
  derive placement from the live launch binding and preserve durable inbox handover if the
  socket disconnects. Host terminal sockets and ancestry stay outside. The Git result above
  covers a detached local worktree. Promotion and the shared store need separate measurements.
- Measure the production hold lock and live broker admission before moving a live seat. The
  rollout remains report-only.
