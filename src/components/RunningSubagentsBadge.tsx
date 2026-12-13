import { useEffect } from "react";
import {
  experimental_useRpcKeyedQuery,
  type ExperimentalThreadRowMetadataDataInput,
  type ExperimentalThreadRowMetadataProps,
} from "@get-bb/plugin-sdk/app";
import {
  hostKindForProvider,
  serverRpcContract,
  type RunningSubagentsRow,
} from "../../contract.js";

type RunningByThread = Record<string, RunningSubagentsRow> | undefined;

/**
 * Host-backed subagents (omp, OpenCode, …) can outlive their parent's turn
 * without producing thread events, so rows showing a running count re-read
 * on this interval until they settle.
 */
const RUNNING_REFRESH_MS = 15_000;

export function useRunningSubagents({
  threads,
}: ExperimentalThreadRowMetadataDataInput): RunningByThread {
  // Native-provider subagents only run inside an active turn; host-backed
  // ones are checked for every thread because they can keep running after it.
  const keys = threads.flatMap((t) =>
    !t.isArchived && (t.status === "active" || hostKindForProvider(t.providerId) !== null)
      ? [t.id]
      : [],
  );
  const query = experimental_useRpcKeyedQuery({
    contract: serverRpcContract,
    method: "runningSubagents",
    keys,
    enabled: keys.length > 0,
  });
  const anyRunning = Object.values(query.data ?? {}).some((row) => row.running > 0);
  const { refetch } = query;
  useEffect(() => {
    if (!anyRunning) return;
    const timer = setInterval(() => void refetch(), RUNNING_REFRESH_MS);
    return () => clearInterval(timer);
  }, [anyRunning, refetch]);
  return query.data;
}

export function RunningSubagentsBadge({
  thread,
  data,
}: ExperimentalThreadRowMetadataProps<RunningByThread>) {
  const row = data?.[thread.id];
  if (!row || row.running === 0) return null;
  const more = row.running > row.titles.length ? `, +${row.running - row.titles.length} more` : "";
  return (
    <span
      className="inline-flex items-center gap-1 text-xs text-primary"
      title={`Subagents running: ${row.titles.join(", ")}${more}`}
    >
      <span className="size-1.5 animate-pulse rounded-full bg-primary" aria-hidden />
      {row.running} running
    </span>
  );
}
