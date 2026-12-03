# Linux containment pilot

## Host boundary and broker handoff

The scratch launcher accepts prepared, detached source trees and an argument vector. The preview
checks that the write list stays within the read list and that the start directory is readable.
It refuses links, hard links, special files, and checkout controls in a prepared tree. The check
command reports an unverified host wall separately from the program's permissions. It never refuses
a seat on that basis.

One outer bubblewrap instance starts a private PID and mount namespace, a private home and temporary
directories, and a scrubbed environment. Network access is disabled in this probe. The host checks
the private launcher pipe against procfs, then releases the program through a host-owned marker.
Closing a pipe by itself would release bubblewrap's `--block-fd`. The child checks the marker so
withdrawal and pipe failure cannot turn into permission to start.

The supervisor reserves a stable team and seat key with a fresh generation before spawning.
`holdsWalledReservation` is suitable for staging a disabled route. `onReserved` supplies a
host-only staging directory for approved config files and one Linear socket. Only the exact files
and socket are mounted. `onVerified` runs before release. `onRetired` drops the route, and a peer
must still match the generation, both namespaces, and the live wall's ancestry.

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
| CLI executable start | Claude Code 2.1.333, Codex 0.167.0, Grok 1.0.92, Cursor 2026.11.22-e9042b2 and Antigravity 1.5.22 printed their versions inside a verified wall. Vibe and Muse were not on the server service path. Interactive start, sign-in, model turns and resume remain unmeasured. |
| Git, Bun and locks | Git created a private branch and linked worktree without host hooks. Bun 1.4.4 executed code. The hold script acquired and released locks under the private home. The host scheduler's lock crossing and shared Git handover are pending. |
| Playwright | Chromium and Firefox rendered a local page. WebKit began launching after its libraries were staged, then closed before creating a page because its EGL backend could not create a display. Forcing surfaceless software EGL gave the same result. |
| TeamCLI and overlays | The ordinary inbox and send both refused the fresh scratch caller. The separate host-staged read-only config and one bound Unix socket worked. The socket carried only a synthetic echo in this probe. |
| Admission withdrawal | Withdrawing the reservation before release left the command's marker absent. |

The initial runtime bundle was rejected because it contained WebKit symlinks. The smaller
runtime mounts passed after copying checked dependency targets. Cursor originally warned that
system CA certificates were unavailable. It passed without that warning after adding the
read-only system certificate directory. Firefox initially lacked GTK and reported its attempted
nested user namespace was unavailable. WebKit initially lacked four loader libraries. Staging
those libraries let Firefox render and moved WebKit to the page-creation failure above. An initial direct TeamCLI send was missing the packaged relay module. After staging it, the ordinary send reached its caller gate and refused. The short smoke commands took 2–9 ms to finish preflight and release the verified wall. Interactive startup and memory costs remain unmeasured.

## Before live rollout

- The scratch launcher is separate from the live start and restore paths. Production needs
  owner-signed effective folder and mode records, service-owned prepared copies, and a host
  census paired with admission that survives daemon restart. A directory walk and same-UID
  file permissions do not seal a live tree against a concurrent writer.
- The ordinary inbox, send, reply and receipt routes still need a generation-bound crossing.
  The host terminal sockets and process ancestry the existing commands use remain outside.
  The Git result above is a detached local worktree, without promotion or a shared store.
- Finish the WebKit check, interactive launch and resume for every CLI, and production lock
  and broker measurements before moving a live seat. The first rollout remains report-only.
