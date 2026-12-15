export type ReviewKind = "standards-and-spec" | "correctness" | "unspecified";
export const FINDING_SEVERITIES = ["important", "pre_existing", "nit"] as const;
export type FindingSeverity = (typeof FINDING_SEVERITIES)[number];
export type FindingStatus = "fixed" | "open";

const REVIEW_KINDS: readonly string[] = ["standards-and-spec", "correctness"];
const STATUSES: readonly string[] = ["fixed", "open"];

/** One finding from the Reviewer, as it emits it in the `<review-findings>` block and as it is kept in the evidence record. */
export interface ReviewFinding {
  /** Which review found it: the Standards-and-Spec review or the correctness review. */
  review: ReviewKind;
  severity: FindingSeverity;
  path?: string;
  line?: number;
  message: string;
  /** `fixed`: the Reviewer fixed it and committed. `open`: left for a human. */
  status?: FindingStatus;
}

/** Count of Reviewer findings per severity. */
export type SeverityCounts = Record<FindingSeverity, number>;

/** What the evidence record keeps of the Reviewer's review. */
export interface ReviewRecord {
  /** False when the Reviewer's output had no readable findings block. */
  parsed: boolean;
  findings: ReviewFinding[];
  /** Number of parsed findings per severity. All zeros when `parsed` is false. */
  counts_by_severity: SeverityCounts;
  /** The end of the Reviewer's output, kept only when `parsed` is false. */
  output_tail?: string;
}

export const FINDINGS_OPEN = "<review-findings>";
export const FINDINGS_CLOSE = "</review-findings>";
const TAIL_CHARS = 2000;

const isFindingSeverity = (v: unknown): v is FindingSeverity =>
  typeof v === "string" && (FINDING_SEVERITIES as readonly string[]).includes(v);

/** Count findings per severity. */
export function countBySeverity(findings: readonly ReviewFinding[]): SeverityCounts {
  const counts: SeverityCounts = { important: 0, pre_existing: 0, nit: 0 };
  for (const f of findings) counts[f.severity] += 1;
  return counts;
}

const asFinding = (v: unknown): ReviewFinding | undefined => {
  if (typeof v !== "object" || v === null) return undefined;
  const o = v as Record<string, unknown>;
  if (typeof o.message !== "string" || o.message.trim() === "") return undefined;
  if (!isFindingSeverity(o.severity)) return undefined;
  return {
    review: typeof o.review === "string" && REVIEW_KINDS.includes(o.review) ? (o.review as ReviewKind) : "unspecified",
    severity: o.severity,
    ...(typeof o.path === "string" ? { path: o.path } : {}),
    ...(typeof o.line === "number" ? { line: o.line } : {}),
    message: o.message,
    ...(typeof o.status === "string" && STATUSES.includes(o.status) ? { status: o.status as FindingStatus } : {}),
  };
};

/** Read the last `<review-findings>` JSON block (`{"findings": [...]}`) from the Reviewer's output. */
export function parseReview(output: string): ReviewRecord {
  const end = output.lastIndexOf(FINDINGS_CLOSE);
  const start = end < 0 ? -1 : output.lastIndexOf(FINDINGS_OPEN, end);
  if (start >= 0) {
    try {
      const body = JSON.parse(output.slice(start + FINDINGS_OPEN.length, end)) as { findings?: unknown };
      if (body !== null && typeof body === "object" && Array.isArray(body.findings)) {
        const findings = body.findings.map(asFinding);
        if (findings.every((f): f is ReviewFinding => f !== undefined)) {
          return { parsed: true, findings, counts_by_severity: countBySeverity(findings) };
        }
      }
    } catch {}
  }
  return { parsed: false, findings: [], counts_by_severity: countBySeverity([]), output_tail: output.slice(-TAIL_CHARS) };
}

/** Findings the Reviewer left for a human, one line each. */
export const openReviewItems = (review: ReviewRecord): string[] =>
  review.findings
    .filter((f) => f.status === "open")
    .map((f) => `Review finding (${f.review})${f.path ? ` ${f.path}${f.line ? `:${f.line}` : ""}` : ""}: ${f.message}`);
