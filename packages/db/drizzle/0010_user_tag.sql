UPDATE `events`
SET `payload` = json_remove(
  json_set(`payload`, '$.sender.tag', json_extract(`payload`, '$.sender.rank')),
  '$.sender.rank'
)
WHERE json_type(`payload`, '$.sender.rank') IS NOT NULL;--> statement-breakpoint
UPDATE `events`
SET `payload` = json_remove(
  json_set(`payload`, '$.actor.tag', json_extract(`payload`, '$.actor.rank')),
  '$.actor.rank'
)
WHERE json_type(`payload`, '$.actor.rank') IS NOT NULL;--> statement-breakpoint
UPDATE `events`
SET `payload` = json_remove(
  json_set(`payload`, '$.profile.pinnedMessage.sender.tag', json_extract(`payload`, '$.profile.pinnedMessage.sender.rank')),
  '$.profile.pinnedMessage.sender.rank'
)
WHERE `type` = 'chat_profile'
  AND json_type(`payload`, '$.profile.pinnedMessage.sender.rank') IS NOT NULL;--> statement-breakpoint
UPDATE `events`
SET `payload` = json_remove(
  json_set(`payload`, '$.forwardInfo.sender.tag', json_extract(`payload`, '$.forwardInfo.sender.rank')),
  '$.forwardInfo.sender.rank'
)
WHERE `type` = 'message'
  AND json_type(`payload`, '$.forwardInfo.sender.rank') IS NOT NULL;--> statement-breakpoint
UPDATE `events`
SET `payload` = json_remove(
  json_set(`payload`, '$.externalReply.origin.sender.tag', json_extract(`payload`, '$.externalReply.origin.sender.rank')),
  '$.externalReply.origin.sender.rank'
)
WHERE `type` = 'message'
  AND json_type(`payload`, '$.externalReply.origin.sender.rank') IS NOT NULL;--> statement-breakpoint
UPDATE `events`
SET `payload` = json_remove(
  json_set(`payload`, '$.action.member.tag', json_extract(`payload`, '$.action.member.rank')),
  '$.action.member.rank'
)
WHERE `type` = 'service'
  AND json_type(`payload`, '$.action.member.rank') IS NOT NULL;--> statement-breakpoint
UPDATE `events`
SET `payload` = json_set(
  `payload`,
  '$.action.members',
  json((
    SELECT json_group_array(
      CASE
        WHEN json_type(elem.value, '$.rank') IS NOT NULL
        THEN json(json_remove(json_set(elem.value, '$.tag', json_extract(elem.value, '$.rank')), '$.rank'))
        ELSE json(elem.value)
      END
    )
    FROM (
      SELECT je.value
      FROM json_each(`events`.`payload`, '$.action.members') AS je
      ORDER BY CAST(je.key AS INTEGER)
    ) AS elem
  ))
)
WHERE `type` = 'service'
  AND json_type(`payload`, '$.action.members') = 'array'
  AND EXISTS (
    SELECT 1 FROM json_each(`events`.`payload`, '$.action.members') AS je
    WHERE json_type(je.value, '$.rank') IS NOT NULL
  );--> statement-breakpoint
UPDATE `events`
SET `payload` = json_set(
  `payload`,
  '$.initialReactions',
  json((
    SELECT json_group_array(
      CASE
        WHEN json_type(elem.value, '$.actor.rank') IS NOT NULL
        THEN json(json_remove(json_set(elem.value, '$.actor.tag', json_extract(elem.value, '$.actor.rank')), '$.actor.rank'))
        ELSE json(elem.value)
      END
    )
    FROM (
      SELECT je.value
      FROM json_each(`events`.`payload`, '$.initialReactions') AS je
      ORDER BY CAST(je.key AS INTEGER)
    ) AS elem
  ))
)
WHERE `type` = 'message'
  AND json_type(`payload`, '$.initialReactions') = 'array'
  AND EXISTS (
    SELECT 1 FROM json_each(`events`.`payload`, '$.initialReactions') AS je
    WHERE json_type(je.value, '$.actor.rank') IS NOT NULL
  );--> statement-breakpoint
UPDATE `events`
SET `payload` = json_set(
  `payload`,
  '$.added',
  json((
    SELECT json_group_array(
      CASE
        WHEN json_type(elem.value, '$.actor.rank') IS NOT NULL
        THEN json(json_remove(json_set(elem.value, '$.actor.tag', json_extract(elem.value, '$.actor.rank')), '$.actor.rank'))
        ELSE json(elem.value)
      END
    )
    FROM (
      SELECT je.value
      FROM json_each(`events`.`payload`, '$.added') AS je
      ORDER BY CAST(je.key AS INTEGER)
    ) AS elem
  ))
)
WHERE `type` = 'reaction'
  AND json_type(`payload`, '$.added') = 'array'
  AND EXISTS (
    SELECT 1 FROM json_each(`events`.`payload`, '$.added') AS je
    WHERE json_type(je.value, '$.actor.rank') IS NOT NULL
  );--> statement-breakpoint
UPDATE `events`
SET `payload` = json_set(
  `payload`,
  '$.removed',
  json((
    SELECT json_group_array(
      CASE
        WHEN json_type(elem.value, '$.actor.rank') IS NOT NULL
        THEN json(json_remove(json_set(elem.value, '$.actor.tag', json_extract(elem.value, '$.actor.rank')), '$.actor.rank'))
        ELSE json(elem.value)
      END
    )
    FROM (
      SELECT je.value
      FROM json_each(`events`.`payload`, '$.removed') AS je
      ORDER BY CAST(je.key AS INTEGER)
    ) AS elem
  ))
)
WHERE `type` = 'reaction'
  AND json_type(`payload`, '$.removed') = 'array'
  AND EXISTS (
    SELECT 1 FROM json_each(`events`.`payload`, '$.removed') AS je
    WHERE json_type(je.value, '$.actor.rank') IS NOT NULL
  );
