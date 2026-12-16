CREATE TABLE `agent_steps` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`chat_id` text NOT NULL,
	`role` text DEFAULT 'primary' NOT NULL,
	`backend_kind` text DEFAULT '' NOT NULL,
	`model_name` text DEFAULT '' NOT NULL,
	`requested_at` integer NOT NULL,
	`duration_ms` integer DEFAULT 0 NOT NULL,
	`fed_up_to_cursor` integer DEFAULT 0 NOT NULL,
	`text` text DEFAULT '' NOT NULL,
	`reasoning` text,
	`tool_calls` text NOT NULL,
	`input_tokens` integer DEFAULT 0 NOT NULL,
	`output_tokens` integer DEFAULT 0 NOT NULL,
	`cache_read_tokens` integer DEFAULT 0 NOT NULL,
	`cache_write_tokens` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `agent_steps_chat_role_requested_idx` ON `agent_steps` (`chat_id`,`role`,`requested_at`);--> statement-breakpoint
CREATE INDEX `agent_steps_model_requested_idx` ON `agent_steps` (`model_name`,`requested_at`);--> statement-breakpoint
ALTER TABLE `compactions` ADD `model_name` text DEFAULT '' NOT NULL;