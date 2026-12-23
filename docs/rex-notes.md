# Rex mechanics (Phase 0)

Verified against **Rex 1.0.1** (API revision 31) and **pi 1.11.0** on macOS, in a
scratch session (`rex new rex-phase0-scratch`) that was destroyed afterwards.
Every call below was made with the `rex` CLI. IDs are shortened.

`rex api call -s <SESSION-or-BLOCK-ID> <method> '<json>'` fills in `session_id`.
A full block ID works for `-s`, because it names the session that holds the block.

## Differences from the task prompt

| Prompt said | Installed Rex / pi | What the extension does |
| --- | --- | --- |
| `REX_BLOCK` / `REX_SESSION` | Rex sets `REX_BLOCK`, `REX_SERVER`, `REX_BIN_DIR`. **No `REX_SESSION`.** | Parent is found from `REX_BLOCK` only; its session and window come from `rex block inspect $REX_BLOCK --json` (`.session_id`, `.block.window_id`). |
| `rex send -b <id> --submit` | **`rex send` has no `--submit` flag.** | Steering is `block.event` with `{type:"paste"}` followed by `rex send-key enter`. Verified to arrive as one message (item 7). |
| Launch children with `OSC7577_TOKEN` unset | Rex sets `OSC7577_TOKEN` in **every** new terminal, and `options.env: {OSC7577_TOKEN: null}` does **not** remove it (Rex adds it after applying `env`). | The launch script runs `unset OSC7577_TOKEN` before `exec pi`. Verified: `program_resume_records` stays empty. |
| — | `pi` is installed in `~/.pi/agent/bin` (via `~/.local/bin`), which only `~/.zshrc` adds to PATH. Rex's login-shell environment does **not** include it. | The parent resolves `pi` to an absolute path and writes it, with the parent's `PATH`, into the launch script. |

## 1. `session.new_layer`: floating layer, command, no focus

```json
// request
{"window_id":"window:…c5ba","bounds":[0.1,0.1,0.8,0.7],"focus":false,
 "layout":{"block":{"flavor":"com.superlogical.terminal.shell","label":"p0-a",
   "options":{"command":["/bin/sh","-c","env | sort > /tmp/p0-env-a.txt; …"],"cwd":"/tmp"}}}}
// response
{"layer_id":"layer:…9e3b","block_ids":["block:…6647"],"revision":2}
```

`session.view` afterwards: `focused_block_id` unchanged (the tiled shell), new layer
`{"kind":"floating","bounds":[0.1,0.1,0.8,0.7],"state":null}`. ✅

## 2. `session.new_split` anchored inside the layer, no focus

```json
{"anchor_id":"block:…6647","direction":"horizontal","side":"after","focus":false,
 "layout":{"block":{"flavor":"com.superlogical.terminal.shell","label":"p0-b","options":{"command":[…]}}}}
→ {"anchor_id":"block:…6647","block_ids":["block:…9d5395"],"split_ids":["split:…9afb"],"revision":4}
```

The new block is in the same floating layer and focus is unchanged. ✅

A third column was added by anchoring the layer's **top split** (`anchor_id: "split:…9afb"`), which
puts the new block beside the whole existing group:
`split(… ratio .5, before: split(A,B), after: C)`.

## 3. `session.set_layer_state` minimize/restore

```json
{"layer_id":"layer:…9e3b","state":"minimized"} → {"revision":10}
{"layer_id":"layer:…9e3b","state":"normal"}    → {"revision":11}
```

The view shows `"state":"minimized"` and leaves out `state` when the layer is normal. A
tick loop inside the layer kept counting (36 → 40) while the layer was minimized. Focus
didn't move. ✅ `focus: true` together with `"normal"` restores the layer and focuses it in one call.

## 4. `session.resize_layer` and `session.resize_pane`

```json
{"layer_id":"layer:…9e3b","bounds":[0.02,0.02,0.96,0.96]} → {"revision":9}
```

To even out three columns `split(split(A,B),C)`:

```json
{"direction":"horizontal","before_block_id":"B","after_block_id":"C","ratio":0.6667}
{"direction":"horizontal","before_block_id":"A","after_block_id":"B","ratio":0.5}
```

The resulting rects were 0.267 / 0.267 / 0.267 of the layer. ✅ `resize_pane` picks the innermost split that
has `before` on its left and `after` on its right, so any leaf of each side picks the split at their
lowest common ancestor. The extension uses `ratio = leaves(before) / leaves(split)` at every split.
`resize_pane` always bumps the revision, even with no change.

## 5. Moving blocks between floating and tiled ("dock")

There is no dock method. **`session.move_block` works:**

```json
// dock: floating B → tiled layout beside the tiled shell T
{"block_id":"B","anchor_block_id":"T","direction":"horizontal","side":"after"}
→ {"created_split_id":"split:…","removed_split_id":"split:…","revision":12}
// undock: tiled B → back into the floating layer beside A
{"block_id":"B","anchor_block_id":"A","direction":"horizontal","side":"after"} → {…,"revision":13}
// tiled → its own new floating layer
session.float_block {"block_id":"B","bounds":[0.3,0.3,0.4,0.4]} → {"layer_id":"layer:…","revision":15}
```

When the last block leaves a floating layer, Rex removes the layer by itself. Focus never moved. ✅

