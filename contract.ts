import {
  defineRpcContract,
  type ExperimentalHostSignals,
} from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  subagentDetailResultSchema,
  subagentDetailSchema,
  subagentSummarySchema,
  subagentsListResultSchema,
} from "./src/types.js";

export const hostProviderKindSchema = z.enum(["agy", "opencode", "kimi-code", "omp"]);
export type HostProviderKind = z.infer<typeof hostProviderKindSchema>;

/** bb provider ids whose subagents live in host-side files, by adapter. */
const HOST_KIND_BY_PROVIDER: Readonly<Record<string, HostProviderKind>> = {
  agy: "agy",
  "acp-antigravity": "agy",
  antigravity: "agy",
  "acp-opencode": "opencode",
  opencode: "opencode",
  "acp-kimi-code": "kimi-code",
  "kimi-code": "kimi-code",
  "acp-omp": "omp",
  omp: "omp",
};

export function hostKindForProvider(providerId: string | null): HostProviderKind | null {
  return providerId !== null && Object.hasOwn(HOST_KIND_BY_PROVIDER, providerId)
    ? HOST_KIND_BY_PROVIDER[providerId]!
    : null;
}

export const runningSubagentsRowSchema = z
  .object({
    running: z.number().int().nonnegative(),
    /** Titles of the running subagents, for the badge tooltip. */
    titles: z.array(z.string()),
  })
  .strict();
export type RunningSubagentsRow = z.infer<typeof runningSubagentsRowSchema>;

export const hostListOutputSchema = z
  .object({
    summaries: z.array(subagentSummarySchema),
    truncated: z.boolean(),
    warning: z.string().nullable(),
  })
  .strict();

export const hostDetailOutputSchema = z
  .object({
    detail: subagentDetailSchema.nullable(),
    warning: z.string().nullable(),
  })
  .strict();

export const hostContract = defineRpcContract({
  listHostSubagents: {
    input: z
      .object({
        providerKind: hostProviderKindSchema,
        providerThreadId: z.string().min(1),
        parentThreadActive: z.boolean().optional(),
      })
      .strict(),
    output: hostListOutputSchema,
    experimental_retryable: true,
  },
  getHostSubagentDetail: {
    input: z
      .object({
        providerKind: hostProviderKindSchema,
        providerThreadId: z.string().min(1),
        subagentId: z.string().min(1),
        parentThreadActive: z.boolean().optional(),
      })
      .strict(),
    output: hostDetailOutputSchema,
    experimental_retryable: true,
  },
  watchHostThread: {
    input: z
      .object({
        threadId: z.string().min(1),
        providerKind: hostProviderKindSchema,
        providerThreadId: z.string().min(1),
        ttlMs: z.number().int().min(5_000).max(300_000).optional(),
      })
      .strict(),
    output: z.object({ watching: z.boolean() }).strict(),
  },
  unwatchHostThread: {
    input: z
      .object({
        threadId: z.string().min(1),
      })
      .strict(),
    output: z.object({ removed: z.boolean() }).strict(),
  },
});

export const hostSignals = {
  changed: {
    payload: z
      .object({
        threadId: z.string().min(1),
      })
      .strict(),
  },
} satisfies ExperimentalHostSignals;

export const serverRpcContract = defineRpcContract({
  listSubagents: {
    input: z.object({ threadId: z.string().min(1) }).strict(),
    output: subagentsListResultSchema,
    tags: ({ threadId }) => [`subagents:${threadId}`],
  },
  getSubagentDetail: {
    input: z
      .object({
        threadId: z.string().min(1),
        subagentId: z.string().min(1),
      })
      .strict(),
    output: subagentDetailResultSchema,
    tags: ({ threadId, subagentId }) => [
      `subagents:${threadId}`,
      `subagent:${threadId}:${subagentId}`,
    ],
  },
  setThreadWatch: {
    input: z
      .object({
        threadId: z.string().min(1),
        active: z.boolean(),
        viewerId: z.string().min(1).optional(),
      })
      .strict(),
    output: z.object({ ok: z.boolean() }).strict(),
  },
  /** Sidebar badge: running top-level subagents per thread id. */
  runningSubagents: {
    input: z.object({ keys: z.array(z.string().min(1)).max(1000) }).strict(),
    output: z.record(z.string(), runningSubagentsRowSchema),
    keyTags: (key) => [`subagents:${key}`],
  },
});

export type HostContract = typeof hostContract;
export type ServerRpcContract = typeof serverRpcContract;
