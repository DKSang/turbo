import type {
  CompiledFactory,
  NetworkPolicy,
  ResolvedRepoCheckout,
  RunnerLease,
} from "../contracts/index.js";

export interface WarmLeaseRebindInput {
  readonly factory: CompiledFactory;
  readonly repos: readonly ResolvedRepoCheckout[];
  readonly secrets?: Readonly<Record<string, string>>;
  readonly networkPolicy?: NetworkPolicy;
}

export type WarmLeaseRebinder = (input: WarmLeaseRebindInput) => void;

const warmLeaseRebinders = new WeakMap<RunnerLease, WarmLeaseRebinder>();

export function registerWarmLeaseRebinder(
  lease: RunnerLease,
  rebinder: WarmLeaseRebinder,
): void {
  warmLeaseRebinders.set(lease, rebinder);
}

export function rebindWarmLease(
  lease: RunnerLease,
  input: WarmLeaseRebindInput,
): boolean {
  const rebinder = warmLeaseRebinders.get(lease);
  if (rebinder === undefined) {
    return false;
  }
  rebinder(input);
  return true;
}
