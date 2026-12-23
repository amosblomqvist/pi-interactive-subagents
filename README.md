# pi-rex-subagents

Async subagents for [pi](https://pi.dev), running in [Rex](https://www.superlogical.com/rex) panes. Spawn a sub-agent, keep working in the main session, and get the result steered back when it finishes. Fully non-blocking.

This is a Rex-only port of [pi-interactive-subagents](https://github.com/amosblomqvist/pi-interactive-subagents). See [Acknowledgements](#acknowledgements).

## How it works

`subagent()` returns immediately. Each sub-agent runs in its own Rex terminal block. All sub-agents of a pi session share **one floating layer** in that session's window, side by side in equal columns. Your main pi pane is never split or resized, and spawning never moves focus. A live widget above the input tracks every running sub-agent. When one finishes, its result is steered into the main session as a message that starts a new turn.

```
╭─ Subagents ──────────────────────────── 2 running ─╮
│ ⟳ 00:23  scout (scout)        active · bash 7s     │
│ ○ 00:45  scout-2 (scout)      waiting 2m           │
╰────────────────────────────────────────────────────╯
```

- **Layout.** The first spawn creates the floating layer. Later spawns add columns to it, or rows with `layout.direction: "rows"`. Columns are re-evened after every spawn and exit (debounced, best effort, and only for panes this extension created). A sub-agent that spawns its own children puts them in the same layer. If you minimize the layer, new spawns leave it minimized. Anything you move, resize or dock stays where you put it. When the last sub-agent pane closes, the layer goes away.
- **Panes are tracked by full block ID.** Each pane is labelled with the sub-agent's name, but the label is only for display. You can pop a single sub-agent out of the layer and it keeps working.
- **Finishing.** On success the result is collected and the pane closes. On failure (nonzero exit, or a provider error after retries) the failure is reported and the pane stays open so you can read it. The widget marks it failed, and `/subagents-clear` closes failed panes. A failed sub-agent counts as finished and never blocks its parent. Closing a pane by hand reports that sub-agent as **cancelled**.
- **Exit detection** uses `rex wait` on the block. The launch script also writes its exit code to a sidecar file, so the result survives even when nobody was watching.
- **/reload and pi restarts.** The main session persists its running sub-agents (block, layer, session file, start time, activity file) under its session ID. On shutdown it stops watching but leaves them running. On the next `session_start` it reattaches: widget, steering, questions and results all come back. A result that arrived while pi was away is delivered exactly once. After `/reload` it can start a turn; after a restart it is shown without starting one. If a block is gone and no exit was recorded, the sub-agent is reported as **lost** and stays resumable by name. Sub-agents that spawn children still close those children when they exit.

## Commands

| Command | What it does |
| --- | --- |
| `/subagent <agent> [task]` | Spawn a sub-agent directly |
| `/subagents-view minimize` | Minimize the sub-agent layer (programs keep running) |
| `/subagents-view restore` | Bring it back |
| `/subagents-view enlarge` | Toggle between near-full-window and the previous size |
| `/subagents-view dock` | Move all sub-agents into the tiled layout beside the main pane (stacked). Spawns while docked join the docked group |
| `/subagents-view float` | Put them all back into one floating layer |
| `/subagent-focus <name>` | Restore the layer if it is minimized, then focus that sub-agent (autocompletes running names) |
| `/subagent-focus` or `Ctrl+Alt+S` | Move into the Subagents box (see below) |
| `/subagents-clear` | Close the panes of failed sub-agents |

### Selecting in the Subagents box

| Input | What it does |
| --- | --- |
| `Ctrl+Alt+S` | Move keyboard focus into the box, and back out |
| ↑/↓ | Move the selection |
| Enter | Go to the selected sub-agent's pane (restores the layer if it is minimized) |
| Esc | Back to the editor. Any other key also goes back and is typed there |
| Click a row | Go to that sub-agent's pane |
| Click the border | Focus the box; then hover or scroll to move the selection |

The mouse works in pi's fullscreen mode. In regular mode the terminal keeps mouse input, so use the keyboard.

## Tools

| Tool | Description |
| --- | --- |
| `subagent` | Spawn a sub-agent in its own Rex pane (async) |
| `subagent_message` | Message a sub-agent by name. Steers it if it is running, resumes its session if it has finished |
| `subagents_list` | List available agent definitions |
| `ask_user_question` | *(main session only)* Ask the user 1–4 multiple-choice questions in a picker. With `subagent`, the answer goes straight to that sub-agent |
| `ask_question` | *(sub-agent sessions only)* Ask the orchestrator a question, optionally with suggested answers, and wait for the reply |

### Spawning

```typescript
subagent({ agent: "scout", task: "Analyze the auth module" });
subagent({ agent: "worker", name: "dark-mode", task: "Implement the dark mode toggle" });
```

| Parameter | Type | Default | Description |
| --------- | ---- | ------- | ----------- |
| `agent` | string | required | Which agent to spawn (must be known and permitted) |
| `task` | string | required | Task prompt |
| `name` | string | agent name | Display name for the pane and widget. Names are unique, and duplicates get a suffix (`scout`, `scout-2`, …) |
| `model` | string | agent's model | Override the model for this spawn |
| `cwd` | string | agent's `cwd`, else the parent's cwd | Working directory (see [Role folders](#role-folders)) |

### Messaging

`subagent_message` is addressed **by name only**. Names are unique per session and persist after a sub-agent finishes, so the same name works either way:

```typescript
subagent_message({ name: "scout", message: "Also check the auth middleware" });
```

- **Running.** The message is pasted into the live pane as one bracketed paste, newlines included, then submitted. It arrives as a single message, and the eventual completion still comes back as a steer message.
- **Finished.** The session is resumed with the message as the follow-up task, like a fresh spawn: fire-and-forget, always autonomous, with the result steered back later. A failed sub-agent's old pane is replaced.

Every spawn records name → session file in `artifacts/<sessionId>/subagent-registry.json`, so names stay addressable across pi restarts. **Resume replays the original sandbox** from `<session>.loadout.json`: tool allowlist, backing extensions, `childExtensions`, model, thinking level, system prompt, spawn whitelist and cwd.

### ask_question

A sub-agent can ask its orchestrator one question. When the choice is between known alternatives it passes 2–4 suggested answers as `options` (`label`, optional `description`, recommended first); an open question leaves them out. The session **stays open** (parked as `waiting`). Sub-agents always ask the parent, never the user directly.

```typescript
ask_question({
  question: "Where should the session cache live?",
  options: [
    { label: "SQLite file", description: "Survives restarts, no server to run" },
    { label: "In memory", description: "Fastest, lost when the app stops" },
  ],
});
```

The parent gets a `subagent_question` message with the question and the suggestions, then:

1. If the user's instructions, the conversation or the code already settle it, or it's something the parent should handle (a missing tool, say), it answers with `subagent_message({ name, message })` without interrupting you.
2. Otherwise it calls `ask_user_question` with `subagent: "<name>"`, reusing, improving or replacing the suggestions. The picker opens in **your main pane** (never in the sub-agent's), and your answer is steered into the sub-agent word for word by the extension. The parent is told it was already delivered.

While the question is unanswered, the sub-agent reports its own [program status](https://www.superlogical.com/rex/docs/build/program-status) record (`id=pi-subagent.question`, `state=blocked`, `kind=question`, with the question's first line as the message), so Rex shows the pane as needing attention. The record clears as soon as an answer arrives by any route. pi's own working/done/error status (its root record) is untouched. The sub-agent also keeps a `<session>.asking` marker until it is answered; the parent watches it to notice an answer typed in the sub-agent's pane.

### ask_user_question

The orchestrator's way to ask *you* a clarifying question, like Claude Code's `AskUserQuestion`: a picker with 2–4 suggested answers plus **Other**. It is registered only in the main session; sub-agents never get it.

| Parameter | Type | Description |
| --- | --- | --- |
| `questions` | array, 1–4 | Each has `question`, `header` (short label: picker title and tab), `options` (2–4 `{ label, description? }`, recommended first with " (Recommended)"; never "Other") and `multiSelect` (default `false`) |
| `subagent` | string, optional | The sub-agent whose question this passes on. Your answer is delivered to it automatically |

```
╭─ worker asks · Storage ──────────────────────────────────╮
│                                                          │
│  Where should the session cache live?                    │
│                                                          │
│  ❯ ● 1. SQLite file (Recommended)                        │
│         Survives restarts, no server to run              │
│    ○ 2. In memory                                        │
│         Fastest, lost when the app stops                 │
│    ○ 3. Other…                                           │
│         Type your own answer                             │
│                                                          │
│  ↑↓ move · enter choose · 1-3 pick · esc dismiss         │
╰──────────────────────────────────────────────────────────╯
```

It replaces the chatbox until you answer, and Rex shows the main pane as blocked (`kind=question`) meanwhile. Your draft, including chatbox image and paste chips, comes back afterwards.

| Key | In the picker |
| --- | --- |
| ↑/↓ | Move (wraps) |
| Enter | Choose. On **Other**, open a text field. In multi-select, confirm on the **Submit** row |
| 1–N | Pick directly (multi-select: toggle) |
| Space | Multi-select: toggle `[ ]` / `[x]` |
| Tab, Shift+Tab, ←/→ | Several questions: switch tabs, including the final **Submit** tab where you can review and go back |
| Esc | Dismiss. In the Other field: back to the options, keeping what you typed |

In the Other field, Enter submits (an empty answer does nothing) and Shift+Enter adds a line; accents, dead keys, IME and pasted text work. Keys come from your keybindings (`tui.select.*`, `tui.input.*`). **Typing guard:** the picker ignores all input until it has been open 500 ms and you have paused typing for 300 ms, so a picker that pops up while you type can't be answered by accident.

What happens next:

- **Answered** with `subagent`: steered into the sub-agent with the question and a note that you answered. The parent sees your choice and that it was delivered. If delivery fails or the sub-agent has finished, your answer is returned to the parent with the reason, and nothing is resumed automatically.
- **Answered** without `subagent`: your choices go back to the agent.
- **Esc**: not an answer. The agent is told not to guess or ask again, and its turn ends (`terminate: true`, which only takes effect when every tool call in that batch ends the turn). A sub-agent stays parked; answer it in chat or in its pane.
- **Settled elsewhere**: if you answer in the sub-agent's pane, or it exits or its pane closes while the picker is open, the picker closes and the parent is told why.
- **Interrupted** (tool abort, pi restart, UI reset): the picker closes cleanly. If the sub-agent is still waiting, you are asked again once, when pi is idle; the parent gets a note with the outcome but no new turn.
- **No TUI** (`-p`, `--mode json`, `--mode rpc`): an "unavailable" result, immediately.

Several pending questions are shown one after another (`executionMode: "sequential"` plus a queue), never stacked. The transcript shows each answer compactly, e.g. `✓ Storage: SQLite file`. If another extension already registers `ask_user_question`, this one is not registered and pi shows a warning.

## Bundled agents

| Agent | Model | Thinking | Tools | Role |
| ----- | ----- | -------- | ----- | ---- |
| **scout** | `anthropic/claude-haiku-5-5` | low | `read`, `grep`, `find`, `ls` | Fast read-only codebase recon |
| **researcher** | `anthropic/claude-haiku-5-5` | low | `web_search`, `fetch_content`, `safe_bash` | Web research, synthesized into a sourced brief |
| **worker** | `anthropic/claude-sonnet-5-5` | medium | `read`, `write`, `edit`, `bash`, `web_search`, `fetch_content` + spawning | General implementer; may spawn `scout` and `researcher` |

All three are autonomous (`auto-exit: true`) and carry their identity in the system prompt (`system-prompt: append`). The web tools come from [pi-web-access](https://www.npmjs.com/package/pi-web-access) (`pi install npm:pi-web-access`).

## Custom agents

Place a `.md` file in `.pi/agents/` (project) or `~/.pi/agent/agents/` (global). Discovery priority is **project > global > package-bundled**.

```markdown
---
name: my-agent
description: Does something specific
model: anthropic/claude-sonnet-5-5
thinking: medium
tools: read, edit, write, safe_bash, web_search
session-mode: lineage-only
auto-exit: true
---

You are a specialized agent that does X...
```

### Frontmatter reference

| Field | Type | Description |
| ----- | ---- | ----------- |
| `name` | string | Agent name (used in `agent: "my-agent"`) |
| `description` | string | Shown in `subagents_list` |
| `model` | string | Default model |
| `thinking` | string | `minimal`, `low`, `medium`, or `high` |
| `tools` | string | Strict tool allowlist. Built-ins: `read`, `write`, `edit`, `bash`, `grep`, `find`, `ls`. Extension-backed: `web_search`, `fetch_content`, `get_search_content`, `source_check` (pi-web-access), `safe_bash`, legacy `web_fetch`/`video_extract`/`youtube_search`/`google_image_search` (from `~/.pi/agent/extensions/<name>/index.ts`), and anything in `toolExtensions`. A listed tool with no backing extension **fails the spawn** with a clear message instead of starting an agent without it |
| `subagent_agents` | string | Comma-separated agent names this agent may spawn. **This field grants the spawning toolset** and restricts spawn targets to the list |
| `skills` | string | Comma-separated skill names to auto-load |
| `session-mode` | string | `standalone` (default), `lineage-only`, or `fork` |
| `system-prompt` | string | `append` or `replace`: pass the body as `--append-system-prompt` / `--system-prompt`. If omitted, the body is prepended to the task instead |
| `auto-exit` | boolean | Shut down once the agent has finished (see below) |
| `interactive` | boolean | Whether stall/recovery transitions wake the parent |
| `cwd` | string | Default working directory |
| `disable-model-invocation` | boolean | Hide from `subagents_list`; still spawnable by explicit name |
| `cli` | string | `claude` runs the agent via the Claude Code CLI instead of pi |

### auto-exit

With `auto-exit: true`, the session shuts down when pi has **settled** (`agent_settled`, after any retries or compaction), and the last assistant message becomes the summary. An Escape/abort leaves the session open. A run that ends in a provider error is reported to the parent as a failure. The session stays open while an `ask_question` is unanswered or while its own child sub-agents are still running.

## Tool access control

Access is **whitelist-only**. Every restricted sub-agent is launched with `--no-extensions` (no extension discovery, no built-in extensions) and `--tools <allowlist>`. Only the extensions backing the listed tools, plus `childExtensions`, are loaded back in with explicit `-e`. Spawn targets are pinned at every depth through `PI_SUBAGENT_ALLOWED`. Extensions can register more tools for sub-agents at runtime with `registerToolExtension(name, path)` on the `__pi_interactive_subagents` process global.

Children are launched with `OSC7577_TOKEN` **unset**. Rex sets that token in every terminal so programs can register how to resume after a Rex restart. Without it, Rex cannot bring a sub-agent back on its own, outside this extension's control and possibly without its tool restrictions. Resuming goes only through `subagent_message`. No environment variables or secrets go into Rex block options; the sub-agent's env lives in its launch script, under the session's artifacts folder.

## Role folders

`cwd` starts a sub-agent in a directory with its own config, so role-specific setups (AGENTS.md/CLAUDE.md, skills, extensions) apply:

```typescript
subagent({ agent: "worker", cwd: "agents/sre", task: "Review the deployment pipeline" });
```

## Configuration

Copy `config.json.example` to `config.json` in the package root (it is gitignored):

```json
{
  "status": { "enabled": true },
  "layout": {
    "direction": "columns",
    "bounds": [0.04, 0.06, 0.92, 0.82],
    "enlargedBounds": [0.01, 0.01, 0.98, 0.98],
    "startMinimized": false
  },
  "launch": { "interactiveShell": true },
  "childExtensions": [],
  "toolExtensions": {}
}
```

| Key | Meaning |
| --- | --- |
| `status.enabled` | Live status classification in the widget and stall/recovery notices |
| `layout.direction` | `columns` (default) or `rows` inside the floating layer |
| `layout.bounds` | Default position and size of the floating layer, `[x, y, w, h]` as fractions of the window |
| `layout.enlargedBounds` | Rect used by `/subagents-view enlarge` |
| `layout.startMinimized` | Open each new floating layer minimized (default `false`). The widget still shows progress; select a sub-agent in it (`Ctrl+Alt+S` or a click) or run `/subagents-view restore` to see the panes |
| `launch.interactiveShell` | Run the launch script through your shell's interactive config (`~/.zshrc`), like a command you type. The script also carries pi's `PATH` |
| `childExtensions` | Extra extensions (paths or `npm:` sources) loaded into every restricted child, for example a provider-login extension your models depend on. Children start with `--no-extensions`, so without this they can't log in |
| `toolExtensions` | Map extra tool names to the extension that provides them |

## Requirements

- [pi](https://pi.dev) 1.11 or newer
- [Rex](https://www.superlogical.com/rex) 1.0 or newer. pi must run **inside a Rex terminal** (`REX_BLOCK` is set), with the `rex` CLI reachable. Outside Rex the extension still loads, and the tools return setup advice instead.
- Optional: [pi-web-access](https://www.npmjs.com/package/pi-web-access) for the researcher's and worker's web tools.

```bash
pi install ~/pi-rex-subagents     # or: pi -e ~/pi-rex-subagents   to try it once
```

If another package also registers a `subagent` tool (for example `npm:pi-subagents`), they conflict and the first one loaded wins. Check with `pi list`.

## Development

```bash
npm install
npm test                  # unit tests (Rex mocked)
npm run typecheck
npm run test:integration  # real Rex, scratch sessions; the lifecycle tests make cheap LLM calls
```

[docs/rex-notes.md](docs/rex-notes.md) records the Rex API calls this relies on, with request and response shapes.

## Acknowledgements

Forked from [amosblomqvist/pi-interactive-subagents](https://github.com/amosblomqvist/pi-interactive-subagents) by Amos Blomqvist, a tmux-only fork of [HazAT/pi-interactive-subagents](https://github.com/HazAT/pi-interactive-subagents). HazAT's project originated the subagent architecture, the multiplexer surface layer, and the status widget; its supervision features were inspired by [RepoPrompt](https://repoprompt.com/). This port keeps that work and replaces the tmux surface layer with Rex.

## License

MIT. See [LICENSE](LICENSE).
