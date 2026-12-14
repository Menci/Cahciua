CREATE TABLE `chat_settings` (
	`chat_id` text PRIMARY KEY NOT NULL,
	`offline` integer DEFAULT false NOT NULL,
	`last_processed_event_id` integer DEFAULT 0 NOT NULL,
	`updated_at` integer NOT NULL
);
