ALTER TABLE `model_day_usage` MODIFY COLUMN `total_tokens` BIGINT NOT NULL DEFAULT 0, MODIFY COLUMN `total_latency_ms` BIGINT NOT NULL DEFAULT 0;
ALTER TABLE `oauth_route_unit_members` MODIFY COLUMN `total_latency_ms` BIGINT DEFAULT 0;
ALTER TABLE `proxy_logs` MODIFY COLUMN `prompt_tokens` BIGINT, MODIFY COLUMN `completion_tokens` BIGINT, MODIFY COLUMN `total_tokens` BIGINT;
ALTER TABLE `proxy_request_outcomes` MODIFY COLUMN `total_tokens` BIGINT;
ALTER TABLE `route_channels` MODIFY COLUMN `total_latency_ms` BIGINT DEFAULT 0;
ALTER TABLE `site_day_usage` MODIFY COLUMN `total_tokens` BIGINT NOT NULL DEFAULT 0, MODIFY COLUMN `total_latency_ms` BIGINT NOT NULL DEFAULT 0;
ALTER TABLE `site_hour_usage` MODIFY COLUMN `total_tokens` BIGINT NOT NULL DEFAULT 0, MODIFY COLUMN `total_latency_ms` BIGINT NOT NULL DEFAULT 0;
