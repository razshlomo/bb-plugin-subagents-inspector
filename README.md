# Subagents Inspector (`bb-plugin-subagents-inspector`)

A BB plugin that surfaces live subagents, workflow runs, reasoning traces (`Thinking`), tool calls, token metrics, and final outputs inside BB's thread side panel — matching BB's native look, theme, and multi-host architecture.

## What You Get

- **Thread Info Section (`Subagents`):** Appears automatically under the thread details block whenever a thread spawns at least one subagent or workflow. Click any item to open it directly in the Subagents tab. Completely hidden on threads with zero subagents.
- **Dedicated Right-Panel Tab (`Subagents`):** Claude Desktop-style inspector with:
  - Top switcher pills (running subagents first, with live pulse dot, worker count badge, and elapsed duration)
  - Drill-down navigation into **workflow workers** (e.g. parallel batch agents) and **nested subagents** (depth 2–3) with a `Back` breadcrumb and instant search filter
  - Collapsible **Task prompt** rendered as Markdown (with inline `Raw / MD` toggle, one-click copy, and an **`.md ↗`** button to open the prompt in a dedicated closable side-panel tab with Preview/Raw switch and `.md` download), **Thinking / Reasoning** blocks (with per-step toggles and an `Expand / Collapse thoughts` button), expandable **Tool calls** with monospace output previews, and Markdown-rendered **Final output** with one-click copy
  - Automatic pause of host file watchers when the tab is hidden
- **Thread Context Card support:** Optionally mirrors active and recent subagents into BB's Thread Context Card (configurable in plugin settings).

## Supported Providers

| Provider | How subagents are discovered |
| --- | --- |
| **Claude Code** | Native BB `delegation` + `parentToolCallId` events (child `backgroundTask` usage/summary merged automatically; `local_bash` excluded) |
| **Codex** | Native BB `delegation` + `parentToolCallId` events (resumed multi-turn `childRef`s grouped into one card with `Turn N` dividers) |
| **Cursor / Grok / Pi / future providers** | Universal BB events adapter (`delegation` / `parentToolCallId` / agent `backgroundTask`) |
| **Antigravity (`acp-antigravity`, `agy`)** | Host worker watches `~/.gemini/antigravity-cli/brain/<id>/.system_generated/logs/transcript.jsonl`, `messages/*.json`, and `run_workflow` task logs (with drill-down into workflow workers; async `run_command` excluded) |
| **OpenCode (`acp-opencode`)** | Host worker reads `~/.local/share/opencode/opencode.db` read-only via Node's built-in `node:sqlite` (zero native C++ dependencies) for `session_v2`/`session` child trees and `session_part` reasoning/tools/text |
| **Kimi Code (`acp-kimi-code`)** | Extensible host adapter probing `KIMI_CODE_HOME`, `~/.kimi-code`, and `~/.kimi` session subagent logs |
| **omp / oh-my-pi (`acp-omp`)** | Host worker reads `task`-tool subagent transcripts under `~/.omp/agent/sessions` (or `PI_CODING_AGENT_SESSION_DIR` / `PI_CODING_AGENT_DIR`), including nested subagents, live progress, aborts, prompts, thinking, tool calls and `.md` final outputs |

Works across both the primary BB server and enrolled remote hosts via BB's `bb.host` daemon worker.

## Settings

Configure in **Settings -> Installed plugins -> Subagents Inspector** or via CLI (`bb plugin config subagents-inspector`):

| Setting | Type | Default | Description |
| --- | --- | --- | --- |
| `showInThreadContextCard` | `boolean` | `true` | Also show subagents in BB's Thread Context Card when enabled |
| `autoExpandThinking` | `select` | `"none"` | Default state of Thinking blocks: `"none"` (collapsed), `"latest"`, or `"all"` |

## Development

```sh
npm install
npm run typecheck
npm test
bb plugin build
bb plugin install .
```
