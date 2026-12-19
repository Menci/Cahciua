UPDATE `events`
SET `payload` = json_object(
	'type', 'agent_message',
	'fromAgentPath', CASE
		WHEN json_extract(`payload`, '$.fromAgentPath') IS NOT NULL THEN json_extract(`payload`, '$.fromAgentPath')
		WHEN json_extract(`payload`, '$.fromAgentId') LIKE '/root/%' THEN json_extract(`payload`, '$.fromAgentId')
		ELSE '/root/' || replace(coalesce(json_extract(`payload`, '$.fromAgentId'), 'legacy'), '-', '_')
	END,
	'messageType', CASE json_extract(`payload`, '$.messageType')
		WHEN 'result' THEN 'result'
		WHEN 'error' THEN 'error'
		ELSE 'message'
	END,
	'content', coalesce(json_extract(`payload`, '$.content'), '')
)
WHERE `type` = 'agent_message';--> statement-breakpoint
DELETE FROM `agent_sessions` WHERE `role` LIKE 'subagent:%';--> statement-breakpoint
DELETE FROM `codemode_store` WHERE `scope_key` LIKE 'subagent:%';--> statement-breakpoint
CREATE TABLE `__new_subagents` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`chat_id` text NOT NULL,
	`agent_path` text NOT NULL,
	`parent_path` text NOT NULL,
	`depth` integer NOT NULL,
	`config_snapshot` text NOT NULL,
	`initial_task` text NOT NULL,
	`window_summary` text,
	`cursor_event_id` integer DEFAULT 0 NOT NULL,
	`last_processed_event_id` integer DEFAULT 0 NOT NULL,
	`retired_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);--> statement-breakpoint
INSERT INTO `__new_subagents` (
	`id`, `chat_id`, `agent_path`, `parent_path`, `depth`,
	`config_snapshot`, `initial_task`, `window_summary`,
	`cursor_event_id`, `last_processed_event_id`, `retired_at`, `created_at`, `updated_at`
)
SELECT
	`id`,
	`chat_id`,
	CASE WHEN `subagent_id` LIKE '/root/%' THEN `subagent_id` ELSE '/root/' || replace(`subagent_id`, '-', '_') END,
	'/root',
	1,
	`config_snapshot`,
	`task`,
	`window_summary`,
	`cursor_event_id`,
	`last_processed_event_id`,
	coalesce(`finalized_at`, `updated_at`),
	`created_at`,
	`updated_at`
FROM `subagents`;--> statement-breakpoint
CREATE TABLE `__new_subagent_events` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`chat_id` text NOT NULL,
	`subagent_row_id` integer NOT NULL,
	`agent_path` text NOT NULL,
	`payload` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`subagent_row_id`) REFERENCES `subagents`(`id`) ON UPDATE no action ON DELETE cascade
);--> statement-breakpoint
INSERT INTO `__new_subagent_events` (`id`, `chat_id`, `subagent_row_id`, `agent_path`, `payload`, `created_at`)
SELECT
	e.`id`,
	e.`chat_id`,
	s.`id`,
	CASE WHEN e.`subagent_id` LIKE '/root/%' THEN e.`subagent_id` ELSE '/root/' || replace(e.`subagent_id`, '-', '_') END,
	CASE json_extract(e.`payload`, '$.type')
		WHEN 'start' THEN json_object('type', 'agent_message', 'fromAgentPath', '/root', 'messageType', 'task', 'content', s.`task`)
		WHEN 'instruction' THEN json_object('type', 'agent_message', 'fromAgentPath', '/root', 'messageType', 'message', 'content', coalesce(json_extract(e.`payload`, '$.message'), ''))
		WHEN 'status_request' THEN json_object('type', 'agent_message', 'fromAgentPath', '/root', 'messageType', 'message', 'content', coalesce(json_extract(e.`payload`, '$.message'), 'Status check'))
		ELSE e.`payload`
	END,
	e.`created_at`
FROM `subagent_events` e
INNER JOIN `subagents` s ON s.`chat_id` = e.`chat_id` AND s.`subagent_id` = e.`subagent_id`;--> statement-breakpoint
DROP TABLE `subagent_events`;--> statement-breakpoint
DROP TABLE `subagents`;--> statement-breakpoint
ALTER TABLE `__new_subagents` RENAME TO `subagents`;--> statement-breakpoint
ALTER TABLE `__new_subagent_events` RENAME TO `subagent_events`;--> statement-breakpoint
CREATE UNIQUE INDEX `subagents_chat_live_agent_path_idx` ON `subagents` (`chat_id`,`agent_path`) WHERE `retired_at` IS NULL;--> statement-breakpoint
CREATE INDEX `subagents_chat_retired_idx` ON `subagents` (`chat_id`,`retired_at`,`id`);--> statement-breakpoint
CREATE INDEX `subagent_events_row_id_idx` ON `subagent_events` (`subagent_row_id`,`id`);
