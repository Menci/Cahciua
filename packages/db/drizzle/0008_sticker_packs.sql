CREATE TABLE `sticker_pack_sheets` (
	`pack_id` text NOT NULL,
	`page` integer NOT NULL,
	`width` integer NOT NULL,
	`height` integer NOT NULL,
	`sticker_numbers` text NOT NULL,
	`image_webp` text NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`pack_id`) REFERENCES `sticker_packs`(`pack_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `sticker_pack_sheets_pack_page_idx` ON `sticker_pack_sheets` (`pack_id`,`page`);--> statement-breakpoint
CREATE TABLE `sticker_packs` (
	`pack_id` text PRIMARY KEY NOT NULL,
	`title` text NOT NULL,
	`remote_hash` integer NOT NULL,
	`thumb_version` integer,
	`stickers` text NOT NULL,
	`animated_count` integer DEFAULT 0 NOT NULL,
	`page_count` integer DEFAULT 1 NOT NULL,
	`summary` text NOT NULL,
	`favorite` integer DEFAULT false NOT NULL,
	`favorited_at` integer,
	`last_used_at` integer,
	`synced_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `sticker_packs_favorite_recency_idx` ON `sticker_packs` (`favorite`,`last_used_at`);--> statement-breakpoint
ALTER TABLE `chat_windows` ADD `sticker_packs_snapshot` text;--> statement-breakpoint
ALTER TABLE `custom_emojis` ADD `pack_id` text;