## 6. Keep the pane after exit; `rex wait` still returns the code

Block option `"exit":{"on_completion":false}` keeps the pane. With command `sh -c 'sleep 2; exit 3'`:

```
$ rex wait <block> -s <session> --json      # while running
{"exit_code":3,"error":"exit status 3"}      # exit status 3, stderr "Error: exit status 3"
$ rex wait <block> -s <session> --json      # started AFTER the exit
{"exit_code":3,"error":"exit status 3"}      # same, exit status 3
$ rex block call -b <block> process | jq .last_exit
{"exit_code":3,"error":"exit status 3"}
```

A clean exit prints `{"exit_code":0}` and exits 0. ✅

## 7. Multi-line steer into a running pi

```json
block.event {"block_id":"…","event":{"type":"paste","payload":{"text":"Count the lines…\nsecond line\nthird line with \"quotes\" and $HOME\nfourth line"}}}
→ {}
```

then `rex send-key -s <session> -b <block> enter`. pi showed **one** user message with all four lines
(quotes and `$HOME` literal) and answered once. ✅ (pi enables bracketed paste, so newlines
don't submit.)

## 8. Closing a pane by hand

`rex block close <block>` while a `rex wait --json` was running:

```
rex wait stdout: {"block_id":"block:…cdee5d"}     # no exit_code key
rex wait stderr: Error: block …dcee5d closed       # exit status 1
late rex wait:   Error: block or window target "…" not found   # exit status 3
```

`rex events -s <session> --json` showed `session_view_changed` and then
`{"type":"block_closed","payload":{"block_id":"…"}}`, with **no** `child_exited` event.

So: `exit_code` in the JSON means the program exited, and anything else means the pane was
closed. A pane closed in the app with `undoable: true` (see `block.close` docs) leaves the
view immediately, but `block_closed` arrives only after about a minute. The extension therefore also
follows `session_view_changed` and treats a tracked block missing from every window as closed.

## 9. Environment of a command started this way

From `env` inside a new floating block (variable names only):

```
__CF_USER_TEXT_ENCODING _ COLORTERM FPATH HOME HOMEBREW_* INFOPATH LANG LOGNAME
OSC7577_TOKEN OSLogRateLimit PATH PWD REX_BIN_DIR REX_BLOCK REX_SERVER SHELL SHLVL
SSH_AUTH_SOCK TERM_PROGRAM(_VERSION) TERM TMPDIR USER XPC_*
```

- `REX_BLOCK` is the **new** block's ID. There is no `REX_SESSION`.
- `PATH` is the login shell's (`.zprofile`), **without** `~/.local/bin` or `~/.pi/agent/bin`.
- Nothing from the parent pi process is inherited (no `PI_*`).
- `OSC7577_TOKEN` is set, and `env: {OSC7577_TOKEN: null}` does not clear it (see above).

## Program status (OSC 7501) child record

From a block: `ESC]7501;state=blocked:kind=question:id=ask:msg=<base64>ESC\` →

```
rex block call -b <block> program_status
{"id":null,"state":"working","app":"test"}                       # root record untouched
{"id":"ask","state":"blocked","kind":"question","msg":"Which database should I use?"}
```

pi's own root record in a child was `{"state":"done"}` after its turn, which is why a parked
`ask_question` needs its own record.

## Parent lookup

```
rex block inspect "$REX_BLOCK" --json
→ {"session_id":"session:…","block":{"block_id":"…","placement":"placed","window_id":"window:…",…},"api":…}
```

## The question picker (`ask_user_question`), checked against pi 1.11.0

Read from the installed pi (`docs/extensions.md`, `docs/tui.md`, `dist/modes/interactive/interactive-mode.js`,
`pi-agent-core/dist/agent-loop.js`):

- **Inline `ctx.ui.custom()`** pushes the component onto pi's dialog stack in the editor slot. Before showing it,
  pi saves `editor.getExpandedText?.() ?? editor.getText()` and calls `editor.setText(saved)` when `done()` runs.
  The chatbox's `getExpandedText()` returns readable chip labels and its `setText()` turns them back into chips,
  so the draft, chips included, comes back without help. Only the cursor position is reset (to the end).
- **`blocked: { kind: "question", message }`** is reported while the inline component is the visible dialog.
- **`executionMode: "sequential"`** on any tool in a batch makes pi run the whole batch sequentially.
- **`terminate: true`** skips the follow-up LLM call only when *every* finalized result of the batch terminates,
  and steering messages that are already queued still start a turn.
- **`/reload` is refused while the agent is streaming** ("Wait for the current response to finish before
  reloading."), and a tool call keeps it streaming. While the picker is focused, `/reload` can't be typed either.
  So a picker opened by the tool can't be under a `/reload`; what can interrupt it is a tool abort, pi exiting
  (SIGTERM/SIGHUP run a graceful shutdown that emits `session_shutdown`), or a UI reset
  (`resetExtensionUI()` disposes dialogs **without** calling `done()`; the picker reports that from `dispose()`).
  Each of these keeps a record in `artifacts/<sessionId>/ask-pickers.json`, and the question is asked again once,
  when pi is idle, if the sub-agent is still waiting.
- In RPC mode `custom()` resolves `undefined`; the tool checks `ctx.mode === "tui"` first and returns "unavailable".
