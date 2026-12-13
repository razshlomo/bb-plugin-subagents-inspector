import {
  closeSync,
  existsSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  LIMITS,
  capList,
  sortChildSubagents,
  sortSubagents,
  truncateChars,
  truncateText,
  type SubagentDetail,
  type SubagentStatus,
  type SubagentStep,
  type SubagentSummary,
  type SubagentTokens,
  type SubagentToolCall,
} from "../types.js";

/**
 * omp (oh-my-pi) session layout:
 *
 *   <sessions>/<cwd-slug>/<iso>_<uuid>.jsonl          parent session (bb providerThreadId = uuid)
 *   <sessions>/<cwd-slug>/<iso>_<uuid>/A.jsonl        subagent "A" spawned by the `task` tool
 *   <sessions>/<cwd-slug>/<iso>_<uuid>/A.md           A's final output
 *   <sessions>/<cwd-slug>/<iso>_<uuid>/A/A.B.jsonl    subagent "A.B" spawned by A
 *
 * A subagent id is its full dotted file basename, so it encodes its own path.
 * Live status comes from the spawning transcript's `task` progress records
 * (tool results and async `job_result` entries), which also capture aborts the
 * child transcript cannot express.
 */

export interface OmpAdapterOptions {
  sessionsRoot?: string;
  parentThreadActive?: boolean;
  nowMs?: number;
}

export interface OmpListResult {
  summaries: SubagentSummary[];
  truncated: boolean;
  watchPaths: string[];
  warning: string | null;
}

export interface OmpDetailResult {
  detail: SubagentDetail | null;
  warning: string | null;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const SEGMENT = "[A-Za-z0-9][A-Za-z0-9_-]{0,127}";
const SUBAGENT_ID_RE = new RegExp(`^${SEGMENT}(?:\\.${SEGMENT}){0,${LIMITS.maxNestingDepth - 1}}$`, "u");
/** Without a session_exit, a transcript idle this long is no longer considered live. */
const STALE_RUNNING_MS = 10 * 60_000;
const MAX_LOCATION_CACHE = 256;
// Summary entries hold no steps, so a few thousand stay small.
const MAX_TRANSCRIPT_CACHE = 4096;
const MAX_INDEX_CACHE = 4096;
/** A JSONL line whose `message.role` (near the start of the line) is a tool result. */
const TOOL_RESULT_HEAD_CHARS = 400;

export function resolveOmpSessionsRoot(override?: string): string {
  if (override) return override;
  const sessionDir = process.env["PI_CODING_AGENT_SESSION_DIR"]?.trim();
  if (sessionDir) return sessionDir;
  const agentDir = process.env["PI_CODING_AGENT_DIR"]?.trim();
  if (agentDir) return join(agentDir, "sessions");
  return join(homedir(), ".omp", "agent", "sessions");
}

export function isValidOmpSubagentId(id: string): boolean {
  return SUBAGENT_ID_RE.test(id) && !id.split(".").some((s) => s.startsWith("__"));
}

// ---------------------------------------------------------------------------
// small value helpers

type Rec = Record<string, unknown>;

function asRecord(v: unknown): Rec | null {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Rec) : null;
}

function asStr(v: unknown): string | null {
  return typeof v === "string" && v.trim() !== "" ? v : null;
}

function asNum(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function toMs(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string") {
    const ms = Date.parse(v);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

function msToIso(ms: number | null): string | null {
  return ms === null ? null : new Date(ms).toISOString();
}

function lruSet<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > max) {
    const oldest = map.keys().next();
    if (oldest.done) break;
    map.delete(oldest.value);
  }
}

// ---------------------------------------------------------------------------
// session location

interface SessionLocation {
  /** Parent transcript: `<slug>/<iso>_<uuid>.jsonl`. */
  sessionFile: string;
  /** Directory holding top-level subagent transcripts. */
  sessionDir: string;
  /** Directory holding the parent transcript (watched for changes). */
  projectDir: string;
}

const locationCache = new Map<string, SessionLocation>();

