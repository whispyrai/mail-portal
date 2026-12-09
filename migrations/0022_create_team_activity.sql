CREATE TABLE team_activity (
  id TEXT PRIMARY KEY NOT NULL,
  actor_id TEXT NOT NULL,
  mailbox TEXT NOT NULL,
  action TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX idx_team_activity_recent ON team_activity (created_at DESC, id DESC);
