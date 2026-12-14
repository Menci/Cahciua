CREATE TABLE `subagent_messages` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`chat_id` text NOT NULL,
	`subagent_id` text NOT NULL,
	`message_type` text NOT NULL,
	`content` text NOT NULL,
	`created_at` integer NOT NULL,
	`delivered_at` integer
);
--> statement-breakpoint
CREATE INDEX `subagent_messages_chat_subagent_id_idx` ON `subagent_messages` (`chat_id`,`subagent_id`,`id`);--> statement-breakpoint
CREATE INDEX `subagent_messages_chat_subagent_delivered_idx` ON `subagent_messages` (`chat_id`,`subagent_id`,`delivered_at`);--> statement-breakpoint
CREATE TABLE `subagents` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`chat_id` text NOT NULL,
	`subagent_id` text NOT NULL,
	`status` text NOT NULL,
	`preset` text,
	`backend` text NOT NULL,
	`config_snapshot` text NOT NULL,
	`task` text NOT NULL,
	`context` text,
	`expected_output` text,
	`error_message` text,
	`compacted_up_to_message_id` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`finalized_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `subagents_chat_subagent_id_idx` ON `subagents` (`chat_id`,`subagent_id`);--> statement-breakpoint
CREATE INDEX `subagents_chat_status_idx` ON `subagents` (`chat_id`,`status`);--> statement-breakpoint
ALTER TABLE `agent_sessions` ADD `activation_action` text;