---
name: subagents-inspector
description: Explain, configure, or inspect the Subagents Inspector BB plugin, which shows spawned subagents, workflow workers, reasoning traces, and tool calls in BB's thread side panel.
---

# Subagents Inspector Plugin

The `subagents-inspector` plugin (`bb-plugin-subagents-inspector`) displays subagents and workflow runs spawned inside a BB thread in two native surfaces:

1. **Thread Info tab -> Subagents section:** Compact list of top-level subagents and workflows with status, step/worker counts, and duration. Hidden when the thread has 0 subagents.
2. **Right side panel -> Subagents tab:** Full inspector showing subagent switcher pills, drill-down into workflow workers and depth 2-3 nested subagents, collapsible `Task prompt`, `Thinking` blocks, expandable `Tool calls`, and Markdown `Final output`.

## Settings

```sh
bb plugin config subagents-inspector
bb plugin config subagents-inspector set showInThreadContextCard true
bb plugin config subagents-inspector set autoExpandThinking none # none | latest | all
```

## RPC Inspection (CLI)

```sh
bb plugin rpc call subagents-inspector listSubagents --input-file <(printf '{"threadId":"thr_..."}') --json
bb plugin rpc call subagents-inspector getSubagentDetail --input-file <(printf '{"threadId":"thr_...","subagentId":"..."}') --json
```

## Supported Providers & Boundaries

- **Native BB events (`claude-code`, `codex`, `cursor`, `grok`, `pi`, future providers):** Reads `delegation`, agent/workflow `backgroundTask`, and `parentToolCallId` events through `bb.sdk.threads.events.list`. Excludes `local_bash` shell commands and groups multi-turn persistent `childRef` delegations into one logical card.
- **Antigravity (`acp-antigravity` & `agy`):** Reads `~/.gemini/antigravity-cli/brain/<providerThreadId>/.system_generated/` on the thread's host (`invoke_subagent` transcripts + `run_workflow` task logs and worker transcripts). Ignores async `run_command` logs.
- **OpenCode (`acp-opencode`):** Reads `~/.local/share/opencode/opencode.db` read-only via Node's built-in `node:sqlite`.
- **Kimi Code (`acp-kimi-code`):** Probes `KIMI_CODE_HOME`, `~/.kimi-code`, and `~/.kimi` session subagent logs.
- **omp (`acp-omp`):** Reads `<sessions>/<cwd>/<iso>_<session-uuid>/<Name>.jsonl` (nested: `<Name>/<Name>.<Child>.jsonl`) and `<Name>.md` under `PI_CODING_AGENT_SESSION_DIR`, `$PI_CODING_AGENT_DIR/sessions`, or `~/.omp/agent/sessions`. Status comes from the parent's `task` progress (`completed`, `aborted`, …), falling back to the child's `session_exit`.
- Read-only inspection only; does not kill or message subagents, and does not duplicate BB's native `Child threads` (`bb thread spawn`).
