UPDATE `events`
SET `payload` = json_set(
  `payload`,
  '$.result',
  json_array(json_object('type', 'text', 'text', json_extract(`payload`, '$.result')))
)
WHERE `type` = 'tool_call'
  AND json_type(`payload`, '$.result') = 'text';
