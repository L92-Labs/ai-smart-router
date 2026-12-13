-- Soft provider performance floors (ADR-0018).
-- OpenRouter deprioritizes slow endpoints but retains them as final fallbacks.

ALTER TABLE provider_routing_config ADD COLUMN preferred_max_latency_seconds REAL
  CHECK (preferred_max_latency_seconds IS NULL OR
         (preferred_max_latency_seconds BETWEEN 0.1 AND 60));
ALTER TABLE provider_routing_config ADD COLUMN preferred_min_throughput REAL
  CHECK (preferred_min_throughput IS NULL OR
         (preferred_min_throughput BETWEEN 1 AND 10000));
