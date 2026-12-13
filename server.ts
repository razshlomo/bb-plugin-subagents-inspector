import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  hostContract,
  hostKindForProvider,
  hostSignals,
  serverRpcContract,
  type HostProviderKind,
  type RunningSubagentsRow,
} from "./contract.js";
import {
  extractProviderThreadId,
  reduceBbEventsToSubagents,
  type RawBbThreadEvent,
} from "./src/adapters/bb-events.js";
import {
  LIMITS,
  capList,
  sortSubagents,
  type SubagentDetail,
  type SubagentSummary,
} from "./src/types.js";

const EVENT_PAGE_LIMIT = 100;
const MAX_EVENT_PAGES = 100;
const MAX_CACHED_THREADS = 64;
const MAX_CACHED_EVENTS_PER_THREAD = 10_000;
const SERVER_VIEWER_LEASE_MS = 95_000;

const RELEVANT_EVENT_TYPES = [
  "thread/identity",
  "item/started",
  "item/completed",
  "item/delegation/progress",
  "item/delegation/completed",
  "item/backgroundTask/progress",
  "item/backgroundTask/completed",
  "item/agentMessage/delta",
  "item/reasoning/summaryTextDelta",
  "item/reasoning/textDelta",
] as const;

interface ThreadEventCacheEntry {
  lastSeq: number;
  events: RawBbThreadEvent[];
  providerThreadId: string | null;
}

interface WatchedThreadRecord {
  hostId: string;
  providerKind: HostProviderKind;
  providerThreadId: string;
  viewers: Map<string, ReturnType<typeof setTimeout>>;
}

function normalizeEventRows(raw: unknown): RawBbThreadEvent[] {
  const rows = Array.isArray(raw)
    ? raw
    : typeof raw === "object" &&
        raw !== null &&
        Array.isArray((raw as { events?: unknown }).events)
      ? (raw as { events: unknown[] }).events
      : [];

  const result: RawBbThreadEvent[] = [];
  for (const r of rows) {
    if (typeof r !== "object" || r === null) continue;
    const rec = r as Record<string, unknown>;
    const seq =
      typeof rec.seq === "number"
        ? rec.seq
        : typeof rec.sequence === "number"
          ? rec.sequence
          : 0;
    const type = typeof rec.type === "string" ? rec.type : "";
    if (!type) continue;
    result.push({
      sequence: seq,
      type,
      itemId: typeof rec.itemId === "string" ? rec.itemId : null,
      itemKind: typeof rec.itemKind === "string" ? rec.itemKind : null,
      parentToolCallId:
        typeof rec.parentToolCallId === "string" ? rec.parentToolCallId : null,
      providerThreadId:
        typeof rec.providerThreadId === "string" ? rec.providerThreadId : null,
      createdAt:
        typeof rec.createdAt === "number" || typeof rec.createdAt === "string"
          ? rec.createdAt
          : null,
      data: rec.data,
    });
  }
  return result;
}

function mergeSummaries(
  bbSummaries: readonly SubagentSummary[],
  hostSummaries: readonly SubagentSummary[],
): { subagents: SubagentSummary[]; truncated: boolean } {
  const byId = new Map<string, SubagentSummary>();
  for (const item of bbSummaries) {
    byId.set(item.id, item);
  }
  for (const item of hostSummaries) {
    byId.set(item.id, item);
  }
  const sorted = sortSubagents(Array.from(byId.values()));
  const capped = capList(sorted, LIMITS.maxTopLevel, false);
  return { subagents: capped.items, truncated: capped.truncated };
}

