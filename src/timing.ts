import type { PhaseTiming } from "./evidence.js";

export type PhaseLabel = Omit<PhaseTiming, "started_at" | "duration_ms">;

export interface PhaseTimer {
  phases: PhaseTiming[];
  measure<T>(label: PhaseLabel, work: () => Promise<T>): Promise<T>;
  elapsedMs(): number;
}

/** Times the phases of one task. A phase is recorded when its work ends, whether it returns or throws. */
export function createPhaseTimer(): PhaseTimer {
  const origin = performance.now();
  const phases: PhaseTiming[] = [];
  return {
    phases,
    async measure(label, work) {
      const startedAt = new Date().toISOString();
      const start = performance.now();
      try {
        return await work();
      } finally {
        phases.push({ ...label, started_at: startedAt, duration_ms: Math.round(performance.now() - start) });
      }
    },
    elapsedMs: () => Math.round(performance.now() - origin),
  };
}
