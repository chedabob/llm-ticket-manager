import Database from 'better-sqlite3';

// Append a new entry to change the schema; never edit one that has shipped.
const MIGRATIONS = [`
CREATE TABLE projects (
  id INTEGER PRIMARY KEY, key TEXT NOT NULL UNIQUE, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
  repo_path TEXT, source TEXT NOT NULL DEFAULT 'empty' CHECK (source IN ('empty','jira')), jira_url TEXT,
  archived INTEGER NOT NULL DEFAULT 0, next_number INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL
);
CREATE TABLE agents (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, full_name TEXT NOT NULL, initials TEXT NOT NULL, color TEXT NOT NULL,
  pool TEXT NOT NULL, role TEXT NOT NULL DEFAULT '', model TEXT NOT NULL DEFAULT '', client TEXT NOT NULL DEFAULT '',
  parent_id TEXT REFERENCES agents(id), first_seen TEXT NOT NULL, last_seen TEXT NOT NULL, cursor INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE tickets (
  id INTEGER PRIMARY KEY, project_id INTEGER NOT NULL REFERENCES projects(id), key TEXT NOT NULL UNIQUE,
  type TEXT NOT NULL CHECK (type IN ('task','improvement','bug')), title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '', acceptance_criteria TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL CHECK (status IN ('backlog','todo','in_progress','review','jira','done')),
  priority TEXT NOT NULL DEFAULT 'medium' CHECK (priority IN ('highest','high','medium','low','lowest')),
  labels TEXT NOT NULL DEFAULT '[]', components TEXT NOT NULL DEFAULT '[]', due_date TEXT, estimate REAL,
  position INTEGER NOT NULL, assignee TEXT, reporter TEXT NOT NULL, parent_id INTEGER REFERENCES tickets(id),
  blocked_reason TEXT, work_summary TEXT NOT NULL DEFAULT '', testing_notes TEXT NOT NULL DEFAULT '',
  branch TEXT NOT NULL DEFAULT '', commits TEXT NOT NULL DEFAULT '[]',
  review_outcome TEXT, review_rounds INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, claimed_at TEXT, submitted_at TEXT, approved_at TEXT,
  completed_at TEXT, version INTEGER NOT NULL DEFAULT 1, archived INTEGER NOT NULL DEFAULT 0,
  jira_key TEXT, jira_id TEXT, jira_url TEXT, jira_fields TEXT, jira_raw TEXT, jira_baseline TEXT,
  jira_conflicts TEXT, jira_synced_at TEXT
);
CREATE INDEX tickets_board ON tickets(project_id, status, position);
CREATE INDEX tickets_assignee ON tickets(assignee);
CREATE INDEX tickets_parent ON tickets(parent_id);
CREATE TABLE links (
  from_id INTEGER NOT NULL REFERENCES tickets(id), to_id INTEGER NOT NULL REFERENCES tickets(id),
  kind TEXT NOT NULL CHECK (kind IN ('blocks','relates_to','duplicates')), PRIMARY KEY (from_id, to_id, kind)
);
CREATE INDEX links_to ON links(to_id);
CREATE TABLE comments (
  id INTEGER PRIMARY KEY, ticket_id INTEGER NOT NULL REFERENCES tickets(id), author TEXT NOT NULL, body TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'comment', created_at TEXT NOT NULL, edited_at TEXT, jira_author TEXT, jira_copied_at TEXT
);
CREATE INDEX comments_ticket ON comments(ticket_id);
CREATE TABLE attachments (
  id INTEGER PRIMARY KEY, ticket_id INTEGER NOT NULL REFERENCES tickets(id), comment_id INTEGER REFERENCES comments(id),
  filename TEXT NOT NULL, mime TEXT NOT NULL, size INTEGER, sha256 TEXT, uploaded_by TEXT NOT NULL,
  created_at TEXT NOT NULL, stored_path TEXT, jira_url TEXT, jira_copied_at TEXT
);
CREATE INDEX attachments_ticket ON attachments(ticket_id);
CREATE TABLE events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER, ticket_id INTEGER, actor TEXT NOT NULL,
  type TEXT NOT NULL, data TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL
);
CREATE INDEX events_ticket ON events(ticket_id);
CREATE INDEX events_actor ON events(actor);
CREATE TRIGGER events_no_update BEFORE UPDATE ON events BEGIN SELECT RAISE(ABORT, 'history is append-only'); END;
CREATE TRIGGER events_no_delete BEFORE DELETE ON events BEGIN SELECT RAISE(ABORT, 'history is append-only'); END;
`, `
ALTER TABLE projects ADD COLUMN jira_map TEXT;
ALTER TABLE tickets ADD COLUMN jira_ticks TEXT NOT NULL DEFAULT '[]';
ALTER TABLE comments ADD COLUMN jira_ref TEXT;
CREATE INDEX tickets_jira ON tickets(jira_key);
`];

export function openDb(file: string) {
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  db.transaction(() => {
    const at = db.pragma('user_version', { simple: true }) as number;
    if (at > MIGRATIONS.length) throw new Error('This database was made by a newer version of the app.');
    for (const sql of MIGRATIONS.slice(at)) db.exec(sql);
    db.pragma(`user_version = ${MIGRATIONS.length}`);
  }).immediate();
  return db;
}
