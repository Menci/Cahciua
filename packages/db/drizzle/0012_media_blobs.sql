CREATE TABLE `media_blobs` (
	`hash` text PRIMARY KEY NOT NULL,
	`data_webp` blob NOT NULL,
	`created_at` integer NOT NULL
);--> statement-breakpoint
INSERT OR IGNORE INTO `media_blobs` (`hash`, `data_webp`, `created_at`)
SELECT
  cahciua_sha256_b64(json_extract(je.value, '$.thumbnailWebp')),
  cahciua_b64_decode(json_extract(je.value, '$.thumbnailWebp')),
  `events`.`received_at`
FROM `events`, json_each(`events`.`payload`, '$.attachments') AS je
WHERE `events`.`type` IN ('message', 'edit')
  AND json_type(`events`.`payload`, '$.attachments') = 'array'
  AND json_type(je.value, '$.thumbnailWebp') = 'text'
  AND length(json_extract(je.value, '$.thumbnailWebp')) > 0;--> statement-breakpoint
INSERT OR IGNORE INTO `media_blobs` (`hash`, `data_webp`, `created_at`)
SELECT
  cahciua_sha256_b64(json_extract(je.value, '$.image.thumbnailWebp')),
  cahciua_b64_decode(json_extract(je.value, '$.image.thumbnailWebp')),
  `events`.`received_at`
FROM `events`, json_each(`events`.`payload`, '$.linkPreviews') AS je
WHERE `events`.`type` IN ('message', 'edit', 'message_enrich')
  AND json_type(`events`.`payload`, '$.linkPreviews') = 'array'
  AND json_type(je.value, '$.image.thumbnailWebp') = 'text'
  AND length(json_extract(je.value, '$.image.thumbnailWebp')) > 0;--> statement-breakpoint
INSERT OR IGNORE INTO `media_blobs` (`hash`, `data_webp`, `created_at`)
SELECT
  cahciua_sha256_b64(json_extract(je.value, '$.thumbnailWebp')),
  cahciua_b64_decode(json_extract(je.value, '$.thumbnailWebp')),
  `events`.`received_at`
FROM `events`, json_each(`events`.`payload`, '$.result') AS je
WHERE `events`.`type` = 'tool_call'
  AND json_type(`events`.`payload`, '$.result') = 'array'
  AND json_type(je.value, '$.thumbnailWebp') = 'text'
  AND length(json_extract(je.value, '$.thumbnailWebp')) > 0;--> statement-breakpoint
INSERT OR IGNORE INTO `media_blobs` (`hash`, `data_webp`, `created_at`)
SELECT
  cahciua_sha256_b64(json_extract(je.value, '$.thumbnailWebp')),
  cahciua_b64_decode(json_extract(je.value, '$.thumbnailWebp')),
  `subagent_events`.`created_at`
FROM `subagent_events`, json_each(`subagent_events`.`payload`, '$.result') AS je
WHERE json_type(`subagent_events`.`payload`, '$.result') = 'array'
  AND json_type(je.value, '$.thumbnailWebp') = 'text'
  AND length(json_extract(je.value, '$.thumbnailWebp')) > 0;--> statement-breakpoint
UPDATE `events`
SET `payload` = json_set(
  `payload`,
  '$.attachments',
  json((
    SELECT json_group_array(
      CASE
        WHEN json_type(elem.value, '$.thumbnailWebp') = 'text'
          AND length(json_extract(elem.value, '$.thumbnailWebp')) > 0
        THEN json(json_remove(
          json_set(elem.value, '$.thumbnailHash', cahciua_sha256_b64(json_extract(elem.value, '$.thumbnailWebp'))),
          '$.thumbnailWebp'
        ))
        WHEN json_type(elem.value, '$.thumbnailWebp') IS NOT NULL
        THEN json(json_remove(elem.value, '$.thumbnailWebp'))
        ELSE json(elem.value)
      END
    )
    FROM (
      SELECT je.value
      FROM json_each(`events`.`payload`, '$.attachments') AS je
      ORDER BY CAST(je.key AS INTEGER)
    ) AS elem
  ))
)
WHERE `type` IN ('message', 'edit')
  AND json_type(`payload`, '$.attachments') = 'array'
  AND EXISTS (
    SELECT 1 FROM json_each(`events`.`payload`, '$.attachments') AS je
    WHERE json_type(je.value, '$.thumbnailWebp') IS NOT NULL
  );--> statement-breakpoint
