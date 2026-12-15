-- The Today brief is gone; its cross-mailbox generation claims go with it.
DROP INDEX IF EXISTS idx_global_today_brief_claim_expiry;
DROP INDEX IF EXISTS idx_global_today_brief_cache_latest;
DROP TABLE IF EXISTS global_today_brief_generation_claims;