/** omp names session files after the UUIDv7 creation time, e.g. `2026-12-13T15-51-33-636Z_<uuid>`. */
function sessionBasenameFromUuid(uuid: string): string | null {
  if (uuid[14] !== "7") return null;
  const ms = Number.parseInt(uuid.replace(/-/gu, "").slice(0, 12), 16);
  if (!Number.isFinite(ms)) return null;
  const iso = new Date(ms).toISOString().replace(/[:.]/gu, "-");
  return `${iso}_${uuid}`;
}

function safeReaddir(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function locateSession(root: string, uuid: string): SessionLocation | null {
  if (!UUID_RE.test(uuid)) return null;
  const cacheKey = `${root}\0${uuid}`;
  const cached = locationCache.get(cacheKey);
  if (cached && existsSync(cached.sessionFile)) return cached;

  const projectDirs = safeReaddir(root);
  const derived = sessionBasenameFromUuid(uuid.toLowerCase());
  let found: SessionLocation | null = null;
  if (derived) {
    for (const slug of projectDirs) {
      const projectDir = join(root, slug);
      const sessionFile = join(projectDir, `${derived}.jsonl`);
      if (existsSync(sessionFile)) {
        found = { sessionFile, sessionDir: join(projectDir, derived), projectDir };
        break;
      }
    }
  }
  if (!found) {
    // Non-v7 ids or renamed files: fall back to a suffix scan.
    const suffix = `_${uuid}.jsonl`;
    outer: for (const slug of projectDirs) {
      const projectDir = join(root, slug);
      for (const name of safeReaddir(projectDir)) {
        if (name.endsWith(suffix) && !name.startsWith(".")) {
          const base = name.slice(0, -".jsonl".length);
          found = {
            sessionFile: join(projectDir, name),
            sessionDir: join(projectDir, base),
            projectDir,
          };
          break outer;
        }
      }
    }
  }
  if (found) lruSet(locationCache, cacheKey, found, MAX_LOCATION_CACHE);
  return found;
}

/** `A.B.C` → `<sessionDir>/A/A.B/A.B.C.jsonl` */
function transcriptPathFor(sessionDir: string, id: string): string {
  const segments = id.split(".");
  const dirs: string[] = [];
  for (let i = 1; i < segments.length; i++) dirs.push(segments.slice(0, i).join("."));
  return join(sessionDir, ...dirs, `${id}.jsonl`);
}

/** Directory holding the children of `id` (`null` = the parent session). */
function childDirFor(sessionDir: string, id: string | null): string {
  if (id === null) return sessionDir;
  const segments = id.split(".");
  const dirs: string[] = [];
  for (let i = 1; i <= segments.length; i++) dirs.push(segments.slice(0, i).join("."));
  return join(sessionDir, ...dirs);
}

function depthOf(id: string): number {
  return id.split(".").length;
}

function parentIdOf(id: string): string | null {
  const dot = id.lastIndexOf(".");
  return dot === -1 ? null : id.slice(0, dot);
}

// ---------------------------------------------------------------------------
// task progress index (status of children, read from the spawning transcript)

interface TaskProgress {
  status: string;
  agent: string | null;
  task: string | null;
  tokens: number | null;
  durationMs: number | null;
  toolCount: number | null;
  requests: number | null;
  model: string | null;
}

interface ProgressIndex {
  size: number;
  offset: number;
  byId: Map<string, TaskProgress>;
}

const indexCache = new Map<string, ProgressIndex>();

function readRange(file: string, start: number, end: number): Buffer {
  const length = end - start;
  const buf = Buffer.alloc(length);
  const fd = openSync(file, "r");
  try {
    let read = 0;
    while (read < length) {
      const n = readSync(fd, buf, read, length - read, start + read);
      if (n === 0) break;
      read += n;
    }
    return read === length ? buf : buf.subarray(0, read);
  } finally {
    closeSync(fd);
  }
}

function applyProgressRecord(byId: Map<string, TaskProgress>, entry: Rec): void {
  let details: Rec | null = null;
  if (entry["type"] === "message") {
    const msg = asRecord(entry["message"]);
    if (msg?.["role"] !== "toolResult" || msg["toolName"] !== "task") return;
    details = asRecord(msg["details"]);
  } else if (entry["type"] === "custom" && entry["customType"] === "job_result") {
    const data = asRecord(entry["data"]);
    if (data?.["toolName"] !== "task") return;
    details = asRecord(asRecord(data["result"])?.["details"]);
  }
  const progress = details?.["progress"];
  if (!Array.isArray(progress)) return;
  for (const raw of progress) {
    const p = asRecord(raw);
    const id = asStr(p?.["id"]);
    const status = asStr(p?.["status"]);
    if (!p || !id || !status) continue;
    const prev = byId.get(id);
    byId.set(id, {
      status,
      agent: asStr(p["agent"]) ?? prev?.agent ?? null,
      task: asStr(p["assignment"]) ?? asStr(p["task"]) ?? prev?.task ?? null,
      tokens: asNum(p["tokens"]) ?? prev?.tokens ?? null,
      durationMs: asNum(p["durationMs"]) ?? prev?.durationMs ?? null,
      toolCount: asNum(p["toolCount"]) ?? prev?.toolCount ?? null,
      requests: asNum(p["requests"]) ?? prev?.requests ?? null,
      model: asStr(p["resolvedModel"]) ?? prev?.model ?? null,
    });
  }
}

/** Incrementally indexes `task` progress; omp appends to transcripts, so only new bytes are read. */
function loadProgressIndex(file: string): Map<string, TaskProgress> {
  let size: number;
  try {
    size = statSync(file).size;
  } catch {
    indexCache.delete(file);
    return new Map();
  }
  let idx = indexCache.get(file);
  if (!idx || size < idx.offset) {
    idx = { size: 0, offset: 0, byId: new Map() };
  }
  if (size > idx.offset) {
    const chunk = readRange(file, idx.offset, size);
    const lastNewline = chunk.lastIndexOf(0x0a);
    if (lastNewline !== -1) {
      const text = chunk.subarray(0, lastNewline).toString("utf8");
      for (const line of text.split("\n")) {
        // Cheap prefilter: only task tool records matter here.
        if (!line.includes('"toolName":"task"')) continue;
        try {
          const entry = asRecord(JSON.parse(line));
          if (entry) applyProgressRecord(idx.byId, entry);
        } catch {
          // partial or foreign line
        }
      }
      idx.offset += lastNewline + 1;
    }
  }
  idx.size = size;
  lruSet(indexCache, file, idx, MAX_INDEX_CACHE);
  return idx.byId;
}

// ---------------------------------------------------------------------------
// subagent transcript parsing

interface ParsedTranscript {
  isSubagent: boolean;
  agent: string | null;
  model: string | null;
  prompt: string | null;
  startedMs: number | null;
  lastEventMs: number | null;
  exited: boolean;
  lastStopReason: string | null;
  /** Populated only by a detail parse. */
  steps: SubagentStep[];
  stepCount: number;
  toolCallCount: number;
  tokens: SubagentTokens | null;
  lastText: string | null;
  latestActivity: string | null;
  truncated: boolean;
}

const transcriptCache = new Map<string, { size: number; mtimeMs: number; parsed: ParsedTranscript }>();

function joinText(content: unknown, type: string, field: string): string | null {
  if (!Array.isArray(content)) return null;
  const parts: string[] = [];
  for (const raw of content) {
    const c = asRecord(raw);
    if (c?.["type"] === type) {
      const t = asStr(c[field]);
      if (t) parts.push(t.trim());
    }
  }
  return parts.length > 0 ? parts.join("\n\n") : null;
}

function firstLine(text: string): string {
  const line = text.split(/\r?\n/u).find((l) => l.trim() !== "") ?? "";
  return line.trim();
}

export function summarizeOmpToolArgs(name: string, args: unknown): string {
  const a = asRecord(args);
  if (!a) return "";
  let out: string | null = null;
  if (name === "task" && Array.isArray(a["tasks"])) {
    const names = a["tasks"]
      .map((t) => asStr(asRecord(t)?.["name"]) ?? asStr(asRecord(t)?.["id"]))
      .filter((n): n is string => n !== null);
    out = names.length > 0 ? names.join(", ") : null;
  } else if (name === "grep") {
    const pattern = asStr(a["pattern"]);
    const path = asStr(a["path"]);
    out = pattern ? (path ? `${pattern} in ${path}` : pattern) : null;
  } else if (name === "edit") {
    const input = asStr(a["input"]);
    const open = input ? /^@@:open\s+(.+)$/mu.exec(input)?.[1] : undefined;
    out = open?.trim() ?? null;
  } else if (name === "eval") {
    const code = asStr(a["code"]);
    out = asStr(a["title"]) ?? (code ? firstLine(code) : null);
  }
  if (!out) {
    for (const key of ["command", "path", "pattern", "query", "url", "file", "op", "action", "code", "input"]) {
      const v = asStr(a[key]);
      if (v) {
        out = firstLine(v);
        break;
      }
    }
  }
  if (!out) {
    out = Object.entries(a)
      .filter(([, v]) => typeof v === "string" || typeof v === "number" || typeof v === "boolean")
      .slice(0, 3)
      .map(([k, v]) => `${k}=${String(v)}`)
      .join(", ");
  }
  return truncateChars(out, LIMITS.maxToolSummaryChars).value;
}

/**
 * Summary parses (lists) skip tool-result lines, which carry most of a
 * transcript's bytes, and are cached by size+mtime. Detail parses build every
 * step and are not cached: they run for the one subagent being viewed.
 */
function parseTranscript(file: string, detail: boolean): ParsedTranscript | null {
  let st: { size: number; mtimeMs: number };
  try {
    st = statSync(file);
  } catch {
    transcriptCache.delete(file);
    return null;
  }
  if (!detail) {
    const cached = transcriptCache.get(file);
    if (cached && cached.size === st.size && cached.mtimeMs === st.mtimeMs) {
      return cached.parsed;
    }
  }

  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return null;
  }

  const parsed: ParsedTranscript = {
    isSubagent: false,
    agent: null,
    model: null,
    prompt: null,
    startedMs: null,
    lastEventMs: null,
    exited: false,
    lastStopReason: null,
    steps: [],
    stepCount: 0,
    toolCallCount: 0,
    tokens: null,
    lastText: null,
    latestActivity: null,
    truncated: false,
  };
  const toolCalls = new Map<string, SubagentToolCall & { startedMs: number | null }>();
  const stepOfCall = new Map<string, SubagentStep>();
  let turnIndex = 0;
  let input = 0;
  let output = 0;
  let cacheRead = 0;
  let sawUsage = false;

  for (const line of text.split("\n")) {
    if (line === "") continue;
    if (!detail) {
      const head = line.slice(0, TOOL_RESULT_HEAD_CHARS);
      if (head.includes('"role":"toolResult"')) continue;
      if (head.startsWith('{"type":"custom"') && !head.includes('"customType":"session_exit"')) continue;
    }
    let entry: Rec | null;
    try {
      entry = asRecord(JSON.parse(line));
    } catch {
      continue;
    }
    if (!entry) continue;
    const type = entry["type"];
    const entryMs = toMs(entry["timestamp"]);
    if (entryMs !== null) parsed.lastEventMs = Math.max(parsed.lastEventMs ?? 0, entryMs);

    if (type === "session") {
      if (asStr(entry["parentSession"]) || entry["forkTrigger"] === "task") parsed.isSubagent = true;
      parsed.startedMs ??= entryMs;
      continue;
    }
    if (type === "session_init") {
      parsed.isSubagent = true;
      parsed.agent = asStr(entry["agent"]);
      parsed.model = asStr(entry["resolvedModel"]) ?? parsed.model;
      const task = asStr(entry["task"]);
      const context = asStr(entry["context"]);
      if (task || context) {
        const prompt = task && context
          ? `${task.trim()}\n\n---\n\n## Shared context\n\n${context.trim()}`
          : (task ?? context)!.trim();
        const b = truncateText(prompt, LIMITS.maxPromptOrOutputBytes);
        parsed.prompt = b.value;
        if (b.truncated) parsed.truncated = true;
      }
      continue;
    }
    if (type === "custom") {
      const customType = entry["customType"];
      const data = asRecord(entry["data"]);
      if (customType === "session_exit") {
        parsed.exited = true;
      } else if (customType === "tool_execution_start" && data) {
        const id = asStr(data["toolCallId"]);
        const tc = id ? toolCalls.get(id) : undefined;
        if (tc) tc.startedMs = toMs(data["startedAt"]) ?? entryMs;
      }
      continue;
    }
    if (type !== "message") continue;

    const msg = asRecord(entry["message"]);
    if (!msg) continue;
    const role = msg["role"];

    if (role === "user") {
      turnIndex += 1;
      continue;
    }

    if (role === "assistant") {
      if (turnIndex === 0) turnIndex = 1;
      const usage = asRecord(msg["usage"]);
      if (usage) {
        sawUsage = true;
        input += (asNum(usage["input"]) ?? 0) + (asNum(usage["cacheWrite"]) ?? 0);
        output += asNum(usage["output"]) ?? 0;
        cacheRead += asNum(usage["cacheRead"]) ?? 0;
      }
      const stopReason = asStr(msg["stopReason"]);
      parsed.lastStopReason = stopReason;
      const provider = asStr(msg["provider"]);
      const modelId = asStr(msg["model"]);
      const stepModel = modelId ? (provider ? `${provider}/${modelId}` : modelId) : null;
      if (!parsed.model && stepModel) parsed.model = stepModel;

      const content = msg["content"];
      const thinking = joinText(content, "thinking", "thinking");
      const stepText = joinText(content, "text", "text");
      const step: SubagentStep = {
        index: parsed.stepCount,
        turnIndex,
        timestamp: msToIso(toMs(msg["timestamp"]) ?? entryMs),
        status: stopReason === "error" || stopReason === "aborted" ? "failed" : "completed",
        model: stepModel,
        thinking: null,
        text: null,
        toolCalls: [],
      };
      if (thinking) {
        const b = truncateText(thinking, LIMITS.maxThinkingBytes);
        step.thinking = b.value;
        if (b.truncated) parsed.truncated = true;
        parsed.latestActivity = "Thinking…";
      }
      if (stepText) {
        const b = truncateText(stepText, LIMITS.maxPromptOrOutputBytes);
        step.text = b.value;
        if (b.truncated) parsed.truncated = true;
        parsed.lastText = step.text;
        parsed.latestActivity = "Responding…";
      }
      if (Array.isArray(content)) {
        for (const raw of content) {
          const c = asRecord(raw);
          if (c?.["type"] !== "toolCall") continue;
          const id = asStr(c["id"]) ?? `tc-${parsed.toolCallCount + 1}`;
          const name = asStr(c["name"]) ?? "tool";
          const summary = summarizeOmpToolArgs(name, c["arguments"]);
          const tc = {
            id,
            name,
            summary,
            status: "running" as const,
            durationMs: null,
            outputPreview: null,
            startedMs: null,
          };
          toolCalls.set(id, tc);
          stepOfCall.set(id, step);
          step.toolCalls.push(tc);
          step.status = "running";
          parsed.toolCallCount += 1;
          parsed.latestActivity = summary ? `${name} ${summary}` : name;
        }
      }
      parsed.stepCount += 1;
      if (detail) parsed.steps.push(step);
      continue;
    }

    if (role === "toolResult") {
      const id = asStr(msg["toolCallId"]);
      const tc = id ? toolCalls.get(id) : undefined;
      if (!tc || !id) continue;
      tc.status = msg["isError"] === true ? "failed" : "completed";
      const wall = asNum(asRecord(msg["details"])?.["wallTimeMs"]);
      const endMs = toMs(msg["timestamp"]) ?? entryMs;
      tc.durationMs =
        wall !== null
          ? Math.max(0, Math.round(wall))
          : tc.startedMs !== null && endMs !== null && endMs >= tc.startedMs
            ? Math.round(endMs - tc.startedMs)
            : null;
      const out = joinText(msg["content"], "text", "text");
      if (out) {
        const b = truncateText(out, LIMITS.maxToolOutputBytes);
        tc.outputPreview = b.value;
        if (b.truncated) parsed.truncated = true;
      }
      const step = stepOfCall.get(id);
      if (step && step.toolCalls.every((t) => t.status !== "running")) {
        step.status = step.toolCalls.some((t) => t.status === "failed") ? "failed" : "completed";
      }
    }
  }

  // Strip internal bookkeeping before the value leaves the adapter.
  for (const step of parsed.steps) {
    step.toolCalls = step.toolCalls.map(({ id, name, summary, status, durationMs, outputPreview }) => ({
      id,
      name,
      summary,
      status,
      durationMs,
      outputPreview,
    }));
  }
  if (sawUsage) parsed.tokens = { input, output, cacheRead };

  if (!detail) lruSet(transcriptCache, file, { size: st.size, mtimeMs: st.mtimeMs, parsed }, MAX_TRANSCRIPT_CACHE);
  return parsed;
}

