import { existsSync, statSync } from "node:fs";
import { basename, dirname } from "node:path";
import {
  experimental_defineHostEntry,
  type ExperimentalHostWatchEvent,
  type ExperimentalHostWatchSubscription,
} from "@get-bb/plugin-sdk/host";
import {
  hostContract,
  hostSignals,
  type HostProviderKind,
} from "./contract.js";
import {
  getAgySubagentDetail,
  listAgySubagents,
} from "./src/adapters/host-agy.js";
import {
  getKimiSubagentDetail,
  listKimiSubagents,
} from "./src/adapters/host-kimi.js";
import {
  getOpenCodeSubagentDetail,
  listOpenCodeSubagents,
} from "./src/adapters/host-opencode.js";
import {
  getOmpSubagentDetail,
  isOmpSessionChange,
  listOmpSubagents,
} from "./src/adapters/host-omp.js";

const DEFAULT_WATCH_TTL_MS = 90_000;

interface ActiveThreadWatch {
  dirKey: string;
  subscriptions: ExperimentalHostWatchSubscription[];
  timer: ReturnType<typeof setTimeout>;
}

const activeWatches = new Map<string, ActiveThreadWatch>();
const watchGenerations = new Map<string, number>();
let hostDisposed = false;

function bumpGeneration(threadId: string): number {
  const next = (watchGenerations.get(threadId) ?? 0) + 1;
  watchGenerations.set(threadId, next);
  return next;
}

async function clearThreadWatch(threadId: string): Promise<boolean> {
  const existing = activeWatches.get(threadId);
  if (!existing) return false;
  activeWatches.delete(threadId);
  clearTimeout(existing.timer);
  await Promise.allSettled(existing.subscriptions.map((s) => s.dispose()));
  return true;
}

async function clearAllWatches(): Promise<void> {
  hostDisposed = true;
  for (const threadId of watchGenerations.keys()) {
    bumpGeneration(threadId);
  }
  const ids = Array.from(activeWatches.keys());
  await Promise.allSettled(ids.map((id) => clearThreadWatch(id)));
  watchGenerations.clear();
}

function resolveWatchDirectories(paths: readonly string[]): string[] {
  const dirs = new Set<string>();
  for (const p of paths) {
    if (!p) continue;
    try {
      if (existsSync(p)) {
        const st = statSync(p);
        dirs.add(st.isDirectory() ? p : dirname(p));
      } else {
        const parent = dirname(p);
        if (existsSync(parent)) dirs.add(parent);
      }
    } catch {
      // ignore unreachable path
    }
  }
  return Array.from(dirs).sort().slice(0, 32);
}

async function collectWatchPaths(
  providerKind: HostProviderKind,
  providerThreadId: string,
): Promise<string[]> {
  if (providerKind === "agy") {
    const res = await listAgySubagents(providerThreadId, {
      parentThreadActive: true,
    });
    return res.watchPaths;
  }
  if (providerKind === "opencode") {
    const res = await listOpenCodeSubagents(providerThreadId);
    return res.watchPaths;
  }
  if (providerKind === "omp") {
    const res = await listOmpSubagents(providerThreadId);
    return res.watchPaths;
  }
  const res = await listKimiSubagents(providerThreadId, {
    parentThreadActive: true,
  });
  return res.watchPaths;
}

function shouldEmitWatchEvent(
  providerKind: HostProviderKind,
  providerThreadId: string,
  event: ExperimentalHostWatchEvent,
): boolean {
  if (event.kind === "watch-error") return false;
  if (event.kind === "rescan-required") return true;
  if (providerKind === "opencode") {
    return event.changes.some((c) =>
      basename(c.path).startsWith("opencode.db"),
    );
  }
  if (providerKind === "omp") {
    // The watched directory holds every omp session of the project.
    return event.changes.some((c) => isOmpSessionChange(c.path, providerThreadId));
  }
  return event.changes.length > 0;
}

