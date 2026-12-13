import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  getOmpSubagentDetail,
  isOmpSessionChange,
  listOmpSubagents,
} from "../src/adapters/host-omp.js";

// UUIDv7 whose timestamp prefix decodes to 2026-12-13T15:51:33.636Z.
const UUID = "01a2701a-2e04-77f2-a367-b3a9e61531f4";
const BASE = `2026-12-13T15-51-33-636Z_${UUID}`;
const T0 = Date.parse("2026-12-13T15:58:37.142Z");

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function jsonl(entries: unknown[]): string {
  return entries.map((e) => JSON.stringify(e)).join("\n") + "\n";
}

function progressResult(statuses: Record<string, string>, extra: Record<string, unknown> = {}) {
  return {
    type: "custom",
    customType: "job_result",
    data: {
      toolName: "task",
      result: {
        details: {
          progress: Object.entries(statuses).map(([id, status], index) => ({
            index,
            id,
            agent: "task",
            status,
            assignment: `do ${id}`,
            tokens: 1234,
            durationMs: 5000,
            toolCount: 1,
            requests: 2,
            ...extra,
          })),
        },
      },
    },
  };
}

function subagentTranscript(opts: { exit?: boolean; stopReason?: string } = {}): unknown[] {
  const entries: unknown[] = [
    { type: "title", v: 1, title: "", updatedAt: new Date(T0).toISOString(), pad: "   " },
    {
      type: "session",
      version: 3,
      id: "s1",
      timestamp: new Date(T0).toISOString(),
      parentSession: "/x/parent.jsonl",
      forkTrigger: "task",
    },
    {
      type: "session_init",
      agent: "scout",
      resolvedModel: "anthropic/claude-sonnet-5-5:high",
      task: "Find the bug",
      context: "# Goal\nShip it",
      timestamp: new Date(T0).toISOString(),
    },
    { type: "message", timestamp: new Date(T0 + 1).toISOString(), message: { role: "user", content: [{ type: "text", text: "Find the bug" }], timestamp: T0 + 1 } },
    {
      type: "message",
      timestamp: new Date(T0 + 2000).toISOString(),
      message: {
        role: "assistant",
        provider: "anthropic",
        model: "claude-sonnet-5-5",
        stopReason: "toolUse",
        timestamp: T0 + 2000,
        usage: { input: 10, output: 100, cacheRead: 50, cacheWrite: 5 },
        content: [
          { type: "thinking", thinking: "Look at the parser first." },
          { type: "toolCall", id: "tc1", name: "bash", arguments: { command: "rg -n parse src\nsecond line" } },
          { type: "toolCall", id: "tc2", name: "read", arguments: { path: "src/a.ts" } },
        ],
      },
    },
    {
      type: "custom",
      customType: "tool_execution_start",
      timestamp: new Date(T0 + 2100).toISOString(),
      data: { toolCallId: "tc2", toolName: "read", startedAt: new Date(T0 + 2100).toISOString() },
    },
    {
      type: "message",
      timestamp: new Date(T0 + 3000).toISOString(),
      message: { role: "toolResult", toolCallId: "tc1", toolName: "bash", isError: false, timestamp: T0 + 3000, details: { wallTimeMs: 812.4 }, content: [{ type: "text", text: "src/p.ts:1:parse" }] },
    },
    {
      type: "message",
      timestamp: new Date(T0 + 3500).toISOString(),
      message: { role: "toolResult", toolCallId: "tc2", toolName: "read", isError: true, timestamp: T0 + 3500, content: [{ type: "text", text: "ENOENT" }] },
    },
    {
      type: "message",
      timestamp: new Date(T0 + 5000).toISOString(),
      message: {
        role: "assistant",
        provider: "anthropic",
        model: "claude-sonnet-5-5",
        stopReason: opts.stopReason ?? "stop",
        timestamp: T0 + 5000,
        usage: { input: 1, output: 20, cacheRead: 60, cacheWrite: 0 },
        content: [{ type: "text", text: "Found it in p.ts." }],
      },
    },
  ];
  if (opts.exit !== false) {
    entries.push({ type: "custom", customType: "session_exit", timestamp: new Date(T0 + 5100).toISOString(), data: { reason: "dispose", kind: "normal" } });
  }
  return entries;
}

interface Fixture {
  root: string;
  sessionFile: string;
  sessionDir: string;
}

function makeFixture(parentEntries: unknown[]): Fixture {
  const root = mkdtempSync(join(tmpdir(), "bb-subagents-omp-"));
  tempDirs.push(root);
  const projectDir = join(root, "-repo");
  mkdirSync(projectDir, { recursive: true });
  // Another session of the same project must be ignored.
  writeFileSync(join(projectDir, "2026-12-13T10-00-00-000Z_01a26000-0000-7000-8000-000000000000.jsonl"), "{}\n");
  const sessionFile = join(projectDir, `${BASE}.jsonl`);
  writeFileSync(sessionFile, jsonl(parentEntries));
  const sessionDir = join(projectDir, BASE);
  mkdirSync(sessionDir, { recursive: true });
  // omp's file-change log lives beside subagent transcripts and is not one.
  writeFileSync(join(sessionDir, "changes.jsonl"), jsonl([{ type: "change" }]));
  return { root, sessionFile, sessionDir };
}

