import { COMPLETION_SIGNAL } from "./agents.js";
import type { GatedRun } from "./guardrail.js";
import { FINDINGS_CLOSE, FINDINGS_OPEN } from "./review.js";
import type { Task } from "./task-source.js";

function selfCheckRuleLines(selfCheckCommand?: string): string[] {
  if (!selfCheckCommand) return [];
  return [
    "- Before committing and finishing, run this read-only guardrail self-check command and fix every new finding it reports (ignore pre-existing repo findings; the final gate still runs after you finish):",
    `  ${selfCheckCommand}`,
  ];
}

function repoContextBlock(repoContext?: string): string[] {
  if (!repoContext?.trim()) return [];
  return ["", "----- REPO CONTEXT -----", repoContext.trimEnd(), "----- END REPO CONTEXT -----"];
}

/**
 * Implementer prompt. Built in TypeScript as a literal string: no template placeholders and no shell
 * expressions, so nothing depends on POSIX shell features (ADR 0001). The task text is read on the host
 * because `.scratch/` is not in the worktree.
 */
export function implementerPrompt(task: Task, selfCheckCommand?: string, repoContext?: string): string {
  return [
    "You are the Implementer for one task in this repository. Work on this task only.",
    "",
    "Rules:",
    "- Follow this repository's own instructions (AGENTS.md, CLAUDE.md, GLOSSARY.md, docs/adr/) where they exist.",
    "- Do not add code comments; express intent through names, types and tests (tool directives and doc comments on exported API excepted).",
    "- Commit all of your work to the current branch. Do not switch branches, push, or open a pull request.",
    "- Do not look for or edit the task file or any `.scratch/` folder; the task is given below in full.",
    "- Do not call MCP tools; use local files, shell commands, and web search.",
    ...selfCheckRuleLines(selfCheckCommand),
    `- When the task is complete and committed, end your final message with ${COMPLETION_SIGNAL}`,
    "",
    `Task: ${task.title}`,
    "",
    "----- TASK -----",
    task.text,
    "----- END TASK -----",
    ...repoContextBlock(repoContext),
  ].join("\n");
}

/**
 * Fix prompt for a fresh Implementer iteration after the guardrails failed. Lists the new findings of every failing
 * layer (unwaived errors the base commit did not already have) with rule id, location and fix hint; findings that
 * were there before the task are not mentioned. Plain text only (no shell expressions), like the
 * implementer prompt.
 */
export function fixPrompt(
  task: Task,
  results: GatedRun[],
  round: number,
  maxRounds: number,
  selfCheckCommand?: string,
  repoContext?: string,
): string {
  const blocks = results
    .filter((r) => r.status !== "error" && r.new_errors > 0)
    .map((r) => {
      return [
        `Guardrail layer "${r.layer}":`,
        ...r.new_findings.map((f) => {
          const where = f.path ? `${f.path}${f.line ? `:${f.line}` : ""}` : "(whole repository)";
          return [`- Rule ${f.rule_id} at ${where}`, `  Problem: ${f.message}`, `  Fix hint: ${f.fix_hint}`].join("\n");
        }),
      ].join("\n");
    });
  return [
    `You are the Implementer, back for fix round ${round} of ${maxRounds} on one task in this repository.`,
    "The guardrails ran on your committed work and found new problems that the code did not have before your task. Fix the cause of each finding below in the code. Do not hide it, disable the rule, or add an exception. Ignore any other guardrail finding in this repository: it was there before your task.",
    "",
    "Rules:",
    "- Follow this repository's own instructions (AGENTS.md, CLAUDE.md, GLOSSARY.md, docs/adr/) where they exist.",
    "- Do not add code comments; express intent through names, types and tests (tool directives and doc comments on exported API excepted).",
    "- Commit all of your fixes to the current branch. Do not switch branches, push, or open a pull request.",
    "- Do not look for or edit the task file or any `.scratch/` folder; the task is given below in full.",
    "- Do not call MCP tools; use local files, shell commands, and web search.",
    ...selfCheckRuleLines(selfCheckCommand),
    `- When the findings are fixed and committed, end your final message with ${COMPLETION_SIGNAL}`,
    "",
    "----- GUARDRAIL FINDINGS -----",
    blocks.join("\n\n"),
    "----- END GUARDRAIL FINDINGS -----",
    "",
    `Task: ${task.title}`,
    "",
    "----- TASK -----",
    task.text,
    "----- END TASK -----",
    ...repoContextBlock(repoContext),
  ].join("\n");
}

/**
 * Reviewer prompt: a separate Claude Code invocation in a fresh context on the same worktree. Runs the Standards-and-Spec
 * review, then the correctness review with fixing, commits its fixes, and reports its findings in a parseable block.
 * Plain text only (no shell expressions), like the other prompts.
 */
export function reviewerPrompt(task: Task, baseBranch: string, selfCheckCommand?: string, repoContext?: string): string {
  return [
    "You are the Reviewer for one task in this repository. A different agent implemented the task and its work is committed on the current branch. You review that work; you are not the one who wrote it.",
    "",
    "Do these steps in order:",
    "1. Read this repository's own instructions where they exist: AGENTS.md, CLAUDE.md, GLOSSARY.md and the decisions in docs/adr/.",
    `2. Standards-and-Spec review: invoke the skill mattpocock-skills:code-review with the Skill tool. The changes to review are the commits on the current branch since branch ${baseBranch} (the range ${baseBranch}...HEAD). It checks them against this repository's documented standards and against the task below, which is the spec.`,
    `3. Correctness review with fixing: invoke the skill code-review with the Skill tool, typed as code-review medium --fix (arguments: medium --fix), on the same commits (the range ${baseBranch}...HEAD). It finds correctness bugs and applies the fixes.`,
    "4. Fix what the reviews found, within the scope of the task. Commit all of your fixes to the current branch in one or more commits. Leave nothing uncommitted. Do not switch branches, push, or open a pull request. If the work needs no fixes, make no commit.",
    "",
    "Rules:",
    "- Do not look for or edit the task file or any .scratch folder; the task is given below in full.",
    "- Do not weaken, disable or work around the guardrails or this repository's rules to make a finding go away.",
    "- Do not add code comments; express intent through names, types and tests (tool directives and doc comments on exported API excepted).",
    "- Do not call MCP tools; use local files, shell commands, and web search.",
    "- Perform the standards, spec, and correctness reviews directly in this session without spawning subagents (do not call invoke_subagent) and without scanning user home or AppData folders for tools.",
    ...selfCheckRuleLines(selfCheckCommand),
    `- Before your final message, write one block listing every finding of both reviews, starting with the line ${FINDINGS_OPEN} and ending with the line ${FINDINGS_CLOSE}. Between them put only JSON of this shape: {"findings": [{"review": "standards-and-spec", "severity": "important", "path": "src/example.ts", "line": 12, "message": "what is wrong", "status": "fixed"}]}. The review field is "standards-and-spec" or "correctness". The severity field is required on every finding and must be "important", "pre_existing", or "nit". The status field is "fixed" when you fixed and committed it, or "open" when you left it for a human. Use an empty findings list when there are none.`,
    `- End your final message with ${COMPLETION_SIGNAL}`,
    "",
    `Task: ${task.title}`,
    "",
    "----- TASK -----",
    task.text,
    "----- END TASK -----",
    ...repoContextBlock(repoContext),
  ].join("\n");
}
