import type { RunStore, WorkerRunRecord } from "../contracts/index.js";

const DEFAULT_MAX_TRANSCRIPT_CHARS = 4000;
const DEFAULT_MAX_DIFF_CHARS = 6000;

export interface RunTraceExcerpt {
  readonly runId: string;
  readonly workerName: string;
  readonly stageName?: string;
  readonly transcript?: string;
  readonly diff?: string;
}

/**
 * Truncates text to `maxChars` characters and appends a truncation marker when shortened.
 */
export function truncateExcerpt(text: string, maxChars: number): string {
  if (text.length <= maxChars) {
    return text;
  }
  return `${text.slice(0, maxChars)}\n...[truncated]`;
}

/**
 * Loads bounded persisted transcript and unified diff excerpts for each worker run when supported by the store.
 */
export async function loadRunTraceExcerpts(
  store: RunStore,
  workItemId: string,
  runs: readonly WorkerRunRecord[],
  maxTranscriptChars: number = DEFAULT_MAX_TRANSCRIPT_CHARS,
  maxDiffChars: number = DEFAULT_MAX_DIFF_CHARS,
): Promise<readonly RunTraceExcerpt[]> {
  const getTranscript =
    typeof store.getRunTranscript === "function"
      ? store.getRunTranscript.bind(store)
      : undefined;
  const getDiff =
    typeof store.getRunDiff === "function"
      ? store.getRunDiff.bind(store)
      : undefined;

  if (getTranscript === undefined && getDiff === undefined) {
    return [];
  }

  const excerpts: RunTraceExcerpt[] = [];
  for (const run of runs) {
    const rawTranscript =
      getTranscript !== undefined
        ? await getTranscript(workItemId, run.runId)
        : undefined;
    const rawDiff =
      getDiff !== undefined
        ? await getDiff(workItemId, run.runId)
        : undefined;

    const transcript =
      rawTranscript !== undefined && rawTranscript.trim().length > 0
        ? truncateExcerpt(rawTranscript, maxTranscriptChars)
        : undefined;
    const diff =
      rawDiff !== undefined && rawDiff.trim().length > 0
        ? truncateExcerpt(rawDiff, maxDiffChars)
        : undefined;

    if (transcript !== undefined || diff !== undefined) {
      excerpts.push({
        runId: run.runId,
        workerName: run.workerName,
        stageName: run.stageName,
        transcript,
        diff,
      });
    }
  }
  return excerpts;
}

/**
 * Formats loaded transcript and diff excerpts into a prompt-ready Markdown block.
 */
export function formatRunTraceExcerpts(
  excerpts: readonly RunTraceExcerpt[],
): string {
  const sections: string[] = [];
  for (const excerpt of excerpts) {
    const stagePart =
      excerpt.stageName !== undefined ? ` / ${excerpt.stageName}` : "";
    const lines: string[] = [
      `### Run ${excerpt.runId} (${excerpt.workerName}${stagePart})`,
    ];
    if (excerpt.transcript !== undefined) {
      lines.push("Transcript excerpt:", "```", excerpt.transcript, "```");
    }
    if (excerpt.diff !== undefined) {
      lines.push("Diff excerpt:", "```diff", excerpt.diff, "```");
    }
    sections.push(lines.join("\n"));
  }
  return sections.join("\n\n");
}
