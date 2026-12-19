CREATE TABLE `codemode_store` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`chat_id` text NOT NULL,
	`scope_key` text NOT NULL,
	`key` text NOT NULL,
	`value_json` text NOT NULL,
	`byte_size` integer NOT NULL,
	`last_accessed_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `codemode_store_scope_key_idx` ON `codemode_store` (`chat_id`,`scope_key`,`key`);--> statement-breakpoint
CREATE INDEX `codemode_store_lru_idx` ON `codemode_store` (`chat_id`,`scope_key`,`last_accessed_at`,`id`);