ALTER TABLE "model_day_usage" ALTER COLUMN "total_tokens" TYPE BIGINT, ALTER COLUMN "total_latency_ms" TYPE BIGINT;
ALTER TABLE "oauth_route_unit_members" ALTER COLUMN "total_latency_ms" TYPE BIGINT;
ALTER TABLE "proxy_logs" ALTER COLUMN "prompt_tokens" TYPE BIGINT, ALTER COLUMN "completion_tokens" TYPE BIGINT, ALTER COLUMN "total_tokens" TYPE BIGINT;
ALTER TABLE "proxy_request_outcomes" ALTER COLUMN "total_tokens" TYPE BIGINT;
ALTER TABLE "route_channels" ALTER COLUMN "total_latency_ms" TYPE BIGINT;
ALTER TABLE "site_day_usage" ALTER COLUMN "total_tokens" TYPE BIGINT, ALTER COLUMN "total_latency_ms" TYPE BIGINT;
ALTER TABLE "site_hour_usage" ALTER COLUMN "total_tokens" TYPE BIGINT, ALTER COLUMN "total_latency_ms" TYPE BIGINT;
