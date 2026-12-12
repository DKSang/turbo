import { COMPLETION_SIGNAL } from "./agents.js";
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
