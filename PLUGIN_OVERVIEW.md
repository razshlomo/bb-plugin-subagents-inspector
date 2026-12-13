See every subagent and workflow worker an agent spawns without digging through collapsed transcript logs. Both surfaces stay completely hidden on threads with zero subagents and follow your active BB theme automatically.

## What you get

- **Info tab section:** A compact **Subagents** list directly under thread details showing status, step and worker counts, token totals, and elapsed duration. Click any entry to jump straight into its detail view.
- **Dedicated Subagents panel tab:** Switch between active and completed subagents, expand collapsible **Thinking** blocks, inspect monospace **Tool calls** with output previews, read **Task prompt** as rendered Markdown (inline or in a dedicated closable `.md` panel tab with Preview/Raw toggle, Copy, and Download), and copy the Markdown-rendered **Final output**.
- **Workflow worker & nested drill-down:** Large parallel workflows stay a single entry in the top-level list while letting you filter and drill into individual worker agents and nested subagents (up to depth 3) with a `Back` breadcrumb.
- **Thread Context Card support:** Optionally mirrors active and recent subagents in BB's Thread Context Card when enabled.

## Supported providers

- **Claude Code, Codex, Cursor, Grok, Pi, and future native providers:** Reads BB's native `delegation`, `parentToolCallId`, and agent/workflow `backgroundTask` events. Excludes background shell commands (`local_bash`) and groups multi-turn resumed subagents into a single card with turn dividers.
- **Antigravity (`acp-antigravity` & `agy`):** Uses a lightweight host worker on the thread's machine to watch local `transcript.jsonl`, completion messages, and `run_workflow` task logs with full worker drill-down.
- **OpenCode (`acp-opencode`):** Reads `~/.local/share/opencode/opencode.db` read-only via Node's built-in `node:sqlite` (no native binary build required) for child session trees, reasoning traces, and tool calls.
- **Kimi Code (`acp-kimi-code`):** Probes local Kimi session subagent logs on the thread's host.
- **omp (`acp-omp`):** Reads omp's `task` subagent transcripts (nested up to depth 3) from `~/.omp/agent/sessions` on the thread's host, with live status, aborts, thinking, tool calls, and final outputs.

## Settings & notes

Configure via **Settings -> Installed plugins -> Subagents Inspector** or `bb plugin config subagents-inspector`: `showInThreadContextCard` (default `true`) and `autoExpandThinking` (`none` by default, `latest`, or `all`). Read-only inspection only; does not stop or message subagents, and works across both the primary server and enrolled remote hosts.
