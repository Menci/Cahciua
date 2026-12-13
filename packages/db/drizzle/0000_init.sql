CREATE TABLE `agent_session_entries` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`session_id` integer NOT NULL,
	`seq` integer NOT NULL,
	`model_name` text DEFAULT '' NOT NULL,
	`entry` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`session_id`) REFERENCES `agent_sessions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `agent_session_entries_session_seq_idx` ON `agent_session_entries` (`session_id`,`seq`);--> statement-breakpoint
CREATE TABLE `agent_sessions` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`chat_id` text NOT NULL,
	`role` text DEFAULT 'primary' NOT NULL,
	`adapter_kind` text NOT NULL,
	`model_name` text DEFAULT '' NOT NULL,
	`system_hash` text DEFAULT '' NOT NULL,
	`provider_session_id` text,
	`cursor_ms` integer DEFAULT 0 NOT NULL,
	`seed_summary` text,
	`last_fed_event_id` integer DEFAULT 0 NOT NULL,
	`last_input_tokens` integer DEFAULT 0 NOT NULL,
	`interrupted` integer DEFAULT false NOT NULL,
	`needs_seed` integer DEFAULT true NOT NULL,
	`active` integer DEFAULT true NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `agent_sessions_chat_role_active_idx` ON `agent_sessions` (`chat_id`,`role`,`active`);--> statement-breakpoint
CREATE TABLE `background_tasks` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`session_id` text NOT NULL,
	`type_name` text NOT NULL,
	`intention` text,
	`timeout_ms` integer NOT NULL,
	`completed` integer DEFAULT false NOT NULL,
	`params` text NOT NULL,
	`checkpoint` text,
	`started_ms` integer NOT NULL,
	`last_updated_ms` integer NOT NULL,
	`final_summary` text,
	`full_output_path` text
);
--> statement-breakpoint
CREATE INDEX `background_tasks_session_idx` ON `background_tasks` (`session_id`);--> statement-breakpoint
CREATE INDEX `background_tasks_completed_idx` ON `background_tasks` (`completed`);--> statement-breakpoint
CREATE TABLE `compactions` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`chat_id` text NOT NULL,
	`from_session_id` integer,
	`to_session_id` integer,
	`old_cursor_ms` integer NOT NULL,
	`new_cursor_ms` integer NOT NULL,
	`summary` text NOT NULL,
	`input_tokens` integer DEFAULT 0 NOT NULL,
	`output_tokens` integer DEFAULT 0 NOT NULL,
	`cache_read_tokens` integer DEFAULT 0 NOT NULL,
	`cache_write_tokens` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `compactions_chat_id_idx` ON `compactions` (`chat_id`);--> statement-breakpoint
CREATE TABLE `events` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`chat_id` text NOT NULL,
	`type` text NOT NULL,
	`received_at` integer NOT NULL,
	`timestamp` integer NOT NULL,
	`utc_offset_min` integer NOT NULL,
	`message_id` text,
	`sender_id` text,
	`is_self_sent` integer DEFAULT false NOT NULL,
	`payload` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `events_chat_received_id_idx` ON `events` (`chat_id`,`received_at`,`id`);--> statement-breakpoint
CREATE INDEX `events_chat_message_idx` ON `events` (`chat_id`,`message_id`);--> statement-breakpoint
CREATE TABLE `media_descriptions` (
	`hash` text PRIMARY KEY NOT NULL,
	`alt_text` text NOT NULL,
	`sticker_set_name` text,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `messages` (
	`chat_id` text NOT NULL,
	`message_id` text NOT NULL,
	`sender_id` text,
	`date` integer NOT NULL,
	`edit_date` integer,
	`text` text,
	`reply_to_message_id` text,
	`attachments` text,
	`raw` text NOT NULL,
	`deleted_at` integer,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`sender_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `messages_chat_message_idx` ON `messages` (`chat_id`,`message_id`);--> statement-breakpoint
CREATE TABLE `probe_logs` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`chat_id` text NOT NULL,
	`requested_at` integer NOT NULL,
	`fed_up_to_event_id` integer NOT NULL,
	`decision` text NOT NULL,
	`reason` text,
	`model_name` text DEFAULT '' NOT NULL,
	`input_tokens` integer DEFAULT 0 NOT NULL,
	`output_tokens` integer DEFAULT 0 NOT NULL,
	`cache_read_tokens` integer DEFAULT 0 NOT NULL,
	`cache_write_tokens` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `probe_logs_chat_id_idx` ON `probe_logs` (`chat_id`);--> statement-breakpoint
CREATE TABLE `users` (
	`id` text PRIMARY KEY NOT NULL,
	`first_name` text NOT NULL,
	`last_name` text,
	`username` text,
	`is_bot` integer NOT NULL,
	`updated_at` integer NOT NULL
);
