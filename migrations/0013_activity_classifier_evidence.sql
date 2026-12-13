ALTER TABLE request_activity ADD COLUMN task_subtype TEXT
  CHECK (task_subtype IS NULL OR length(task_subtype) BETWEEN 1 AND 64);

ALTER TABLE request_activity ADD COLUMN classifier_source TEXT
  CHECK (classifier_source IS NULL OR classifier_source IN ('caller', 'local'));

ALTER TABLE request_activity ADD COLUMN classifier_confidence REAL
  CHECK (classifier_confidence IS NULL OR classifier_confidence BETWEEN 0 AND 1);