// ---------------------------------------------------------------------------
// summaries

const FAILED_PROGRESS: Record<string, true> = { failed: true, error: true, aborted: true, cancelled: true };
const LIVE_PROGRESS: Record<string, true> = { pending: true, running: true };

function resolveStatus(
  progress: TaskProgress | undefined,
  transcript: ParsedTranscript | null,
  mtimeMs: number | null,
  opts: OmpAdapterOptions,
): { status: SubagentStatus; label: string | null } {
  if (progress) {
    if (progress.status === "completed") return { status: "completed", label: "Completed" };
    if (FAILED_PROGRESS[progress.status]) {
      const label = progress.status === "aborted" || progress.status === "cancelled" ? "Aborted" : "Failed";
      return { status: "failed", label };
    }
  }
  if (transcript?.exited) {
    if (transcript.lastStopReason === "error") return { status: "failed", label: "Failed" };
    if (transcript.lastStopReason === "aborted") return { status: "failed", label: "Aborted" };
    return { status: "completed", label: "Completed" };
  }
  const now = opts.nowMs ?? Date.now();
  const fresh = mtimeMs !== null && now - mtimeMs < STALE_RUNNING_MS;
  if (opts.parentThreadActive || fresh) {
    if (!transcript && progress && LIVE_PROGRESS[progress.status]) {
      return { status: "running", label: "Queued…" };
    }
    return { status: "running", label: null };
  }
  return { status: "unknown", label: "Stopped" };
}

