import type { CompiledFactory } from "./compiled.js";
import type { GateCheckpoint, WorkItemRecord } from "./runtime.js";

export type IssueTrackerProvider =
  | "github"
  | "gitlab"
  | "azure-devops"
  | "linear"
  | "jira"
  | (string & {});

export interface IssueRecord {
  readonly provider: IssueTrackerProvider;
  readonly id: string;
  readonly key: string;
  readonly title: string;
  readonly description?: string;
  readonly state: string;
  readonly url?: string;
  readonly labels?: readonly string[];
  readonly assignee?: string;
  readonly createdAt?: string;
  readonly updatedAt?: string;
}

export interface IssueSearchParams {
  readonly provider: IssueTrackerProvider;
  readonly query?: string;
  readonly state?: string;
  readonly projectOrRepo?: string;
  readonly labels?: readonly string[];
  readonly limit?: number;
}

export interface CreateIssueParams {
  readonly provider: IssueTrackerProvider;
  readonly projectOrRepo: string;
  readonly title: string;
  readonly description?: string;
  readonly labels?: readonly string[];
  readonly parentIssueId?: string;
  readonly assignee?: string;
}

export interface IssueCommentParams {
  readonly provider: IssueTrackerProvider;
  readonly projectOrRepo?: string;
  readonly issueIdOrKey: string;
  readonly body: string;
}

export interface IssueTrackerAdapter {
  readonly provider: IssueTrackerProvider;
  searchIssues(params: IssueSearchParams): Promise<readonly IssueRecord[]>;
  getIssue(
    issueIdOrKey: string,
    projectOrRepo?: string,
  ): Promise<IssueRecord | undefined>;
  createIssue(params: CreateIssueParams): Promise<IssueRecord>;
  commentIssue(params: IssueCommentParams): Promise<{
    readonly commentId: string;
    readonly url?: string;
  }>;
}

export interface IssueTrackerRegistry {
  get(provider: IssueTrackerProvider): IssueTrackerAdapter;
  has(provider: IssueTrackerProvider): boolean;
  listProviders(): readonly IssueTrackerProvider[];
}

export type NotificationChannel =
  | "slack"
  | "microsoft-teams"
  | "forge-comment"
  | (string & {});

export interface GateNotificationPayload {
  readonly factory: CompiledFactory;
  readonly workItem: WorkItemRecord;
  readonly gate: GateCheckpoint;
  readonly stageName: string;
  readonly dashboardUrl?: string;
}

export interface NotificationDeliveryResult {
  readonly channel: NotificationChannel;
  readonly delivered: boolean;
  readonly messageId?: string;
  readonly error?: string;
}

export interface NotificationDispatcher {
  notifyGateOpened(
    payload: GateNotificationPayload,
  ): Promise<readonly NotificationDeliveryResult[]>;
}
