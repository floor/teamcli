# Codex 0.177.3 queued-input captures

Captured on 2026-12-13 in an own scratch terminal-host session, 119 columns, using
`pane read --source visible --format ansi --lines 80`. Scratch home and workspace paths are
replaced with padded `<scratch>` and `<workspace>` placeholders; rows and column
positions are preserved.

The CLI ran under `env -i` with new synthetic HOME and CODEX_HOME directories,
`--no-alt-screen -a never -s read-only -m gpt-6.1-sol`, and a local HTTP Responses
fixture provider with `requires_openai_auth=false`. No credentials or real provider
were used. The fixture held a response stream open, keeping a real turn working.
The prompt was `Wait for the local fixture response.`

- `working-empty.txt`: the running turn and empty composer.
- `working-queued.txt`: a pointer left in the composer after Enter during the turn;
  the footer says `tab to queue message`.
- `working-eight-queued.txt`: eight pointers queued with Tab, with waits between
  inputs so each one was consumed separately. The spinner stands above that list.
- `working-many-queued.txt`: twelve queued pointers. The spinner falls outside the
  shared last-twenty-row window, but `edit last queued message` remains beside the box.

The scratch session and local provider were stopped after capture. These are
captures of the vendor UI, not screenshots of another seat. This build also draws
composer separator bars that the older profile does not recognise as an idle box;
these captures do not by themselves prove an idle misclassification. The regression
in the wake's eight-row working rule is separately exercised by composing the real
queued block with the already-supported 0.157.0 composer.
