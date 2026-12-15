CREATE TABLE `chat_memory_revisions` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`chat_id` text NOT NULL,
	`after_event_id` integer NOT NULL,
	`content` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `chat_memory_revisions_chat_event_idx` ON `chat_memory_revisions` (`chat_id`,`after_event_id`,`id`);--> statement-breakpoint
CREATE TABLE `user_memory_revisions` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`user_id` text NOT NULL,
	`content` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `user_memory_revisions_user_id_idx` ON `user_memory_revisions` (`user_id`,`id`);