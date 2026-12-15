-- Neurons for every model the portal runs, now that drafts default to Qwen 3.8 27B (G21).
ALTER TABLE ai_usage_events DROP COLUMN neurons;
ALTER TABLE ai_usage_events ADD COLUMN neurons REAL GENERATED ALWAYS AS (
	CASE model
		WHEN '@cf/meta/llama-4-scout-17b-16e-instruct' THEN (prompt_tokens * 24545 + completion_tokens * 77273) / 1000000.0
		WHEN '@cf/meta/llama-3.3-70b-instruct-fp8-fast' THEN (prompt_tokens * 26668 + completion_tokens * 204805) / 1000000.0
		WHEN '@cf/openai/gpt-oss-120b' THEN (prompt_tokens * 31818 + completion_tokens * 68182) / 1000000.0
		WHEN '@cf/qwen/qwen3.8-27b' THEN (prompt_tokens * 40909 + completion_tokens * 290909) / 1000000.0
		WHEN '@cf/baai/bge-m3' THEN prompt_tokens * 1075 / 1000000.0
		WHEN 'tomarkdown' THEN 0
		ELSE NULL
	END
) VIRTUAL;
