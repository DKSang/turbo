import { COMPLETION_SIGNAL } from "./agents.js";
import type { GuardrailResult } from "./guardrail.js";
import type { Task } from "./task-source.js";

/**
 * Implementer prompt. Built in TypeScript as a literal string: no template placeholders and no shell
 * expressions, so nothing depends on POSIX shell features (ADR 0001). The task text is read on the host
 * because `.scratch/` is not in the worktree.
 */
export function implementerPrompt(task: Task): string {
  return [
    "You are the Implementer for one task in this repository. Work on this task only.",
    "",
    "Rules:",
    "- Follow this repository's own instructions (AGENTS.md, CLAUDE.md, GLOSSARY.md, docs/adr/) where they exist.",
    "- Commit all of your work to the current branch. Do not switch branches, push, or open a pull request.",
    "- Do not look for or edit the task file or any `.scratch/` folder; the task is given below in full.",
    `- When the task is complete and committed, end your final message with ${COMPLETION_SIGNAL}`,
    "",
    `Task: ${task.title}`,
    "",
    "----- TASK -----",
    task.text,
    "----- END TASK -----",
  ].join("\n");
}

/**
 * Fix prompt for a fresh Implementer iteration after the guardrails failed. Lists every unwaived error finding of
 * every failing layer with its rule id, location and fix hint. Plain text only (no shell expressions), like the
 * implementer prompt.
 */
export function fixPrompt(task: Task, results: GuardrailResult[], round: number, maxRounds: number): string {
  const blocks = results
    .filter((r) => r.status === "fail")
    .map((r) => {
      const findings = r.findings.filter((f) => !f.waived_by);
      const errors = findings.filter((f) => f.severity === "error");
      return [
        `Guardrail layer "${r.layer}":`,
        ...(errors.length > 0 ? errors : findings).map((f) => {
          const where = f.path ? `${f.path}${f.line ? `:${f.line}` : ""}` : "(whole repository)";
          return [`- Rule ${f.rule_id} at ${where}`, `  Problem: ${f.message}`, `  Fix hint: ${f.fix_hint}`].join("\n");
        }),
      ].join("\n");
    });
  return [
    `You are the Implementer, back for fix round ${round} of ${maxRounds} on one task in this repository.`,
    "The guardrails ran on your committed work and failed. Fix the cause of each finding below in the code. Do not hide it, disable the rule, or add an exception.",
    "",
    "Rules:",
    "- Follow this repository's own instructions (AGENTS.md, CLAUDE.md, GLOSSARY.md, docs/adr/) where they exist.",
    "- Commit all of your fixes to the current branch. Do not switch branches, push, or open a pull request.",
    "- Do not look for or edit the task file or any `.scratch/` folder; the task is given below in full.",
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
  ].join("\n");
}