function markStale(file: string): void {
  const old = new Date(Date.now() - 60 * 60_000);
  utimesSync(file, old, old);
}

describe("host-omp adapter", () => {
  it("returns nothing for unknown or malformed session ids", async () => {
    const fx = makeFixture([]);
    expect((await listOmpSubagents("not-a-uuid", { sessionsRoot: fx.root })).summaries).toEqual([]);
    expect((await listOmpSubagents("01a2701a-2e04-77f2-a367-000000000000", { sessionsRoot: fx.root })).summaries).toEqual([]);
  });

  it("lists completed subagents with status from parent progress, model, tokens and counts", async () => {
    const fx = makeFixture([progressResult({ Finder: "completed" })]);
    writeFileSync(join(fx.sessionDir, "Finder.jsonl"), jsonl(subagentTranscript()));

    const list = await listOmpSubagents(UUID, { sessionsRoot: fx.root });
    expect(list.summaries).toHaveLength(1);
    const s = list.summaries[0]!;
    expect(s).toMatchObject({
      id: "Finder",
      parentId: null,
      source: "omp",
      title: "Finder",
      subagentType: "scout",
      model: "anthropic/claude-sonnet-5-5:high",
      status: "completed",
      stepCount: 2,
      toolCallCount: 2,
      durationMs: 5000,
      latestActivity: "Completed",
      tokens: { input: 16, output: 120, cacheRead: 110 },
    });
    expect(s.startedAt).toBe(new Date(T0).toISOString());
    expect(list.watchPaths).toEqual([join(fx.root, "-repo"), fx.sessionDir]);
  });

  it("builds detail with prompt, thinking, tool calls, durations, errors and the .md final output", async () => {
    const fx = makeFixture([progressResult({ Finder: "completed" })]);
    writeFileSync(join(fx.sessionDir, "Finder.jsonl"), jsonl(subagentTranscript()));
    writeFileSync(join(fx.sessionDir, "Finder.md"), "## Result\nThe bug is in p.ts\n");

    const { detail, warning } = await getOmpSubagentDetail(UUID, "Finder", { sessionsRoot: fx.root });
    expect(warning).toBeNull();
    expect(detail!.prompt).toBe("Find the bug\n\n---\n\n## Shared context\n\n# Goal\nShip it");
    expect(detail!.finalOutput).toBe("## Result\nThe bug is in p.ts");
    const [first, second] = detail!.steps;
    expect(first!.thinking).toBe("Look at the parser first.");
    expect(first!.model).toBe("anthropic/claude-sonnet-5-5");
    expect(first!.turnIndex).toBe(1);
    expect(first!.status).toBe("failed");
    expect(first!.toolCalls).toEqual([
      { id: "tc1", name: "bash", summary: "rg -n parse src", status: "completed", durationMs: 812, outputPreview: "src/p.ts:1:parse" },
      { id: "tc2", name: "read", summary: "src/a.ts", status: "failed", durationMs: 1400, outputPreview: "ENOENT" },
    ]);
    expect(second!.text).toBe("Found it in p.ts.");
  });

  it("falls back to the last assistant text when no .md exists", async () => {
    const fx = makeFixture([progressResult({ Finder: "completed" })]);
    writeFileSync(join(fx.sessionDir, "Finder.jsonl"), jsonl(subagentTranscript()));
    const { detail } = await getOmpSubagentDetail(UUID, "Finder", { sessionsRoot: fx.root });
    expect(detail!.finalOutput).toBe("Found it in p.ts.");
  });

  it("marks aborted subagents failed even though their own transcript exited normally", async () => {
    const fx = makeFixture([progressResult({ Runtime: "running" }), progressResult({ Runtime: "aborted" })]);
    writeFileSync(join(fx.sessionDir, "Runtime.jsonl"), jsonl(subagentTranscript()));
    const s = (await listOmpSubagents(UUID, { sessionsRoot: fx.root })).summaries[0]!;
    expect(s.status).toBe("failed");
    expect(s.latestActivity).toBe("Aborted");
  });

  it("shows live progress, then picks up the appended job_result without re-reading stale state", async () => {
    const fx = makeFixture([progressResult({ Live: "running" })]);
    const file = join(fx.sessionDir, "Live.jsonl");
    writeFileSync(file, jsonl(subagentTranscript({ exit: false }).slice(0, 5)));

    let s = (await listOmpSubagents(UUID, { sessionsRoot: fx.root })).summaries[0]!;
    expect(s.status).toBe("running");
    expect(s.latestActivity).toBe("read src/a.ts");
    expect(s.finishedAt).toBeNull();

    appendFileSync(fx.sessionFile, jsonl([progressResult({ Live: "completed" })]));
    s = (await listOmpSubagents(UUID, { sessionsRoot: fx.root })).summaries[0]!;
    expect(s.status).toBe("completed");
  });

  it("lists queued subagents that have no transcript yet", async () => {
    const fx = makeFixture([progressResult({ Queued: "pending" })]);
    const list = await listOmpSubagents(UUID, { sessionsRoot: fx.root, parentThreadActive: true });
    expect(list.summaries.map((s) => [s.id, s.status, s.latestActivity])).toEqual([["Queued", "running", "Queued…"]]);
    const { detail } = await getOmpSubagentDetail(UUID, "Queued", { sessionsRoot: fx.root, parentThreadActive: true });
    expect(detail!.prompt).toBe("do Queued");
    expect(detail!.steps).toEqual([]);
  });

  it("uses session_exit and stop reasons when the parent has no progress record", async () => {
    const fx = makeFixture([]);
    writeFileSync(join(fx.sessionDir, "Done.jsonl"), jsonl(subagentTranscript()));
    writeFileSync(join(fx.sessionDir, "Errored.jsonl"), jsonl(subagentTranscript({ stopReason: "error" })));
    const stale = join(fx.sessionDir, "Crashed.jsonl");
    writeFileSync(stale, jsonl(subagentTranscript({ exit: false })));
    markStale(stale);

    const byId = Object.fromEntries(
      (await listOmpSubagents(UUID, { sessionsRoot: fx.root })).summaries.map((s) => [s.id, s.status]),
    );
    expect(byId).toEqual({ Done: "completed", Errored: "failed", Crashed: "unknown" });
  });

  it("resolves nested subagents through the dotted directory layout", async () => {
    const fx = makeFixture([progressResult({ Coder: "completed" })]);
    // Older omp builds leave finished children at `pending`; the exited transcript wins.
    writeFileSync(join(fx.sessionDir, "Coder.jsonl"), jsonl([...subagentTranscript(), progressResult({ "Coder.Tests": "pending", "Coder.Docs": "running" })]));
    mkdirSync(join(fx.sessionDir, "Coder"));
    writeFileSync(join(fx.sessionDir, "Coder", "Coder.Tests.jsonl"), jsonl(subagentTranscript()));

    const listed = await listOmpSubagents(UUID, { sessionsRoot: fx.root, parentThreadActive: true });
    expect(listed.watchPaths).toEqual([join(fx.root, "-repo"), fx.sessionDir, join(fx.sessionDir, "Coder")]);
    const top = listed.summaries;
    expect(top.map((s) => s.id)).toEqual(["Coder"]);
    expect(top[0]).toMatchObject({ childCount: 2, runningChildCount: 1 });

    const { detail } = await getOmpSubagentDetail(UUID, "Coder", { sessionsRoot: fx.root, parentThreadActive: true });
    expect(detail!.children.map((c) => [c.id, c.parentId, c.title, c.status])).toEqual([
      ["Coder.Docs", "Coder", "Docs", "running"],
      ["Coder.Tests", "Coder", "Tests", "completed"],
    ]);

    const nested = await getOmpSubagentDetail(UUID, "Coder.Tests", { sessionsRoot: fx.root });
    expect(nested.detail!.summary).toMatchObject({ id: "Coder.Tests", parentId: "Coder", status: "completed" });
  });

  it("derives duration from the transcript when progress reports 0", async () => {
    const fx = makeFixture([progressResult({ Old: "completed" }, { durationMs: 0 })]);
    writeFileSync(join(fx.sessionDir, "Old.jsonl"), jsonl(subagentTranscript()));
    const s = (await listOmpSubagents(UUID, { sessionsRoot: fx.root })).summaries[0]!;
    expect(s.durationMs).toBe(5100);
    expect(s.finishedAt).toBe(new Date(T0 + 5100).toISOString());
  });

  it("rejects ids that could escape the session directory or name internal files", async () => {
    const fx = makeFixture([]);
    writeFileSync(join(fx.sessionDir, "__advisor.jsonl"), jsonl(subagentTranscript()));
    for (const id of ["../x", "..", "a/b", "changes", "__advisor", "A..B", ".hidden"]) {
      expect((await getOmpSubagentDetail(UUID, id, { sessionsRoot: fx.root })).detail).toBeNull();
    }
    expect((await listOmpSubagents(UUID, { sessionsRoot: fx.root })).summaries).toEqual([]);
  });

  it("only reacts to this session's transcripts and outputs", () => {
    expect(isOmpSessionChange(`/s/-repo/${BASE}/Finder.jsonl`, UUID)).toBe(true);
    expect(isOmpSessionChange(`/s/-repo/${BASE}/Finder.md`, UUID)).toBe(true);
    expect(isOmpSessionChange(`/s/-repo/${BASE}.jsonl`, UUID)).toBe(true);
    expect(isOmpSessionChange(`/s/-repo/${BASE}/changes.jsonl`, UUID)).toBe(false);
    expect(isOmpSessionChange(`/s/-repo/${BASE}/local/0.log`, UUID)).toBe(false);
    expect(isOmpSessionChange(`/s/-repo/${BASE}/local/notes.md`, UUID)).toBe(false);
    expect(isOmpSessionChange(`/s/-repo/${BASE}/Coder/Coder.Tests.jsonl`, UUID)).toBe(true);
    expect(isOmpSessionChange("/s/-repo/other_01a26000.jsonl", UUID)).toBe(false);
  });
});
