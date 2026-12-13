export type ReviewKind = "standards-and-spec" | "correctness" | "unspecified";
export type FindingSeverity = "error" | "warning" | "info";
export type FindingStatus = "fixed" | "open";

const REVIEW_KINDS: readonly string[] = ["standards-and-spec", "correctness"];
const SEVERITIES: readonly string[] = ["error", "warning", "info"];
const STATUSES: readonly string[] = ["fixed", "open"];

/** One finding from the Reviewer, as it emits it in the `<review-findings>` block and as it is kept in the evidence record. */
export interface ReviewFinding {
  /** Which review found it: the Standards-and-Spec review or the correctness review. */
  review: ReviewKind;
  severity?: FindingSeverity;
  path?: string;
  line?: number;
  message: string;
  /** `fixed`: the Reviewer fixed it and committed. `open`: left for a human. */
  status?: FindingStatus;
}

/** What the evidence record keeps of the Reviewer's review. */
export interface ReviewRecord {
  /** False when the Reviewer's output had no readable findings block. */
  parsed: boolean;
  findings: ReviewFinding[];
  /** The end of the Reviewer's output, kept only when `parsed` is false. */
  output_tail?: string;
}

export const FINDINGS_OPEN = "<review-findings>";
export const FINDINGS_CLOSE = "</review-findings>";
const TAIL_CHARS = 2000;

const asFinding = (v: unknown): ReviewFinding | undefined => {
  if (typeof v !== "object" || v === null) return undefined;
  const o = v as Record<string, unknown>;
  if (typeof o.message !== "string" || o.message.trim() === "") return undefined;
  return {
    review: typeof o.review === "string" && REVIEW_KINDS.includes(o.review) ? (o.review as ReviewKind) : "unspecified",
    ...(typeof o.severity === "string" && SEVERITIES.includes(o.severity) ? { severity: o.severity as FindingSeverity } : {}),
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
      if (Array.isArray(body.findings)) return { parsed: true, findings: body.findings.map(asFinding).filter((f): f is ReviewFinding => f !== undefined) };
    } catch {
      // fall through: unreadable block
    }
  }
  return { parsed: false, findings: [], output_tail: output.slice(-TAIL_CHARS) };
}

/** Findings the Reviewer left for a human, one line each. */
export const openReviewItems = (review: ReviewRecord): string[] =>
  review.findings
    .filter((f) => f.status === "open")
    .map((f) => `Review finding (${f.review})${f.path ? ` ${f.path}${f.line ? `:${f.line}` : ""}` : ""}: ${f.message}`);