export default experimental_defineHostEntry({
  contract: hostContract,
  experimental_signals: hostSignals,
  handlers: {
    listHostSubagents: async ({
      providerKind,
      providerThreadId,
      parentThreadActive,
    }) => {
      hostDisposed = false;
      if (providerKind === "agy") {
        const res = await listAgySubagents(providerThreadId, {
          parentThreadActive,
        });
        return {
          summaries: res.summaries,
          truncated: res.truncated,
          warning: res.warning,
        };
      }
      if (providerKind === "opencode") {
        const res = await listOpenCodeSubagents(providerThreadId);
        return {
          summaries: res.summaries,
          truncated: res.truncated,
          warning: res.warning,
        };
      }
      if (providerKind === "omp") {
        const res = await listOmpSubagents(providerThreadId, {
          parentThreadActive,
        });
        return {
          summaries: res.summaries,
          truncated: res.truncated,
          warning: res.warning,
        };
      }
      const res = await listKimiSubagents(providerThreadId, {
        parentThreadActive,
      });
      return {
        summaries: res.summaries,
        truncated: res.truncated,
        warning: res.warning,
      };
    },

    getHostSubagentDetail: async ({
      providerKind,
      providerThreadId,
      subagentId,
      parentThreadActive,
    }) => {
      hostDisposed = false;
      if (providerKind === "agy") {
        const detail = await getAgySubagentDetail(providerThreadId, subagentId, {
          parentThreadActive,
        });
        return { detail, warning: null };
      }
      if (providerKind === "opencode") {
        return getOpenCodeSubagentDetail(providerThreadId, subagentId);
      }
      if (providerKind === "omp") {
        return getOmpSubagentDetail(providerThreadId, subagentId, {
          parentThreadActive,
        });
      }
      const detail = await getKimiSubagentDetail(providerThreadId, subagentId, {
        parentThreadActive,
      });
      return { detail, warning: null };
    },

    watchHostThread: async (
      { threadId, providerKind, providerThreadId, ttlMs },
      context,
    ) => {
      hostDisposed = false;
      const gen = bumpGeneration(threadId);
      const isCancelled = () =>
        hostDisposed ||
        context.signal.aborted ||
        context.lifecycle.signal.aborted ||
        watchGenerations.get(threadId) !== gen;

      const rawPaths = await collectWatchPaths(providerKind, providerThreadId);
      if (isCancelled()) return { watching: false };

      const dirs = resolveWatchDirectories(rawPaths);
      if (dirs.length === 0) {
        await clearThreadWatch(threadId);
        return { watching: false };
      }

      const dirKey = dirs.join("\0");
      const effectiveTtl = ttlMs ?? DEFAULT_WATCH_TTL_MS;
      const existing = activeWatches.get(threadId);

      // If already watching the exact same directory set, just refresh the TTL timer
      if (existing && existing.dirKey === dirKey) {
        clearTimeout(existing.timer);
        existing.timer = setTimeout(() => {
          if (watchGenerations.get(threadId) === gen) {
            void clearThreadWatch(threadId);
          }
        }, effectiveTtl);
        existing.timer.unref?.();
        return { watching: true };
      }

      await clearThreadWatch(threadId);
      if (isCancelled()) return { watching: false };

      const subscriptions: ExperimentalHostWatchSubscription[] = [];
      for (const rootPath of dirs) {
        if (isCancelled()) break;
        try {
          const sub = await context.experimental_watch(
            {
              rootPath,
              debounceMs: 300,
              maxWaitMs: 1500,
            },
            async (event) => {
              if (
                hostDisposed ||
                !shouldEmitWatchEvent(providerKind, providerThreadId, event)
              ) {
                return;
              }
              try {
                await context.experimental_emitSignal("changed", { threadId });
              } catch {
                // ignore signal errors during shutdown
              }
            },
          );
          if (isCancelled()) {
            await sub.dispose().catch(() => undefined);
            break;
          }
          subscriptions.push(sub);
        } catch {
          // ignore watch registration failure on individual path
        }
      }

      if (isCancelled() || subscriptions.length === 0) {
        await Promise.allSettled(subscriptions.map((s) => s.dispose()));
        return { watching: false };
      }

      const timer = setTimeout(() => {
        if (watchGenerations.get(threadId) === gen) {
          void clearThreadWatch(threadId);
        }
      }, effectiveTtl);
      timer.unref?.();

      activeWatches.set(threadId, { dirKey, subscriptions, timer });
      return { watching: true };
    },

    unwatchHostThread: async ({ threadId }) => {
      bumpGeneration(threadId);
      const removed = await clearThreadWatch(threadId);
      return { removed };
    },
  },
  dispose: async () => {
    await clearAllWatches();
  },
});
