CREATE INDEX `events_chat_type_message_idx` ON `events` (`chat_id`,`type`,`message_id`);--> statement-breakpoint
CREATE INDEX `events_chat_type_sender_id_idx` ON `events` (`chat_id`,`type`,`sender_id`,`id`);--> statement-breakpoint
CREATE INDEX `events_chat_type_timestamp_idx` ON `events` (`chat_id`,`type`,`timestamp`);