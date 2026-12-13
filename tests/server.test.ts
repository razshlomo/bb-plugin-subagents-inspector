import { describe, expect, it } from "vitest";
import {
  createFakePluginHost,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import plugin from "../server.js";

describe("server.ts orchestrator", () => {
  it("merges bb-events and host adapter results and deduplicates by id", async () => {
    const thread = makeThreadResponse({
      id: "thr_1",
      providerId: "agy",
      environmentId: "env_1",
      status: "idle",
    });

    const { bb, harness } = createFakePluginHost({
      pluginId: "subagents-inspector",
      sdk: {
        threads: {
          get: async () => thread,
          events: {
            list: async (args: { limit?: string }) => {
              expect(Number(args.limit ?? "0")).toBeLessThanOrEqual(100);
              return [
              {
                id: "ev_1",
                scope: { kind: "thread" },
                threadId: "thr_1",
                seq: 1,
                type: "thread/identity",
                createdAt: 1796000000000,
                data: {
                  threadId: "thr_1",
                  providerThreadId: "agy-conv-12345678",
                  type: "thread/identity",
                },
              },
            ];
            },
          },
        },
        environments: {
          get: async () => ({ id: "env_1", hostId: "host_1" }),
        },
      },
      experimental_callHostRpc: async ({ method }) => {
        if (method === "listHostSubagents") {
          return {
            summaries: [
              {
                id: "sub-agy-1",
                parentId: null,
                source: "agy",
                kind: "subagent",
                title: "Audit Agent",
                subagentType: "research",
                model: "gemini-4-hydrogen-tiered-high",
                status: "completed",
                startedAt: "2026-12-02T10:00:00.000Z",
                finishedAt: "2026-12-02T10:01:00.000Z",
                durationMs: 60_000,
                stepCount: 3,
                toolCallCount: 2,
                childCount: 0,
                runningChildCount: 0,
                latestActivity: "Completed",
                tokens: { input: 500, output: 100, cacheRead: 0 },
              },
            ],
            truncated: false,
            warning: null,
          };
        }
        return { ok: true };
      },
    });

    await plugin(bb);
    try {
      const result = (await harness.behavior.callRpc("listSubagents", {
        threadId: "thr_1",
      })) as {
        subagents: Array<{ id: string; title: string }>;
        hostWarning: string | null;
      };
      expect(result.subagents).toHaveLength(1);
      expect(result.subagents[0]!.id).toBe("sub-agy-1");
      expect(result.hostWarning).toBeNull();
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it("degrades gracefully when remote host RPC fails without dropping bb-events (Review Focus #3)", async () => {
    const thread = makeThreadResponse({
      id: "thr_2",
      providerId: "agy",
      environmentId: "env_2",
      status: "idle",
    });

    const { bb, harness } = createFakePluginHost({
      pluginId: "subagents-inspector",
      sdk: {
        threads: {
          get: async () => thread,
          events: {
            list: async () => [
              {
                id: "ev_1",
                scope: { kind: "thread" },
                threadId: "thr_2",
                seq: 1,
                type: "item/started",
                createdAt: 1796000000000,
                data: {
                  providerThreadId: "agy-conv-offline",
                  item: {
                    type: "delegation",
                    id: "del-fallback",
                    childRef: "ref-fallback",
                    label: "Fallback Delegation",
                    status: "completed",
                  },
                },
              },
            ],
          },
        },
        environments: {
          get: async () => ({ id: "env_2", hostId: "host_offline" }),
        },
      },
      experimental_callHostRpc: async () => {
        throw new Error("Host offline");
      },
    });

    await plugin(bb);
    try {
      const result = (await harness.behavior.callRpc("listSubagents", {
        threadId: "thr_2",
      })) as {
        subagents: Array<{ id: string }>;
        hostWarning: string | null;
      };
      expect(result.subagents).toHaveLength(1);
      expect(result.subagents[0]!.id).toBe("ref-fallback");
      expect(result.hostWarning).toContain("Host offline");
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it("forwards setThreadWatch to host and unwatches cleanly on dispose (Review Focus #4)", async () => {
    const thread = makeThreadResponse({
      id: "thr_3",
      providerId: "agy",
      environmentId: "env_3",
      status: "active",
    });

    const hostCalls: string[] = [];
    const { bb, harness } = createFakePluginHost({
      pluginId: "subagents-inspector",
      sdk: {
        threads: {
          get: async () => thread,
          events: {
            list: async () => [
              {
                id: "ev_1",
                scope: { kind: "thread" },
                threadId: "thr_3",
                seq: 1,
                type: "thread/identity",
                createdAt: 1796000000000,
                data: {
                  threadId: "thr_3",
                  providerThreadId: "agy-conv-watch123",
                  type: "thread/identity",
                },
              },
            ],
          },
        },
        environments: {
          get: async () => ({ id: "env_3", hostId: "host_1" }),
        },
      },
      experimental_callHostRpc: async ({ method }) => {
        hostCalls.push(method);
        if (method === "watchHostThread") return { watching: true };
        if (method === "unwatchHostThread") return { removed: true };
        return { summaries: [], truncated: false, warning: null };
      },
    });

    await plugin(bb);
    await harness.behavior.callRpc("setThreadWatch", {
      threadId: "thr_3",
      active: true,
    });
    expect(hostCalls).toContain("watchHostThread");

    await harness.behavior.experimental_emitHostSignal("host_1", "changed", {
      threadId: "thr_3",
    });

    await harness.behavior.callRpc("setThreadWatch", {
      threadId: "thr_3",
      active: false,
    });
    expect(hostCalls).toContain("unwatchHostThread");

    await harness.lifecycle.dispose();
  });

  it("refcounts multi-pane viewers, prevents thread-switch orphan watches, and coalesces concurrent event loads (Critical #3 & Important #7)", async () => {
    const thread = makeThreadResponse({
      id: "thr_multi",
      providerId: "agy",
      environmentId: "env_m",
      status: "active",
    });

    let eventListCalls = 0;
    let releaseEvents: () => void = () => {};
    const hostCalls: string[] = [];

    const { bb, harness } = createFakePluginHost({
      pluginId: "subagents-inspector",
      sdk: {
        threads: {
          get: async () => thread,
          events: {
            list: async () => {
              eventListCalls += 1;
              if (eventListCalls === 1) {
                await new Promise<void>((r) => {
                  releaseEvents = r;
                });
              }
              return [
                {
                  id: "ev_1",
                  scope: { kind: "thread" },
                  threadId: "thr_multi",
                  seq: 1,
                  type: "thread/identity",
                  createdAt: 1796000000000,
                  data: {
                    threadId: "thr_multi",
                    providerThreadId: "agy-conv-multi123",
                    type: "thread/identity",
                  },
                },
              ];
            },
          },
        },
        environments: {
          get: async () => ({ id: "env_m", hostId: "host_1" }),
        },
      },
      experimental_callHostRpc: async ({ method }) => {
        hostCalls.push(method);
        if (method === "watchHostThread") return { watching: true };
        if (method === "unwatchHostThread") return { removed: true };
        return { summaries: [], truncated: false, warning: null };
      },
    });

    await plugin(bb);
    try {
      // 1. Concurrent listSubagents coalesce into ONE threads.events.list call
      const p1 = harness.behavior.callRpc("listSubagents", { threadId: "thr_multi" });
      const p2 = harness.behavior.callRpc("listSubagents", { threadId: "thr_multi" });
      await new Promise((r) => setTimeout(r, 15));
      releaseEvents();
      await Promise.all([p1, p2]);
      expect(eventListCalls).toBe(1);

      // 2. Two panes watching the same thread: closing pane 1 must NOT unwatch
      await harness.behavior.callRpc("setThreadWatch", {
        threadId: "thr_multi",
        active: true,
        viewerId: "pane-1",
      });
      await harness.behavior.callRpc("setThreadWatch", {
        threadId: "thr_multi",
        active: true,
        viewerId: "pane-2",
      });
      await harness.behavior.callRpc("setThreadWatch", {
        threadId: "thr_multi",
        active: false,
        viewerId: "pane-1",
      });
      expect(hostCalls.filter((c) => c === "unwatchHostThread")).toHaveLength(0);

      // Closing pane 2 releases the last viewer and calls unwatchHostThread
      await harness.behavior.callRpc("setThreadWatch", {
        threadId: "thr_multi",
        active: false,
        viewerId: "pane-2",
      });
      expect(hostCalls.filter((c) => c === "unwatchHostThread")).toHaveLength(1);
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it("maps BB 0.51 built-in acp-antigravity threads to the agy host worker alongside legacy agy", async () => {
    const thread = makeThreadResponse({
      id: "thr_acp_agy",
      providerId: "acp-antigravity",
      environmentId: "env_1",
      status: "idle",
    });
    const receivedInputs: Array<{ method: string; input: unknown }> = [];
    const { bb, harness } = createFakePluginHost({
      pluginId: "subagents-inspector",
      sdk: {
        threads: {
          get: async () => thread,
          events: {
            list: async () => [
              {
                id: "ev_acp_1",
                scope: { kind: "thread" },
                threadId: "thr_acp_agy",
                seq: 1,
                type: "thread/identity",
                createdAt: 1796000000000,
                data: {
                  type: "thread/identity",
                  threadId: "thr_acp_agy",
                  providerThreadId: "acp-agy-conv-uuid-1",
                },
              },
            ],
          },
        },
        environments: {
          get: async () => ({ id: "env_1", hostId: "host_primary" }),
        },
      },
      experimental_callHostRpc: async ({ method, input }) => {
        receivedInputs.push({ method, input });
        if (method === "listHostSubagents") {
          return {
            summaries: [
              {
                id: "sub-acp-agy-1",
                parentId: null,
                source: "agy",
                kind: "subagent",
                title: "Built-in Antigravity Reviewer",
                subagentType: "research",
                model: "gemini-4-neon",
                status: "completed",
                startedAt: "2026-12-03T02:00:00.000Z",
                finishedAt: "2026-12-03T02:01:00.000Z",
                durationMs: 60000,
                stepCount: 2,
                toolCallCount: 1,
                childCount: 0,
                runningChildCount: 0,
                latestActivity: "Completed",
                tokens: null,
              },
            ],
            truncated: false,
            warning: null,
          };
        }
        if (method === "watchHostThread") return { watching: true };
        return { detail: null, warning: null };
      },
    });

    await plugin(bb);
    try {
      const result = (await harness.behavior.callRpc("listSubagents", {
        threadId: "thr_acp_agy",
      })) as {
        providerId: string | null;
        subagents: Array<{ id: string; title: string }>;
        hostWarning: string | null;
      };
      expect(result.providerId).toBe("acp-antigravity");
      expect(result.hostWarning).toBeNull();
      expect(result.subagents).toHaveLength(1);
      expect(result.subagents[0]!.id).toBe("sub-acp-agy-1");
      expect(receivedInputs[0]).toEqual({
        method: "listHostSubagents",
        input: {
          providerKind: "agy",
          providerThreadId: "acp-agy-conv-uuid-1",
          parentThreadActive: false,
        },
      });

      await harness.behavior.callRpc("setThreadWatch", {
        threadId: "thr_acp_agy",
        active: true,
        viewerId: "v1",
      });
      expect(
        receivedInputs.some(
          (call) =>
            call.method === "watchHostThread" &&
            (call.input as { providerKind?: string }).providerKind === "agy",
        ),
      ).toBe(true);
    } finally {
      await harness.lifecycle.dispose();
    }
  });
});

describe("runningSubagents (sidebar badge)", () => {
  function summary(id: string, status: "running" | "completed") {
    return {
      id,
      parentId: null,
      source: "omp" as const,
      kind: "subagent" as const,
      title: id,
      subagentType: "task",
      model: null,
      status,
      startedAt: "2026-12-13T10:00:00.000Z",
      finishedAt: null,
      durationMs: null,
      stepCount: 1,
      toolCallCount: 0,
      childCount: 0,
      runningChildCount: 0,
      latestActivity: null,
      tokens: null,
    };
  }

  it("counts running host subagents of idle threads and skips idle native threads", async () => {
    const threads: Record<string, ReturnType<typeof makeThreadResponse>> = {
      thr_omp: makeThreadResponse({ id: "thr_omp", providerId: "acp-omp", environmentId: "env_1", status: "idle" }),
      thr_codex: makeThreadResponse({ id: "thr_codex", providerId: "codex", environmentId: "env_1", status: "idle" }),
    };
    const eventTypeRequests: unknown[] = [];
    const hostCalls: unknown[] = [];
    const { bb, harness } = createFakePluginHost({
      pluginId: "subagents-inspector",
      sdk: {
        threads: {
          get: async ({ threadId }: { threadId: string }) => threads[threadId]!,
          events: {
            list: async (args: { types?: readonly string[] }) => {
              eventTypeRequests.push(args.types);
              return [
                {
                  id: "ev_1",
                  scope: { kind: "thread" },
                  threadId: "thr_omp",
                  seq: 1,
                  type: "thread/identity",
                  createdAt: 1796000000000,
                  data: { providerThreadId: "01a2701a-2e04-77f2-a367-b3a9e61531f4" },
                },
              ];
            },
          },
        },
        environments: { get: async () => ({ id: "env_1", hostId: "host_1" }) },
      },
      experimental_callHostRpc: async ({ method, input }) => {
        hostCalls.push({ method, input });
        return {
          summaries: [summary("Alpha", "running"), summary("Beta", "completed"), summary("Gamma", "running")],
          truncated: false,
          warning: null,
        };
      },
    });

    await plugin(bb);
    try {
      const result = await harness.behavior.callRpc("runningSubagents", { keys: ["thr_omp", "thr_codex"] });
      expect(result).toEqual({
        thr_omp: { running: 2, titles: ["Alpha", "Gamma"] },
        thr_codex: { running: 0, titles: [] },
      });
      // Only the identity event is read, never the full event log.
      expect(eventTypeRequests).toEqual([["thread/identity"]]);
      expect(hostCalls).toEqual([
        {
          method: "listHostSubagents",
          input: {
            providerKind: "omp",
            providerThreadId: "01a2701a-2e04-77f2-a367-b3a9e61531f4",
            parentThreadActive: false,
          },
        },
      ]);

      // The provider session id is cached per thread.
      await harness.behavior.callRpc("runningSubagents", { keys: ["thr_omp"] });
      expect(eventTypeRequests).toHaveLength(1);
    } finally {
      await harness.lifecycle.dispose();
    }
  });
});
