import { z } from "zod";

export const LIMITS = {
  maxTopLevel: 100,
  maxChildren: 200,
  maxSteps: 200,
  maxThinkingBytes: 16 * 1024,
  maxPromptOrOutputBytes: 32 * 1024,
  maxToolSummaryChars: 512,
  maxToolOutputBytes: 4 * 1024,
  maxNestingDepth: 3,
} as const;

export const subagentStatusSchema = z.enum([
  "running",
  "completed",
  "failed",
  "unknown",
]);
export type SubagentStatus = z.infer<typeof subagentStatusSchema>;

export const subagentSourceSchema = z.enum([
  "bb-events",
  "agy",
  "opencode",
  "kimi-code",
  "omp",
]);
export type SubagentSource = z.infer<typeof subagentSourceSchema>;

export const subagentKindSchema = z.enum(["subagent", "workflow"]);
export type SubagentKind = z.infer<typeof subagentKindSchema>;

export const subagentTokensSchema = z
  .object({
    input: z.number().int().nonnegative().nullable(),
    output: z.number().int().nonnegative().nullable(),
    cacheRead: z.number().int().nonnegative().nullable(),
  })
  .strict();
export type SubagentTokens = z.infer<typeof subagentTokensSchema>;

export const subagentSummarySchema = z
  .object({
    id: z.string().min(1),
    parentId: z.string().min(1).nullable(),
    source: subagentSourceSchema,
    kind: subagentKindSchema,
    title: z.string(),
    subagentType: z.string().nullable(),
    model: z.string().nullable(),
    status: subagentStatusSchema,
    startedAt: z.string().nullable(),
    finishedAt: z.string().nullable(),
    durationMs: z.number().int().nonnegative().nullable(),
    stepCount: z.number().int().nonnegative(),
    toolCallCount: z.number().int().nonnegative(),
    childCount: z.number().int().nonnegative(),
    runningChildCount: z.number().int().nonnegative(),
    latestActivity: z.string().nullable(),
    tokens: subagentTokensSchema.nullable(),
  })
  .strict();
export type SubagentSummary = z.infer<typeof subagentSummarySchema>;

export const subagentToolCallStatusSchema = z.enum([
  "running",
  "completed",
  "failed",
]);
export type SubagentToolCallStatus = z.infer<typeof subagentToolCallStatusSchema>;

export const subagentToolCallSchema = z
  .object({
    id: z.string().min(1),
    name: z.string(),
    summary: z.string(),
    status: subagentToolCallStatusSchema,
    durationMs: z.number().int().nonnegative().nullable(),
    outputPreview: z.string().nullable(),
  })
  .strict();
export type SubagentToolCall = z.infer<typeof subagentToolCallSchema>;

export const subagentStepSchema = z
  .object({
    index: z.number().int().nonnegative(),
    turnIndex: z.number().int().positive(),
    timestamp: z.string().nullable(),
    status: subagentToolCallStatusSchema,
    model: z.string().nullable(),
    thinking: z.string().nullable(),
    text: z.string().nullable(),
    toolCalls: z.array(subagentToolCallSchema),
  })
  .strict();
export type SubagentStep = z.infer<typeof subagentStepSchema>;

export const subagentDetailSchema = z
  .object({
    summary: subagentSummarySchema,
    prompt: z.string().nullable(),
    finalOutput: z.string().nullable(),
    steps: z.array(subagentStepSchema),
    children: z.array(subagentSummarySchema),
    truncated: z.boolean(),
  })
  .strict();
export type SubagentDetail = z.infer<typeof subagentDetailSchema>;

export const subagentsListResultSchema = z
  .object({
    threadId: z.string().min(1),
    providerId: z.string().nullable(),
    subagents: z.array(subagentSummarySchema),
    truncated: z.boolean(),
    hostWarning: z.string().nullable(),
  })
  .strict();
export type SubagentsListResult = z.infer<typeof subagentsListResultSchema>;

export const subagentDetailResultSchema = z
  .object({
    threadId: z.string().min(1),
    detail: subagentDetailSchema.nullable(),
    hostWarning: z.string().nullable(),
  })
  .strict();
export type SubagentDetailResult = z.infer<typeof subagentDetailResultSchema>;

const textEncoder = new TextEncoder();

/**
 * Truncates a string so its UTF-8 encoding does not exceed `maxBytes`,
 * advancing strictly by Unicode code points so surrogate pairs are never split.
 */
export function truncateText(
  text: string,
  maxBytes: number,
): { value: string; truncated: boolean } {
  if (maxBytes <= 0) {
    return { value: "", truncated: text.length > 0 };
  }
  if (textEncoder.encode(text).byteLength <= maxBytes) {
    return { value: text, truncated: false };
  }
  const suffix = "…";
  const suffixBytes = textEncoder.encode(suffix).byteLength;
  const budget = Math.max(0, maxBytes - suffixBytes);
  let used = 0;
  let endIndex = 0;
  for (const ch of text) {
    const chBytes = textEncoder.encode(ch).byteLength;
    if (used + chBytes > budget) break;
    used += chBytes;
    endIndex += ch.length;
  }
  return {
    value: endIndex > 0 ? text.slice(0, endIndex) + suffix : "",
    truncated: true,
  };
}

export function truncateChars(
  text: string,
  maxChars: number,
): { value: string; truncated: boolean } {
  if (text.length <= maxChars) {
    return { value: text, truncated: false };
  }
  if (maxChars <= 1) {
    return { value: text.slice(0, Math.max(0, maxChars)), truncated: true };
  }
  const chars = Array.from(text);
  if (chars.length <= maxChars) {
    return { value: text, truncated: false };
  }
  return { value: chars.slice(0, maxChars - 1).join("") + "…", truncated: true };
}

function timestampMs(iso: string | null): number {
  if (iso === null) return -1;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : -1;
}

export function sortSubagents(items: readonly SubagentSummary[]): SubagentSummary[] {
  return [...items].sort((a, b) => {
    const aRunning = a.status === "running" ? 1 : 0;
    const bRunning = b.status === "running" ? 1 : 0;
    if (aRunning !== bRunning) return bRunning - aRunning;
    const timeDiff = timestampMs(b.startedAt) - timestampMs(a.startedAt);
    if (timeDiff !== 0) return timeDiff;
    return a.id.localeCompare(b.id);
  });
}

export function sortChildSubagents(
  items: readonly SubagentSummary[],
): SubagentSummary[] {
  const rank = (s: SubagentStatus): number => {
    if (s === "running") return 0;
    if (s === "failed") return 1;
    if (s === "completed") return 2;
    return 3;
  };
  return [...items].sort((a, b) => {
    const r = rank(a.status) - rank(b.status);
    if (r !== 0) return r;
    const timeDiff = timestampMs(b.startedAt) - timestampMs(a.startedAt);
    if (timeDiff !== 0) return timeDiff;
    return a.id.localeCompare(b.id);
  });
}

export function capList<T>(
  items: readonly T[],
  max: number,
  keepTail = false,
): { items: T[]; truncated: boolean } {
  if (items.length <= max) {
    return { items: [...items], truncated: false };
  }
  return {
    items: keepTail ? items.slice(items.length - max) : items.slice(0, max),
    truncated: true,
  };
}
