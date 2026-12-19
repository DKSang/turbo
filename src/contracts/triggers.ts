import type {
  AutomationTriggerProvider,
  CompiledAutomation,
  CompiledFactory,
  CompiledTrigger,
} from "./compiled.js";
import type { WorkItemRecord } from "./runtime.js";

export interface InboundEvent {
  readonly id: string;
  readonly provider: AutomationTriggerProvider;
  readonly event: string;
  readonly receivedAt: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly webhookName?: string;
  readonly deliveryId?: string;
  readonly headers?: Readonly<Record<string, string>>;
}

export interface AutomationMatch {
  readonly automation: CompiledAutomation;
  readonly trigger: CompiledTrigger;
  readonly event: InboundEvent;
  readonly prompt: string;
}

export interface AutomationRouter {
  match(factory: CompiledFactory, event: InboundEvent): readonly AutomationMatch[];
  dispatch(
    factory: CompiledFactory,
    event: InboundEvent,
  ): Promise<readonly WorkItemRecord[]>;
}

export interface ScheduledJobInfo {
  readonly automationName: string;
  readonly scheduleName?: string;
  readonly cron: string;
  readonly nextRunAt?: string;
}

export interface CronScheduler {
  start(factory: CompiledFactory): Promise<void>;
  stop(): Promise<void>;
  tick(now?: Date): Promise<readonly WorkItemRecord[]>;
  listJobs(): readonly ScheduledJobInfo[];
}

export interface WebhookVerifyResult {
  readonly valid: boolean;
  readonly statusCode: number;
  readonly webhookName: string;
  readonly deliveryId?: string;
  readonly replay?: boolean;
  readonly reason?: string;
  readonly event?: InboundEvent;
}

export interface WebhookIngress {
  verifyAndIngest(params: {
    readonly factory: CompiledFactory;
    readonly webhookName: string;
    readonly method: string;
    readonly url: string;
    readonly headers: Readonly<Record<string, string | readonly string[] | undefined>>;
    readonly rawBody: Uint8Array | string;
  }): Promise<WebhookVerifyResult>;
}

export interface ServerAddress {
  readonly port: number;
  readonly url: string;
}

export interface FactoryApiServer {
  start(): Promise<ServerAddress>;
  stop(): Promise<void>;
  address(): ServerAddress | undefined;
}
