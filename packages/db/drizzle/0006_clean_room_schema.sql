CREATE TABLE `chat_windows` (
	`chat_id` text PRIMARY KEY NOT NULL,
	`window_epoch_id` integer DEFAULT 1 NOT NULL,
	`cursor_event_id` integer DEFAULT 0 NOT NULL,
	`summary` text,
	`last_processed_event_id` integer DEFAULT 0 NOT NULL,
	`offline` integer DEFAULT false NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
INSERT INTO `chat_windows` (`chat_id`, `window_epoch_id`, `cursor_event_id`, `summary`, `last_processed_event_id`, `offline`, `updated_at`)
WITH all_chats AS (
	SELECT `chat_id` FROM `chat_settings`
	UNION
	SELECT `chat_id` FROM `agent_sessions` WHERE `role` = 'primary'
	UNION
	SELECT `chat_id` FROM `compactions`
	UNION
	SELECT `chat_id` FROM `probe_logs`
),
latest_primary AS (
	SELECT s.`chat_id`, s.`cursor_ms`, s.`seed_summary`, s.`updated_at`
	FROM `agent_sessions` s
	WHERE s.`role` = 'primary'
		AND s.`id` = (
			SELECT s2.`id` FROM `agent_sessions` s2
			WHERE s2.`chat_id` = s.`chat_id` AND s2.`role` = 'primary'
			ORDER BY s2.`active` DESC, s2.`id` DESC
			LIMIT 1
		)
),
primary_watermark AS (
	SELECT `chat_id`, MAX(`last_fed_event_id`) AS `max_fed_event_id`, MAX(`updated_at`) AS `max_updated_at`
	FROM `agent_sessions`
	WHERE `role` = 'primary'
	GROUP BY `chat_id`
),
probe_watermark AS (
	SELECT `chat_id`, MAX(`fed_up_to_event_id`) AS `max_fed_event_id`, MAX(`created_at`) AS `max_created_at`
	FROM `probe_logs`
	GROUP BY `chat_id`
),
latest_compaction AS (
	SELECT c.`chat_id`, c.`new_cursor_ms`, c.`summary`, c.`created_at`,
		(SELECT COUNT(*) FROM `compactions` c3 WHERE c3.`chat_id` = c.`chat_id`) AS `compaction_count`
	FROM `compactions` c
	WHERE c.`id` = (
		SELECT MAX(c2.`id`) FROM `compactions` c2 WHERE c2.`chat_id` = c.`chat_id`
	)
),
resolved AS (
	SELECT
		ac.`chat_id` AS `chat_id`,
		1 + COALESCE(lc.`compaction_count`, 0) AS `window_epoch_id`,
		COALESCE(lp.`cursor_ms`, lc.`new_cursor_ms`, 0) AS `cursor_ms`,
		COALESCE(lp.`seed_summary`, lc.`summary`) AS `summary`,
		MAX(
			COALESCE(cs.`last_processed_event_id`, 0),
			COALESCE(pw.`max_fed_event_id`, 0),
			COALESCE(prw.`max_fed_event_id`, 0)
		) AS `last_processed_event_id`,
		COALESCE(cs.`offline`, 0) AS `offline`,
		MAX(
			COALESCE(cs.`updated_at`, 0),
			COALESCE(pw.`max_updated_at`, 0),
			COALESCE(lc.`created_at`, 0),
			COALESCE(prw.`max_created_at`, 0)
		) AS `updated_at`
	FROM all_chats ac
	LEFT JOIN `chat_settings` cs ON cs.`chat_id` = ac.`chat_id`
	LEFT JOIN latest_primary lp ON lp.`chat_id` = ac.`chat_id`
	LEFT JOIN primary_watermark pw ON pw.`chat_id` = ac.`chat_id`
	LEFT JOIN probe_watermark prw ON prw.`chat_id` = ac.`chat_id`
	LEFT JOIN latest_compaction lc ON lc.`chat_id` = ac.`chat_id`
)
SELECT
	r.`chat_id`,
	r.`window_epoch_id`,
	CASE
		WHEN r.`cursor_ms` <= 0 THEN 0
		ELSE COALESCE(
			(SELECT MIN(e.`id`) FROM `events` e WHERE e.`chat_id` = r.`chat_id` AND e.`received_at` >= r.`cursor_ms`),
			(SELECT COALESCE(MAX(e.`id`), 0) + 1 FROM `events` e WHERE e.`chat_id` = r.`chat_id`)
		)
	END AS `cursor_event_id`,
	r.`summary`,
	r.`last_processed_event_id`,
	r.`offline`,
	r.`updated_at`
FROM resolved r;
--> statement-breakpoint
CREATE TABLE `custom_emojis` (
	`custom_emoji_id` text PRIMARY KEY NOT NULL,
	`status` text NOT NULL,
	`thumbnail_webp` text,
	`width` integer,
	`height` integer,
	`pack` text,
	`duration_sec` real,
	`frame_timestamps` text,
	`error` text,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `subagent_events` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`chat_id` text NOT NULL,
	`subagent_id` text NOT NULL,
	`payload` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
INSERT INTO `subagent_events` (`id`, `chat_id`, `subagent_id`, `payload`, `created_at`)
SELECT
	`id`,
	`chat_id`,
	`subagent_id`,
	CASE
		WHEN `message_type` = 'task' THEN json_object('type', 'start')
		WHEN `message_type` = 'status_request' THEN json_object('type', 'status_request', 'message', `content`)
		ELSE json_object('type', 'instruction', 'message', `content`)
	END,
	`created_at`
FROM `subagent_messages`
ORDER BY `id` ASC;
--> statement-breakpoint
CREATE INDEX `subagent_events_chat_subagent_id_idx` ON `subagent_events` (`chat_id`,`subagent_id`,`id`);
--> statement-breakpoint
CREATE TABLE `__new_compactions` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`chat_id` text NOT NULL,
	`window_epoch_id` integer DEFAULT 1 NOT NULL,
	`old_cursor_event_id` integer NOT NULL,
	`new_cursor_event_id` integer NOT NULL,
	`summary` text NOT NULL,
	`input_tokens` integer DEFAULT 0 NOT NULL,
	`output_tokens` integer DEFAULT 0 NOT NULL,
	`cache_read_tokens` integer DEFAULT 0 NOT NULL,
	`cache_write_tokens` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
INSERT INTO `__new_compactions` (
	`id`, `chat_id`, `window_epoch_id`, `old_cursor_event_id`, `new_cursor_event_id`,
	`summary`, `input_tokens`, `output_tokens`, `cache_read_tokens`, `cache_write_tokens`, `created_at`
)
SELECT
	c.`id`,
	c.`chat_id`,
	1 + (SELECT COUNT(*) FROM `compactions` c2 WHERE c2.`chat_id` = c.`chat_id` AND c2.`id` <= c.`id`),
	CASE
		WHEN c.`old_cursor_ms` <= 0 THEN 0
		ELSE COALESCE(
			(SELECT MIN(e.`id`) FROM `events` e WHERE e.`chat_id` = c.`chat_id` AND e.`received_at` >= c.`old_cursor_ms`),
			(SELECT COALESCE(MAX(e.`id`), 0) + 1 FROM `events` e WHERE e.`chat_id` = c.`chat_id`)
		)
	END,
	CASE
		WHEN c.`new_cursor_ms` <= 0 THEN 0
		ELSE COALESCE(
			(SELECT MIN(e.`id`) FROM `events` e WHERE e.`chat_id` = c.`chat_id` AND e.`received_at` >= c.`new_cursor_ms`),
			(SELECT COALESCE(MAX(e.`id`), 0) + 1 FROM `events` e WHERE e.`chat_id` = c.`chat_id`)
		)
	END,
	c.`summary`,
	c.`input_tokens`,
	c.`output_tokens`,
	c.`cache_read_tokens`,
	c.`cache_write_tokens`,
	c.`created_at`
FROM `compactions` c;
--> statement-breakpoint
DROP TABLE `compactions`;
--> statement-breakpoint
ALTER TABLE `__new_compactions` RENAME TO `compactions`;
--> statement-breakpoint
CREATE INDEX `compactions_chat_id_idx` ON `compactions` (`chat_id`);
--> statement-breakpoint
CREATE TABLE `__new_subagents` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`chat_id` text NOT NULL,
	`subagent_id` text NOT NULL,
	`status` text NOT NULL,
	`preset` text,
	`config_snapshot` text NOT NULL,
	`task` text NOT NULL,
	`context` text,
	`expected_output` text,
	`window_summary` text,
	`error_message` text,
	`cursor_event_id` integer DEFAULT 0 NOT NULL,
	`last_processed_event_id` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`finalized_at` integer
);
--> statement-breakpoint
INSERT INTO `__new_subagents` (
	`id`, `chat_id`, `subagent_id`, `status`, `preset`, `config_snapshot`,
	`task`, `context`, `expected_output`, `window_summary`, `error_message`,
	`cursor_event_id`, `last_processed_event_id`, `created_at`, `updated_at`, `finalized_at`
)
SELECT
	`id`,
	`chat_id`,
	`subagent_id`,
	CASE WHEN `status` IN ('running', 'idle') THEN 'active' ELSE `status` END,
	`preset`,
	json_object(
		'backendRef',
		json_object(
			'kind', json_extract(`config_snapshot`, '$.backendRef.kind'),
			'key', COALESCE(
				json_extract(`config_snapshot`, '$.backendRef.key'),
				json_extract(`config_snapshot`, '$.backendRef.modelKey'),
				json_extract(`config_snapshot`, '$.backendRef.acpKey')
			)
		),
		'toolNames', json(COALESCE(json_extract(`config_snapshot`, '$.toolNames'), '[]'))
	),
	`task`,
	`context`,
	`expected_output`,
	(
		SELECT s.`seed_summary`
		FROM `agent_sessions` s
		WHERE s.`chat_id` = `subagents`.`chat_id`
			AND s.`role` = ('subagent:' || `subagents`.`subagent_id`)
		ORDER BY s.`active` DESC, s.`id` DESC
		LIMIT 1
	),
	CASE
		WHEN `status` IN ('finalized', 'killed') THEN NULL
		WHEN `status` = 'failed' THEN COALESCE(NULLIF(`error_message`, ''), 'unknown error')
		ELSE `error_message`
	END,
	CASE
		WHEN COALESCE(`compacted_up_to_message_id`, 0) > 0 THEN `compacted_up_to_message_id` + 1
		ELSE 0
	END,
	MAX(
		COALESCE((
			SELECT MAX(sm.`id`)
			FROM `subagent_messages` sm
			WHERE sm.`chat_id` = `subagents`.`chat_id`
				AND sm.`subagent_id` = `subagents`.`subagent_id`
				AND sm.`delivered_at` IS NOT NULL
		), 0),
		COALESCE((
			SELECT MAX(s.`last_fed_event_id`)
			FROM `agent_sessions` s
			WHERE s.`chat_id` = `subagents`.`chat_id`
				AND s.`role` = ('subagent:' || `subagents`.`subagent_id`)
		), 0)
	),
	`created_at`,
	`updated_at`,
	CASE WHEN `status` IN ('running', 'idle') THEN NULL ELSE COALESCE(`finalized_at`, `updated_at`) END
FROM `subagents`;
--> statement-breakpoint
DROP TABLE `subagents`;
--> statement-breakpoint
ALTER TABLE `__new_subagents` RENAME TO `subagents`;
--> statement-breakpoint
CREATE UNIQUE INDEX `subagents_chat_subagent_id_idx` ON `subagents` (`chat_id`,`subagent_id`);
--> statement-breakpoint
CREATE INDEX `subagents_chat_status_idx` ON `subagents` (`chat_id`,`status`);
--> statement-breakpoint
DROP TABLE `agent_session_entries`;
--> statement-breakpoint
DROP TABLE `agent_sessions`;
--> statement-breakpoint
DROP TABLE `chat_settings`;
--> statement-breakpoint
DROP TABLE `subagent_messages`;
--> statement-breakpoint
CREATE TABLE `agent_sessions` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`chat_id` text NOT NULL,
	`role` text DEFAULT 'primary' NOT NULL,
	`backend_kind` text NOT NULL,
	`model_name` text DEFAULT '' NOT NULL,
	`system_hash` text DEFAULT '' NOT NULL,
	`backend_state` text,
	`last_fed_cursor` integer DEFAULT 0 NOT NULL,
	`last_input_tokens` integer DEFAULT 0 NOT NULL,
	`active_image_count` integer DEFAULT 0 NOT NULL,
	`step_count` integer DEFAULT 0 NOT NULL,
	`turn_state` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `agent_sessions_chat_role_idx` ON `agent_sessions` (`chat_id`,`role`);
--> statement-breakpoint
CREATE TABLE `agent_session_chunks` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`session_id` integer NOT NULL,
	`payload` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`session_id`) REFERENCES `agent_sessions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `agent_session_chunks_session_id_idx` ON `agent_session_chunks` (`session_id`,`id`);
--> statement-breakpoint
DROP INDEX `events_chat_received_id_idx`;
--> statement-breakpoint
CREATE INDEX `events_chat_type_id_idx` ON `events` (`chat_id`,`type`,`id`);
--> statement-breakpoint
DROP INDEX `probe_logs_chat_id_idx`;
--> statement-breakpoint
ALTER TABLE `probe_logs` ADD `window_epoch_id` integer DEFAULT 1 NOT NULL;
--> statement-breakpoint
UPDATE `probe_logs`
SET
	`decision` = CASE WHEN `decision` IN ('send_message', 'any') THEN 'act' ELSE `decision` END,
	`window_epoch_id` = 1 + (
		SELECT COUNT(*)
		FROM `compactions` c
		WHERE c.`chat_id` = `probe_logs`.`chat_id`
			AND c.`created_at` <= `probe_logs`.`requested_at`
	);
--> statement-breakpoint
CREATE INDEX `probe_logs_chat_epoch_idx` ON `probe_logs` (`chat_id`,`window_epoch_id`);
--> statement-breakpoint
CREATE TABLE `__new_media_descriptions` (
	`hash` text PRIMARY KEY NOT NULL,
	`alt_text` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
INSERT INTO `__new_media_descriptions` (`hash`, `alt_text`, `created_at`)
SELECT `hash`, `alt_text`, `created_at` FROM `media_descriptions`;
--> statement-breakpoint
DROP TABLE `media_descriptions`;
--> statement-breakpoint
ALTER TABLE `__new_media_descriptions` RENAME TO `media_descriptions`;