interface NodeState {
  file: string;
  mtimeMs: number | null;
  transcript: ParsedTranscript | null;
  progress: TaskProgress | undefined;
  status: SubagentStatus;
  label: string | null;
}

/** Transcript + spawning-progress view of one subagent; `null` when neither exists. */
function readNodeState(
  loc: SessionLocation,
  id: string,
  parentIndex: Map<string, TaskProgress>,
  opts: OmpAdapterOptions,
  detail: boolean,
): NodeState | null {
  const file = transcriptPathFor(loc.sessionDir, id);
  let mtimeMs: number | null = null;
  try {
    mtimeMs = statSync(file).mtimeMs;
  } catch {
    mtimeMs = null;
  }
  const transcript = mtimeMs === null ? null : parseTranscript(file, detail);
  const progress = parentIndex.get(id);
  if (transcript && !transcript.isSubagent) return null;
  if (!transcript && !progress) return null;
  return { file, mtimeMs, transcript, progress, ...resolveStatus(progress, transcript, mtimeMs, opts) };
}

interface NodeScan {
  summary: SubagentSummary;
  transcript: ParsedTranscript | null;
  childIds: string[];
}

/** Ids of direct children of `parentId`, from files on disk and from task progress. */
function listChildIds(sessionDir: string, parentId: string | null, index: Map<string, TaskProgress>): string[] {
  const ids = new Set<string>();
  const dir = childDirFor(sessionDir, parentId);
  const prefix = parentId === null ? "" : `${parentId}.`;
  for (const name of safeReaddir(dir)) {
    if (!name.endsWith(".jsonl") || name.startsWith(".")) continue;
    const id = name.slice(0, -".jsonl".length);
    // `changes.jsonl` is omp's file-change log, not a subagent transcript.
    if (id === "changes" || !id.startsWith(prefix)) continue;
    if (id.slice(prefix.length).includes(".")) continue;
    if (isValidOmpSubagentId(id)) ids.add(id);
  }
  for (const id of index.keys()) {
    if (parentIdOf(id) === parentId && isValidOmpSubagentId(id)) ids.add(id);
  }
  return [...ids];
}