UPDATE `events`
SET `payload` = json_set(
  `payload`,
  '$.linkPreviews',
  json((
    SELECT json_group_array(
      CASE
        WHEN json_type(elem.value, '$.image.thumbnailWebp') = 'text'
          AND length(json_extract(elem.value, '$.image.thumbnailWebp')) > 0
        THEN json(json_remove(
          json_set(elem.value, '$.image.thumbnailHash', cahciua_sha256_b64(json_extract(elem.value, '$.image.thumbnailWebp'))),
          '$.image.thumbnailWebp'
        ))
        WHEN json_type(elem.value, '$.image.thumbnailWebp') IS NOT NULL
        THEN json(json_remove(elem.value, '$.image.thumbnailWebp'))
        ELSE json(elem.value)
      END
    )
    FROM (
      SELECT je.value
      FROM json_each(`events`.`payload`, '$.linkPreviews') AS je
      ORDER BY CAST(je.key AS INTEGER)
    ) AS elem
  ))
)
WHERE `type` IN ('message', 'edit', 'message_enrich')
  AND json_type(`payload`, '$.linkPreviews') = 'array'
  AND EXISTS (
    SELECT 1 FROM json_each(`events`.`payload`, '$.linkPreviews') AS je
    WHERE json_type(je.value, '$.image.thumbnailWebp') IS NOT NULL
  );--> statement-breakpoint
UPDATE `events`
SET `payload` = json_set(
  `payload`,
  '$.result',
  json((
    SELECT json_group_array(
      CASE
        WHEN json_type(elem.value, '$.thumbnailWebp') = 'text'
          AND length(json_extract(elem.value, '$.thumbnailWebp')) > 0
        THEN json(json_remove(
          json_set(elem.value, '$.thumbnailHash', cahciua_sha256_b64(json_extract(elem.value, '$.thumbnailWebp'))),
          '$.thumbnailWebp'
        ))
        WHEN json_type(elem.value, '$.thumbnailWebp') IS NOT NULL
        THEN json(json_remove(elem.value, '$.thumbnailWebp'))
        ELSE json(elem.value)
      END
    )
    FROM (
      SELECT je.value
      FROM json_each(`events`.`payload`, '$.result') AS je
      ORDER BY CAST(je.key AS INTEGER)
    ) AS elem
  ))
)
WHERE `type` = 'tool_call'
  AND json_type(`payload`, '$.result') = 'array'
  AND EXISTS (
    SELECT 1 FROM json_each(`events`.`payload`, '$.result') AS je
    WHERE json_type(je.value, '$.thumbnailWebp') IS NOT NULL
  );--> statement-breakpoint
UPDATE `subagent_events`
SET `payload` = json_set(
  `payload`,
  '$.result',
  json((
    SELECT json_group_array(
      CASE
        WHEN json_type(elem.value, '$.thumbnailWebp') = 'text'
          AND length(json_extract(elem.value, '$.thumbnailWebp')) > 0
        THEN json(json_remove(
          json_set(elem.value, '$.thumbnailHash', cahciua_sha256_b64(json_extract(elem.value, '$.thumbnailWebp'))),
          '$.thumbnailWebp'
        ))
        WHEN json_type(elem.value, '$.thumbnailWebp') IS NOT NULL
        THEN json(json_remove(elem.value, '$.thumbnailWebp'))
        ELSE json(elem.value)
      END
    )
    FROM (
      SELECT je.value
      FROM json_each(`subagent_events`.`payload`, '$.result') AS je
      ORDER BY CAST(je.key AS INTEGER)
    ) AS elem
  ))
)
WHERE json_type(`payload`, '$.result') = 'array'
  AND EXISTS (
    SELECT 1 FROM json_each(`subagent_events`.`payload`, '$.result') AS je
    WHERE json_type(je.value, '$.thumbnailWebp') IS NOT NULL
  );
