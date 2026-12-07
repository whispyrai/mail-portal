-- A device a person signs in from with Face ID, Touch ID or a fingerprint.
--
-- session_version is the credential generation the passkey was enrolled under.
-- A password reset or a deactivation moves the user to the next generation,
-- which ends the passkey along with every session.
CREATE TABLE passkeys (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  session_version INTEGER NOT NULL,
  public_key TEXT NOT NULL,
  counter INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX idx_passkeys_user ON passkeys(user_id);