export default async function plugin(bb: BbPluginApi) {
  bb.settings.define({
    showInThreadContextCard: {
      type: "boolean",
      label: "Show in Thread Context Card",
      default: true,
    },
    autoExpandThinking: {
      type: "select",
      label: "Auto-expand Thinking blocks",
      options: ["none", "latest", "all"],
      experimental_optionLabels: {
        none: "Collapsed (default)",
        latest: "Latest active step",
        all: "All steps",
      },
      default: "none",
    },
  });

  const hostClient = bb.hosts.experimental_client({
    contract: hostContract,
    experimental_signals: hostSignals,
  });

  const eventCache = new Map<string, ThreadEventCacheEntry>();
  const inflightEventLoads = new Map<string, Promise<ThreadEventCacheEntry>>();
  const watchedThreads = new Map<string, WatchedThreadRecord>();
  const viewerGenerations = new Map<string, number>();
  const hostIdByEnvCache = new Map<string, string | null>();
  let cachedPrimaryHostId: string | null | undefined = undefined;
  let disposed = false;

  const touchEventCache = (threadId: string, entry: ThreadEventCacheEntry) => {
    eventCache.delete(threadId);
    eventCache.set(threadId, entry);
    while (eventCache.size > MAX_CACHED_THREADS) {
      const oldestKey = eventCache.keys().next().value;
      if (oldestKey === undefined) break;
      eventCache.delete(oldestKey);
    }
  };

  function viewerGenKey(threadId: string, viewerId: string): string {
    return `${threadId}\0${viewerId}`;
  }

  function bumpViewerGen(threadId: string, viewerId: string): number {
    const key = viewerGenKey(threadId, viewerId);
    const next = (viewerGenerations.get(key) ?? 0) + 1;
    viewerGenerations.set(key, next);
    return next;
  }

  async function releaseViewer(
    threadId: string,
    viewerId: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const rec = watchedThreads.get(threadId);
    if (!rec) return;
    const timer = rec.viewers.get(viewerId);
    if (timer) {
      clearTimeout(timer);
      rec.viewers.delete(viewerId);
    }
    if (rec.viewers.size > 0) return;

    watchedThreads.delete(threadId);
    if (disposed) return;
    try {
      await hostClient.call(
        "unwatchHostThread",
        { threadId },
        { hostId: rec.hostId, ...(signal ? { signal } : {}) },
      );
    } catch {
      // host may already be offline
    }
  }

  async function resolveHostId(environmentId: string | null): Promise<string | null> {
    if (environmentId) {
      if (hostIdByEnvCache.has(environmentId)) {
        return hostIdByEnvCache.get(environmentId) ?? null;
      }
      try {
        const env = (await bb.sdk.environments.get({
          environmentId,
        })) as { hostId?: string | null } | null;
        const hostId = env?.hostId ?? null;
        if (hostId !== null) {
          hostIdByEnvCache.set(environmentId, hostId);
        }
        return hostId;
      } catch {
        // fall through to primary host
      }
    }
    if (cachedPrimaryHostId) return cachedPrimaryHostId;
    try {
      const cfg = (await bb.sdk.system.config()) as {
        primaryHostId?: string | null;
      };
      if (cfg?.primaryHostId) {
        cachedPrimaryHostId = cfg.primaryHostId;
      }
      return cfg?.primaryHostId ?? null;
    } catch {
      // Do not poison cache on transient config lookup error
      return null;
    }
  }

  async function loadThreadEvents(threadId: string): Promise<ThreadEventCacheEntry> {
    const existingInflight = inflightEventLoads.get(threadId);
    if (existingInflight) return existingInflight;

    const run = (async (): Promise<ThreadEventCacheEntry> => {
      let entry = eventCache.get(threadId);
      if (!entry) {
        entry = { lastSeq: 0, events: [], providerThreadId: null };
      }
      touchEventCache(threadId, entry);

      for (let page = 0; page < MAX_EVENT_PAGES; page++) {
        const raw = await bb.sdk.threads.events.list({
          threadId,
          ...(entry.lastSeq > 0 ? { afterSeq: String(entry.lastSeq) } : {}),
          limit: String(EVENT_PAGE_LIMIT),
          order: "asc",
          types: RELEVANT_EVENT_TYPES,
        });
        const rows = normalizeEventRows(raw);
        if (rows.length === 0) break;

        for (const row of rows) {
          if (row.sequence > entry.lastSeq) {
            entry.lastSeq = row.sequence;
            entry.events.push(row);
          }
        }
        if (entry.events.length > MAX_CACHED_EVENTS_PER_THREAD) {
          entry.events = entry.events.slice(-MAX_CACHED_EVENTS_PER_THREAD);
        }
        if (rows.length < EVENT_PAGE_LIMIT) break;
      }

      if (entry.providerThreadId === null) {
        entry.providerThreadId = extractProviderThreadId(entry.events);
      }
      return entry;
    })();

    inflightEventLoads.set(threadId, run);
    try {
      return await run;
    } finally {
      if (inflightEventLoads.get(threadId) === run) {
        inflightEventLoads.delete(threadId);
      }
    }
  }

  async function resolveThreadContext(threadId: string): Promise<{
    providerId: string | null;
    hostId: string | null;
    hostKind: HostProviderKind | null;
    providerThreadId: string | null;
    parentActive: boolean;
    events: RawBbThreadEvent[];
  }> {
    const thread = (await bb.sdk.threads.get({ threadId })) as {
      providerId?: string | null;
      environmentId?: string | null;
      status?: string | null;
    };
    const providerId = thread.providerId ?? null;
    const hostKind = hostKindForProvider(providerId);
    const parentActive = thread.status === "active";

    const [eventEntry, hostId] = await Promise.all([
      loadThreadEvents(threadId),
      hostKind ? resolveHostId(thread.environmentId ?? null) : Promise.resolve(null),
    ]);

    return {
      providerId,
      hostId,
      hostKind,
      providerThreadId: eventEntry.providerThreadId,
      parentActive,
      events: eventEntry.events,
    };
  }

  async function computeSubagentList(threadId: string, signal: AbortSignal) {
    const info = await resolveThreadContext(threadId);
    const bbReduced = reduceBbEventsToSubagents(info.events);

    let hostSummaries: SubagentSummary[] = [];
    let hostTruncated = false;
    let hostWarning: string | null = null;

    if (info.hostKind && info.hostId && info.providerThreadId) {
      try {
        const hostRes = await hostClient.call(
          "listHostSubagents",
          {
            providerKind: info.hostKind,
            providerThreadId: info.providerThreadId,
            parentThreadActive: info.parentActive,
          },
          { hostId: info.hostId, signal },
        );
        hostSummaries = hostRes.summaries;
        hostTruncated = hostRes.truncated;
        hostWarning = hostRes.warning;
      } catch (err) {
        hostWarning = `Host data unavailable: ${err instanceof Error ? err.message : String(err)}`;
      }
    }

    const merged = mergeSummaries(bbReduced.summaries, hostSummaries);
    return {
      threadId,
      providerId: info.providerId,
      subagents: merged.subagents,
      truncated: bbReduced.truncated || hostTruncated || merged.truncated,
      hostWarning,
    };
  }

  /**
   * The badge needs only the provider session id, not the whole event log, so
   * host-backed threads read just their `thread/identity` event (cached: it
   * never changes for a thread).
   */
  const providerThreadIdCache = new Map<string, string>();
  async function lookupProviderThreadId(threadId: string): Promise<string | null> {
    const cached = providerThreadIdCache.get(threadId) ?? eventCache.get(threadId)?.providerThreadId;
    if (cached) return cached;
    const raw = await bb.sdk.threads.events.list({
      threadId,
      limit: "1",
      order: "asc",
      types: ["thread/identity"],
    });
    const id = extractProviderThreadId(normalizeEventRows(raw));
    if (id) providerThreadIdCache.set(threadId, id);
    return id;
  }

  async function countRunningSubagents(threadId: string, signal: AbortSignal): Promise<RunningSubagentsRow> {
    const thread = (await bb.sdk.threads.get({ threadId })) as {
      providerId?: string | null;
      environmentId?: string | null;
      status?: string | null;
    };
    const parentActive = thread.status === "active";
    const hostKind = hostKindForProvider(thread.providerId ?? null);
    let subagents: SubagentSummary[];
    if (hostKind) {
      const [providerThreadId, hostId] = await Promise.all([
        lookupProviderThreadId(threadId),
        resolveHostId(thread.environmentId ?? null),
      ]);
      if (!providerThreadId || !hostId) return { running: 0, titles: [] };
      const res = await hostClient.call(
        "listHostSubagents",
        { providerKind: hostKind, providerThreadId, parentThreadActive: parentActive },
        { hostId, signal },
      );
      subagents = res.summaries;
    } else if (parentActive) {
      // Native subagents are delegations inside a running turn.
      subagents = (await computeSubagentList(threadId, signal)).subagents;
    } else {
      return { running: 0, titles: [] };
    }
    const titles = subagents.filter((s) => s.status === "running").map((s) => s.title);
    return { running: titles.length, titles: titles.slice(0, 10) };
  }

  bb.rpc.register(serverRpcContract, {
    listSubagents: async ({ threadId }, ctx) => computeSubagentList(threadId, ctx.experimental_signal),

    runningSubagents: async ({ keys }, ctx) => {
      const out: Record<string, RunningSubagentsRow> = {};
      const queue = [...new Set(keys)];
      const worker = async () => {
        for (let key = queue.shift(); key !== undefined; key = queue.shift()) {
          try {
            out[key] = await countRunningSubagents(key, ctx.experimental_signal);
          } catch {
            out[key] = { running: 0, titles: [] };
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(4, queue.length) }, worker));
      return out;
    },

    getSubagentDetail: async ({ threadId, subagentId }, ctx) => {
      const info = await resolveThreadContext(threadId);
      const bbReduced = reduceBbEventsToSubagents(info.events);

      let hostDetail: SubagentDetail | null = null;
      let hostWarning: string | null = null;

      if (info.hostKind && info.hostId && info.providerThreadId) {
        try {
          const hostRes = await hostClient.call(
            "getHostSubagentDetail",
            {
              providerKind: info.hostKind,
              providerThreadId: info.providerThreadId,
              subagentId,
              parentThreadActive: info.parentActive,
            },
            { hostId: info.hostId, signal: ctx.experimental_signal },
          );
          hostDetail = hostRes.detail;
          hostWarning = hostRes.warning;
        } catch (err) {
          hostWarning = `Host data unavailable: ${err instanceof Error ? err.message : String(err)}`;
        }
      }

      const detail = hostDetail ?? bbReduced.details.get(subagentId) ?? null;
      return {
        threadId,
        detail,
        hostWarning,
      };
    },

    setThreadWatch: async ({ threadId, active, viewerId }, ctx) => {
      const effectiveViewer = viewerId ?? "default";
      const gen = bumpViewerGen(threadId, effectiveViewer);

      if (!active) {
        await releaseViewer(threadId, effectiveViewer, ctx.experimental_signal);
        return { ok: true };
      }

      const info = await resolveThreadContext(threadId);
      if (
        disposed ||
        ctx.experimental_signal.aborted ||
        viewerGenerations.get(viewerGenKey(threadId, effectiveViewer)) !== gen
      ) {
        return { ok: true };
      }

      if (info.hostKind && info.hostId && info.providerThreadId) {
        let rec = watchedThreads.get(threadId);
        if (!rec) {
          rec = {
            hostId: info.hostId,
            providerKind: info.hostKind,
            providerThreadId: info.providerThreadId,
            viewers: new Map(),
          };
          watchedThreads.set(threadId, rec);
        } else {
          rec.hostId = info.hostId;
          rec.providerKind = info.hostKind;
          rec.providerThreadId = info.providerThreadId;
        }

        const prevTimer = rec.viewers.get(effectiveViewer);
        if (prevTimer) clearTimeout(prevTimer);
        const expiryTimer = setTimeout(() => {
          void releaseViewer(threadId, effectiveViewer);
        }, SERVER_VIEWER_LEASE_MS);
        expiryTimer.unref?.();
        rec.viewers.set(effectiveViewer, expiryTimer);

        try {
          await hostClient.call(
            "watchHostThread",
            {
              threadId,
              providerKind: info.hostKind,
              providerThreadId: info.providerThreadId,
              ttlMs: 90_000,
            },
            { hostId: info.hostId, signal: ctx.experimental_signal },
          );
        } catch {
          // non-fatal if host is offline
        }
      }
      return { ok: true };
    },
  });

  const notifyThreadChanged = (threadId: string) => {
    bb.rpc.experimental_invalidate([`subagents:${threadId}`]);
    if (watchedThreads.has(threadId) || eventCache.has(threadId)) {
      bb.realtime.publish("subagents-changed", { threadId });
    }
  };

  // Invalidate RPC queries and notify interested clients when BB thread events advance
  bb.events.on("experimental_thread.events", ({ thread }) => {
    notifyThreadChanged(thread.id);
    // If this thread has an active host watch (e.g. agy/omp just spawned a new subagent), refresh watch dirs
    const watched = watchedThreads.get(thread.id);
    if (watched && (watched.providerKind === "agy" || watched.providerKind === "omp")) {
      void hostClient
        .call(
          "watchHostThread",
          {
            threadId: thread.id,
            providerKind: watched.providerKind,
            providerThreadId: watched.providerThreadId,
            ttlMs: 90_000,
          },
          { hostId: watched.hostId },
        )
        .catch(() => undefined);
    }
  });

  // Invalidate RPC queries when host file watcher detects subagent log updates
  const unsubHostSignal = hostClient.experimental_onSignal(
    "changed",
    ({ payload }) => {
      notifyThreadChanged(payload.threadId);
    },
  );

  // Re-establish watches only for threads that still have live non-expired viewers
  const unsubWorkerExit = hostClient.experimental_onWorkerExit(({ hostId }) => {
    for (const [threadId, rec] of watchedThreads.entries()) {
      if (rec.hostId !== hostId || rec.viewers.size === 0) continue;
      void hostClient
        .call(
          "watchHostThread",
          {
            threadId,
            providerKind: rec.providerKind,
            providerThreadId: rec.providerThreadId,
            ttlMs: 90_000,
          },
          { hostId },
        )
        .catch(() => undefined);
    }
  });

  bb.events.on("thread.deleted", ({ thread }) => {
    eventCache.delete(thread.id);
    providerThreadIdCache.delete(thread.id);
    const rec = watchedThreads.get(thread.id);
    if (rec) {
      for (const timer of rec.viewers.values()) clearTimeout(timer);
      rec.viewers.clear();
      watchedThreads.delete(thread.id);
      void hostClient
        .call("unwatchHostThread", { threadId: thread.id }, { hostId: rec.hostId })
        .catch(() => undefined);
    }
  });

  bb.onDispose(async () => {
    disposed = true;
    unsubHostSignal();
    unsubWorkerExit();
    const toUnwatch = Array.from(watchedThreads.entries());
    for (const [, rec] of toUnwatch) {
      for (const timer of rec.viewers.values()) clearTimeout(timer);
      rec.viewers.clear();
    }
    watchedThreads.clear();
    viewerGenerations.clear();
    eventCache.clear();
    providerThreadIdCache.clear();
    inflightEventLoads.clear();
    hostIdByEnvCache.clear();
    await Promise.allSettled(
      toUnwatch.map(([threadId, rec]) =>
        hostClient.call(
          "unwatchHostThread",
          { threadId },
          { hostId: rec.hostId },
        ),
      ),
    );
  });
}
