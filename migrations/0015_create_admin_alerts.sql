-- Something an admin has to act on: inbound mail stuck for review, mail that
-- could not be stored (forwarded in an emergency or dead-lettered), an alarm lane that keeps
-- failing, or AI spend at its alert threshold. One open alert per (kind, key);
-- a repeat sighting moves last_seen_at instead of opening another.
CREATE TABLE admin_alerts (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('inbound_stuck', 'inbound_failed', 'alarm_lane', 'ai_budget')),
  alert_key TEXT NOT NULL,
  detail TEXT NOT NULL,
  occurrences INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL CHECK (status IN ('open', 'resolved')),
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  resolved_at INTEGER,
  resolved_by TEXT REFERENCES users(id) ON DELETE SET NULL
);

CREATE UNIQUE INDEX idx_admin_alerts_one_open ON admin_alerts(kind, alert_key) WHERE status = 'open';
CREATE INDEX idx_admin_alerts_status_seen ON admin_alerts(status, last_seen_at DESC);
