-- Settings that follow a person across devices: theme and push quiet hours.
-- Quiet hours are all three columns or none.
CREATE TABLE user_preferences (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  theme TEXT NOT NULL DEFAULT 'system' CHECK (theme IN ('system', 'light', 'dark')),
  quiet_start TEXT,
  quiet_end TEXT,
  time_zone TEXT,
  updated_at INTEGER NOT NULL,
  CHECK ((quiet_start IS NULL) = (quiet_end IS NULL) AND (quiet_end IS NULL) = (time_zone IS NULL))
);

-- Which mail one device is pushed for one mailbox. No row means 'all'.
-- subscription_id is the push subscription id inside that mailbox's Durable Object.
CREATE TABLE push_notification_scopes (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  mailbox_id TEXT NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE,
  subscription_id TEXT NOT NULL,
  scope TEXT NOT NULL CHECK (scope IN ('all', 'needs_reply', 'off')),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, mailbox_id, subscription_id)
);
