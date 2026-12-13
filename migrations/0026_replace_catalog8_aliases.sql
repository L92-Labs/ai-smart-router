-- Catalog-8 hard-replace: GPT-6.1 Sol → GPT-6.2 Sol, GPT-6 Astra → GPT-6.2 Astra.
-- Luna and Terra aliases are unchanged. Idempotent: only rewrites old names.
-- Accepted policy documents are immutable and are not rewritten here.
UPDATE projects
SET allowed_models = (
  SELECT json_group_array(alias) FROM (
    SELECT DISTINCT CASE value
      WHEN 'gpt-6.1-sol-medium' THEN 'gpt-6.2-sol-medium'
      WHEN 'gpt-6.1-sol-high' THEN 'gpt-6.2-sol-high'
      WHEN 'gpt-6.1-sol-max' THEN 'gpt-6.2-sol-max'
      WHEN 'gpt-6.1-sol-ultra' THEN 'gpt-6.2-sol-ultra'
      WHEN 'gpt-6-astra' THEN 'gpt-6.2-astra'
      ELSE value
    END AS alias
    FROM json_each(projects.allowed_models)
  )
)
WHERE json_valid(allowed_models)
  AND EXISTS (
    SELECT 1 FROM json_each(projects.allowed_models)
    WHERE value IN (
      'gpt-6.1-sol-medium',
      'gpt-6.1-sol-high',
      'gpt-6.1-sol-max',
      'gpt-6.1-sol-ultra',
      'gpt-6-astra'
    )
  );

UPDATE project_task_routes
SET alias = CASE alias
  WHEN 'gpt-6.1-sol-medium' THEN 'gpt-6.2-sol-medium'
  WHEN 'gpt-6.1-sol-high' THEN 'gpt-6.2-sol-high'
  WHEN 'gpt-6.1-sol-max' THEN 'gpt-6.2-sol-max'
  WHEN 'gpt-6.1-sol-ultra' THEN 'gpt-6.2-sol-ultra'
  WHEN 'gpt-6-astra' THEN 'gpt-6.2-astra'
  ELSE alias
END
WHERE alias IN (
  'gpt-6.1-sol-medium',
  'gpt-6.1-sol-high',
  'gpt-6.1-sol-max',
  'gpt-6.1-sol-ultra',
  'gpt-6-astra'
);
