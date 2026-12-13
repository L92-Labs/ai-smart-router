-- Explainable, privacy-safe complexity metadata for automatic routing.
ALTER TABLE request_activity ADD COLUMN complexity_score REAL
  CHECK (complexity_score IS NULL OR complexity_score BETWEEN 0 AND 1);
