-- Operator-approved dev demo expansion only. Preserve existing permissions;
-- do not silently opt other tenants or production projects into new models.
UPDATE projects
SET allowed_models = (
  SELECT json_group_array(alias) FROM (
    SELECT value AS alias FROM json_each(projects.allowed_models)
    UNION SELECT value FROM json_each('["gpt-5.6-luna","gpt-5.6-terra","gpt-6.2-astra","claude-haiku-4.5","claude-sonnet-5","claude-opus-5","claude-fable-5.1"]')
  )
)
WHERE id = 'demo' AND environment = 'dev' AND json_valid(allowed_models);
