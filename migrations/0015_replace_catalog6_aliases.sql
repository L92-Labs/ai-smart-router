-- Catalog-6 hard-replace: GPT-5.6 Sol/Luna → GPT-6 Sol/Luna, Opus 5 → Opus 5.5.
-- Terra stays on GPT-5.6 (no GPT-6 Terra on OpenRouter). Idempotent: only
-- rewrites aliases that still use the old names. Accepted policy documents
-- are immutable and are not rewritten here.
UPDATE projects
SET allowed_models = (
  SELECT json_group_array(alias) FROM (
    SELECT DISTINCT CASE value
      WHEN 'gpt-5.6-luna' THEN 'gpt-6-luna'
      WHEN 'gpt-5.6-sol-medium' THEN 'gpt-6-sol-medium'
      WHEN 'gpt-5.6-sol-high' THEN 'gpt-6-sol-high'
      WHEN 'gpt-5.6-sol-max' THEN 'gpt-6-sol-max'
      WHEN 'gpt-5.6-sol-ultra' THEN 'gpt-6-sol-ultra'
      WHEN 'claude-opus-5' THEN 'claude-opus-5.5'
      ELSE value
    END AS alias
    FROM json_each(projects.allowed_models)
  )
)
WHERE json_valid(allowed_models)
  AND EXISTS (
    SELECT 1 FROM json_each(projects.allowed_models)
    WHERE value IN (
      'gpt-5.6-luna',
      'gpt-5.6-sol-medium',
      'gpt-5.6-sol-high',
      'gpt-5.6-sol-max',
      'gpt-5.6-sol-ultra',
      'claude-opus-5'
    )
  );
