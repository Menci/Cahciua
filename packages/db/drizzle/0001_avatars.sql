CREATE TABLE `avatars` (
	`photo_id` text PRIMARY KEY NOT NULL,
	`thumbnail_webp` text NOT NULL,
	`width` integer NOT NULL,
	`height` integer NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
WITH chat_service_events AS MATERIALIZED (
	SELECT
		e.id,
		e.chat_id,
		e.received_at,
		json_extract(e.payload, '$.actor') AS actor_json,
		json_extract(e.payload, '$.action.action') AS action,
		json_extract(e.payload, '$.action.newTitle') AS new_title,
		CAST(json_extract(e.payload, '$.action.messageId') AS TEXT) AS pinned_message_id
	FROM events e
	WHERE e.type = 'service'
		AND json_extract(e.payload, '$.action.action') IN ('chat_renamed', 'chat_photo_changed', 'chat_photo_deleted', 'message_pinned')
),
legacy_chat_events AS (
	SELECT
		e.id,
		e.chat_id,
		e.actor_json,
		(
			SELECT prev.new_title
			FROM chat_service_events prev
			WHERE prev.chat_id = e.chat_id
				AND (prev.received_at < e.received_at OR (prev.received_at = e.received_at AND prev.id <= e.id))
				AND prev.action = 'chat_renamed'
			ORDER BY prev.received_at DESC, prev.id DESC
			LIMIT 1
		) AS latest_title,
		(
			SELECT prev.id
			FROM chat_service_events prev
			WHERE prev.chat_id = e.chat_id
				AND (prev.received_at < e.received_at OR (prev.received_at = e.received_at AND prev.id <= e.id))
				AND prev.action = 'message_pinned'
			ORDER BY prev.received_at DESC, prev.id DESC
			LIMIT 1
		) AS latest_pin_event_id
	FROM chat_service_events e
),
with_pin AS (
	SELECT
		l.id,
		l.chat_id,
		l.actor_json,
		l.latest_title,
		pin_ev.id AS pin_event_id,
		pin_ev.received_at AS pin_received_at,
		pin_ev.pinned_message_id AS latest_pinned_id
	FROM legacy_chat_events l
	LEFT JOIN chat_service_events pin_ev ON pin_ev.id = l.latest_pin_event_id
),
resolved AS (
	SELECT
		l.id,
		l.actor_json,
		l.latest_title,
		CASE
			WHEN l.latest_pinned_id IS NULL THEN NULL
			ELSE json_patch(
				json_object(
					'messageId', l.latest_pinned_id,
					'plainText', COALESCE((
						SELECT json_extract(m.payload, '$.plainText')
						FROM events m
						WHERE m.chat_id = l.chat_id
							AND m.message_id = l.latest_pinned_id
							AND m.type IN ('message', 'edit')
							AND (+m.received_at < l.pin_received_at OR (+m.received_at = l.pin_received_at AND m.id <= l.pin_event_id))
						ORDER BY +m.received_at DESC, +m.id DESC
						LIMIT 1
					), '')
				),
				json_object(
					'sender', json((
						SELECT json_extract(m.payload, '$.sender')
						FROM events m
						WHERE m.chat_id = l.chat_id
							AND m.message_id = l.latest_pinned_id
							AND m.type IN ('message', 'edit')
							AND json_extract(m.payload, '$.sender') IS NOT NULL
							AND (+m.received_at < l.pin_received_at OR (+m.received_at = l.pin_received_at AND m.id <= l.pin_event_id))
						ORDER BY +m.received_at DESC, +m.id DESC
						LIMIT 1
					)),
					'timestampSec', COALESCE(
						(
							SELECT m.timestamp
							FROM events m
							WHERE m.chat_id = l.chat_id
								AND m.message_id = l.latest_pinned_id
								AND m.type = 'message'
								AND (+m.received_at < l.pin_received_at OR (+m.received_at = l.pin_received_at AND m.id <= l.pin_event_id))
							ORDER BY +m.received_at ASC, +m.id ASC
							LIMIT 1
						),
						(
							SELECT m.timestamp
							FROM events m
							WHERE m.chat_id = l.chat_id
								AND m.message_id = l.latest_pinned_id
								AND m.type = 'edit'
								AND (+m.received_at < l.pin_received_at OR (+m.received_at = l.pin_received_at AND m.id <= l.pin_event_id))
							ORDER BY +m.received_at ASC, +m.id ASC
							LIMIT 1
						)
					)
				)
			)
		END AS pinned_json
	FROM with_pin l
)
UPDATE events
SET
	type = 'chat_profile',
	payload = json_patch(
		json_object(
			'type', 'chat_profile',
			'profile', json_patch(
				'{}',
				json_object(
					'title', resolved.latest_title,
					'pinnedMessage', CASE WHEN resolved.pinned_json IS NOT NULL THEN json(resolved.pinned_json) ELSE NULL END
				)
			),
			'origin', 'live'
		),
		json_object(
			'actor', CASE WHEN resolved.actor_json IS NOT NULL THEN json(resolved.actor_json) ELSE NULL END
		)
	)
FROM resolved
WHERE events.id = resolved.id;
