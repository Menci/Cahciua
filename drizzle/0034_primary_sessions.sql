CREATE TABLE `primary_session_entries` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`chat_id` text NOT NULL,
	`generation` integer NOT NULL,
	`seq` integer NOT NULL,
	`model_name` text DEFAULT '' NOT NULL,
	`entry` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `primary_session_entries_chat_gen_seq_idx` ON `primary_session_entries` (`chat_id`,`generation`,`seq`);--> statement-breakpoint
CREATE TABLE `primary_sessions` (
	`chat_id` text PRIMARY KEY NOT NULL,
	`generation` integer DEFAULT 1 NOT NULL,
	`adapter_kind` text NOT NULL,
	`model_name` text DEFAULT '' NOT NULL,
	`system_hash` text DEFAULT '' NOT NULL,
	`provider_session_id` text,
	`compaction_cursor_ms` integer,
	`last_fed_event_id` integer DEFAULT 0 NOT NULL,
	`last_fed_event_ms` integer DEFAULT 0 NOT NULL,
	`needs_seed` integer DEFAULT true NOT NULL,
	`updated_at` integer NOT NULL
);