function scanNode(
  loc: SessionLocation,
  id: string,
  parentIndex: Map<string, TaskProgress>,
  opts: OmpAdapterOptions,
  detail = false,
): NodeScan | null {
  const node = readNodeState(loc, id, parentIndex, opts, detail);
  if (!node) return null;
  const { file, mtimeMs, transcript, progress, status, label } = node;

  const canNest = depthOf(id) < LIMITS.maxNestingDepth;
  const childIndex = transcript && canNest ? loadProgressIndex(file) : new Map<string, TaskProgress>();
  const childIds = canNest ? listChildIds(loc.sessionDir, id, childIndex) : [];
  let runningChildCount = 0;
  for (const childId of childIds) {
    // Older omp builds only record `pending` progress, so resolve each child fully.
    if (readNodeState(loc, childId, childIndex, opts, false)?.status === "running") runningChildCount += 1;
  }

  const startedMs = transcript?.startedMs ?? null;
  // Older omp builds record 0 for durationMs.
  const progressDuration = progress?.durationMs ? progress.durationMs : null;
  let finishedMs: number | null = null;
  if (status !== "running") {
    finishedMs =
      startedMs !== null && progressDuration !== null
        ? startedMs + progressDuration
        : (transcript?.lastEventMs ?? mtimeMs);
  }
  const durationMs =
    progressDuration !== null && status !== "running"
      ? Math.round(progressDuration)
      : startedMs !== null && finishedMs !== null && finishedMs >= startedMs
        ? Math.round(finishedMs - startedMs)
        : null;

  const name = id.slice(id.lastIndexOf(".") + 1);
  const activity =
    label ?? (transcript?.latestActivity ? truncateChars(transcript.latestActivity, 160).value : "Running…");

  return {
    summary: {
      id,
      parentId: parentIdOf(id),
      source: "omp",
      kind: "subagent",
      title: truncateChars(name, 200).value,
      subagentType: transcript?.agent ?? progress?.agent ?? null,
      model: transcript?.model ?? progress?.model ?? null,
      status,
      startedAt: msToIso(startedMs),
      finishedAt: msToIso(finishedMs),
      durationMs,
      stepCount: transcript?.stepCount ?? progress?.requests ?? 0,
      toolCallCount: transcript?.toolCallCount ?? progress?.toolCount ?? 0,
      childCount: childIds.length,
      runningChildCount,
      latestActivity: activity,
      tokens:
        transcript?.tokens ??
        (progress?.tokens != null ? { input: progress.tokens, output: null, cacheRead: null } : null),
    },
    transcript,
    childIds,
  };
}

