import type { JsonValue } from "@get-bb/plugin-sdk/app";
import type {
  SubagentSource,
  SubagentStatus,
  SubagentTokens,
} from "../types.js";

export interface SubagentTabTarget {
  [key: string]: JsonValue;
  subagentId: string;
}

export function validateSubagentTabTarget(
  value: JsonValue,
): value is SubagentTabTarget {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    typeof (value as Record<string, unknown>).subagentId === "string" &&
    ((value as Record<string, unknown>).subagentId as string).length > 0
  );
}

export const SUBAGENTS_TAB_TARGET_REF = {
  id: "subagents",
  context: { kind: "thread" as const },
  availability: "fixed" as const,
};

export interface TaskPromptTabParams {
  [key: string]: JsonValue;
  subagentId: string;
  title: string;
  section: "prompt" | "output";
}

export function parseTaskPromptTabParams(
  value: JsonValue | null,
): TaskPromptTabParams | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const obj = value as Record<string, unknown>;
  if (typeof obj.subagentId !== "string" || obj.subagentId.length === 0) {
    return null;
  }
  return {
    subagentId: obj.subagentId,
    title: typeof obj.title === "string" ? obj.title : "",
    section: obj.section === "output" ? "output" : "prompt",
  };
}

export const TASK_PROMPT_TAB_REF = {
  id: "task-prompt",
  context: { kind: "thread" as const },
  availability: "action" as const,
};

export function formatDuration(
  durationMs: number | null,
  startedAt?: string | null,
  status?: SubagentStatus,
): string | null {
  let ms = durationMs;
  if (ms === null && status === "running" && startedAt) {
    const start = Date.parse(startedAt);
    if (Number.isFinite(start)) {
      ms = Math.max(0, Date.now() - start);
    }
  }
  if (ms === null || !Number.isFinite(ms)) return null;
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hrs}h ${remMins}m` : `${hrs}h`;
}

export function formatCompactCount(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
  return String(value);
}

export function formatTokensSummary(tokens: SubagentTokens | null): string | null {
  if (!tokens) return null;
  const total =
    (tokens.input ?? 0) + (tokens.output ?? 0);
  if (total <= 0) return null;
  return `${formatCompactCount(total)} tok`;
}

export function formatSourceLabel(source: SubagentSource): string {
  switch (source) {
    case "agy":
      return "Antigravity";
    case "opencode":
      return "OpenCode";
    case "kimi-code":
      return "Kimi Code";
    case "omp":
      return "omp";
    case "bb-events":
      return "Native";
  }
}

export function formatStatusLabel(status: SubagentStatus): string {
  switch (status) {
    case "running":
      return "Running";
    case "completed":
      return "Done";
    case "failed":
      return "Failed";
    case "unknown":
      return "Unknown";
  }
}
