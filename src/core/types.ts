// Shared by the server and the web app, so keep this file free of Node imports.
export const TYPES = ['task', 'improvement', 'bug'] as const;
export const PRIORITIES = ['highest', 'high', 'medium', 'low', 'lowest'] as const;
export const STATUSES = ['backlog', 'todo', 'in_progress', 'review', 'jira', 'done'] as const;
export const LINK_KINDS = ['blocks', 'blocked_by', 'relates_to', 'duplicates'] as const;

export type TicketType = (typeof TYPES)[number];
export type Priority = (typeof PRIORITIES)[number];
export type Status = (typeof STATUSES)[number];
export type LinkKind = (typeof LINK_KINDS)[number];

export const STATUS_LABEL: Record<Status, string> = {
  backlog: 'Backlog',
  todo: 'To do',
  in_progress: 'In progress',
  review: 'Ready for Human Review',
  jira: 'Ready for JIRA update',
  done: 'Done',
};

/** The person at the browser. Every other actor is an agent ID. */
export const HUMAN = 'human';
/** Author of anything that came in with a JIRA import. */
export const JIRA = 'jira';
export const QUIET_MS = 15 * 60_000;
export const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024;

export interface Criterion { text: string; done: boolean }

export interface Project {
  id: number; key: string; name: string; description: string; repo_path: string | null;
  source: 'empty' | 'jira'; jira_url: string | null; archived: boolean; created_at: string;
}

export interface Agent {
  id: string; name: string; full_name: string; initials: string; color: string;
  role: string; model: string; client: string; parent_id: string | null;
  first_seen: string; last_seen: string;
}

export interface TicketRef { key: string; title: string; status: Status }

export interface Ticket {
  id: number; project_id: number; key: string; type: TicketType; title: string; description: string;
  acceptance_criteria: Criterion[]; status: Status; priority: Priority; labels: string[]; components: string[];
  due_date: string | null; estimate: number | null; position: number;
  assignee: string | null; reporter: string; parent_id: number | null; parent_key: string | null;
  blocked_reason: string | null; open_blockers: string[];
  work_summary: string; testing_notes: string; branch: string; commits: string[];
  review_outcome: 'waiting' | 'approved' | 'changes_requested' | null; review_rounds: number;
  created_at: string; updated_at: string; claimed_at: string | null; submitted_at: string | null;
  approved_at: string | null; completed_at: string | null; version: number; archived: boolean;
  jira_key: string | null; jira_url: string | null; jira_conflict: boolean; jira_changes: number | null;
  comment_count: number; attachment_count: number;
}

export interface Comment {
  id: number; ticket_id: number; author: string; body: string; kind: 'comment' | 'review' | 'imported';
  created_at: string; edited_at: string | null; jira_author: string | null;
}

export interface Attachment {
  id: number; ticket_id: number; comment_id: number | null; filename: string; mime: string; size: number | null;
  sha256: string | null; uploaded_by: string; created_at: string; stored_path: string | null; jira_url: string | null;
}

export interface HistoryEvent {
  id: number; project_id: number | null; ticket_id: number | null; ticket_key: string | null;
  actor: string; type: string; data: Record<string, any>; created_at: string;
}

export interface JiraFields {
  type: string; status: string; category: string; priority: string; resolution: string; assignee: string; reporter: string;
  sprints: string[]; fix_versions: string[]; affected_versions: string[]; created: string | null; updated: string | null;
}
/** One thing to copy into JIRA by hand. */
export interface SyncItem { id: string; label: string; from: string | null; to: string; copy: boolean; attachment_id?: number; by?: string; ticked: boolean }
export interface JiraInfo {
  fields: JiraFields | null; synced_at: string | null; items: SyncItem[];
  conflicts: { field: string; jira: string; mine: string }[]; raw: Record<string, string[]>;
}
export interface ImportResult { projects: string[]; created: number; updated: number; unchanged: number; conflicts: number; comments: number; attachments: number; problems: string[] }
export interface ImportPreview extends ImportResult {
  types: { name: string; count: number; to: TicketType }[]; statuses: { name: string; count: number; to: Status }[];
}

export interface TicketDetail extends Ticket {
  jira: JiraInfo | null;
  links: (TicketRef & { kind: LinkKind | 'duplicated_by' })[];
  children: TicketRef[];
  comments: Comment[];
  attachments: Attachment[];
  history: HistoryEvent[];
}