function readFinalOutput(loc: SessionLocation, id: string, transcript: ParsedTranscript | null): {
  value: string | null;
  truncated: boolean;
} {
  const mdPath = transcriptPathFor(loc.sessionDir, id).replace(/\.jsonl$/u, ".md");
  let text: string | null = null;
  try {
    text = asStr(readFileSync(mdPath, "utf8"));
  } catch {
    text = null;
  }
  text ??= transcript?.lastText ?? null;
  if (!text) return { value: null, truncated: false };
  const b = truncateText(text.trim(), LIMITS.maxPromptOrOutputBytes);
  return { value: b.value, truncated: b.truncated };
}

// ---------------------------------------------------------------------------
// public API

export async function listOmpSubagents(
  providerThreadId: string,
  opts: OmpAdapterOptions = {},
): Promise<OmpListResult> {
  const root = resolveOmpSessionsRoot(opts.sessionsRoot);
  const loc = locateSession(root, providerThreadId);
  if (!loc) return { summaries: [], truncated: false, watchPaths: [], warning: null };
  // The watcher may not be recursive: watch every directory that holds transcripts.
  const watchPaths = [loc.projectDir];
  if (existsSync(loc.sessionDir)) watchPaths.push(loc.sessionDir);
  try {
    const rootIndex = loadProgressIndex(loc.sessionFile);
    const summaries: SubagentSummary[] = [];
    for (const id of listChildIds(loc.sessionDir, null, rootIndex)) {
      const node = scanNode(loc, id, rootIndex, opts);
      if (!node) continue;
      summaries.push(node.summary);
      const pending = node.childIds.length > 0 ? [id] : [];
      while (pending.length > 0) {
        const parent = pending.pop()!;
        watchPaths.push(childDirFor(loc.sessionDir, parent));
        for (const name of safeReaddir(childDirFor(loc.sessionDir, parent))) {
          const childId = name.slice(0, -".jsonl".length);
          if (name.endsWith(".jsonl") && isValidOmpSubagentId(childId) && existsSync(childDirFor(loc.sessionDir, childId))) {
            pending.push(childId);
          }
        }
      }
    }
    const capped = capList(sortSubagents(summaries), LIMITS.maxTopLevel, false);
    return { summaries: capped.items, truncated: capped.truncated, watchPaths, warning: null };
  } catch (err) {
    return {
      summaries: [],
      truncated: false,
      watchPaths,
      warning: `Could not read omp session: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export async function getOmpSubagentDetail(
  providerThreadId: string,
  subagentId: string,
  opts: OmpAdapterOptions = {},
): Promise<OmpDetailResult> {
  if (!isValidOmpSubagentId(subagentId)) return { detail: null, warning: null };
  const root = resolveOmpSessionsRoot(opts.sessionsRoot);
  const loc = locateSession(root, providerThreadId);
  if (!loc) return { detail: null, warning: null };
  try {
    const parentId = parentIdOf(subagentId);
    const parentIndex = loadProgressIndex(
      parentId === null ? loc.sessionFile : transcriptPathFor(loc.sessionDir, parentId),
    );
    const node = scanNode(loc, subagentId, parentIndex, opts, true);
    if (!node) return { detail: null, warning: null };

    const children: SubagentSummary[] = [];
    if (node.childIds.length > 0) {
      const ownIndex = loadProgressIndex(transcriptPathFor(loc.sessionDir, subagentId));
      for (const childId of node.childIds) {
        const child = scanNode(loc, childId, ownIndex, opts);
        if (child) children.push(child.summary);
      }
    }
    const progress = parentIndex.get(subagentId);
    let prompt = node.transcript?.prompt ?? null;
    let promptTruncated = false;
    if (!prompt && progress?.task) {
      const b = truncateText(progress.task, LIMITS.maxPromptOrOutputBytes);
      prompt = b.value;
      promptTruncated = b.truncated;
    }
    const finalOutput =
      node.summary.status === "running" ? { value: null, truncated: false } : readFinalOutput(loc, subagentId, node.transcript);
    const steps = capList(node.transcript?.steps ?? [], LIMITS.maxSteps, true);
    const cappedChildren = capList(sortChildSubagents(children), LIMITS.maxChildren, false);

    return {
      detail: {
        summary: node.summary,
        prompt,
        finalOutput: finalOutput.value,
        steps: steps.items,
        children: cappedChildren.items,
        truncated:
          (node.transcript?.truncated ?? false) ||
          promptTruncated ||
          finalOutput.truncated ||
          steps.truncated ||
          cappedChildren.truncated,
      },
      warning: null,
    };
  } catch (err) {
    return {
      detail: null,
      warning: `Could not read omp subagent: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/** True when a watcher change touches this session's transcripts or final outputs. */
export function isOmpSessionChange(path: string, providerThreadId: string): boolean {
  if (!path.includes(providerThreadId)) return false;
  if (!path.endsWith(".jsonl") && !path.endsWith(".md")) return false;
  // Session-private artifacts and blobs, and omp's file-change log.
  return !/[\\/](?:local|blobs)[\\/]|[\\/]changes\.jsonl$/u.test(path);
}
