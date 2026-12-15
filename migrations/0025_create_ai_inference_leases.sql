CREATE TABLE ai_inference_leases (
  cache_key TEXT PRIMARY KEY NOT NULL,
  token TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX idx_ai_inference_leases_expiry ON ai_inference_leases(expires_at);
