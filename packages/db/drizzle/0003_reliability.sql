CREATE TABLE `tool_outputs` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`chat_id` text NOT NULL,
	`tool_name` text NOT NULL,
	`content` text NOT NULL,
	`byte_length` integer NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `tool_outputs_chat_id_idx` ON `tool_outputs` (`chat_id`,`id`);--> statement-breakpoint
ALTER TABLE `agent_sessions` ADD `active_image_count` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX `events_chat_id_idx` ON `events` (`chat_id`,`id`);