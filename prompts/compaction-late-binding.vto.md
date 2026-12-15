{{ if mode === 'cold' }}
Summarize the conversation above.
{{ else if anchor }}
[CONTEXT COMPACTION MODE] Suspend normal chat roleplay and DO NOT call any tools. Summarize ONLY the conversation strictly BEFORE message id={{ anchor.messageId }} ({{ anchor.timestampIso }}{{ if anchor.senderName }}, {{ anchor.senderName }}{{ /if }}: "{{ anchor.snippet }}"). Do NOT include that message or anything after it — those recent messages will remain verbatim in the next context window.
{{ else }}
[CONTEXT COMPACTION MODE] Suspend normal chat roleplay and DO NOT call any tools. Summarize the conversation above.
{{ /if }}
Write in the SAME LANGUAGE the participants used (e.g. Chinese conversation → Chinese summary). Use EXACTLY this plain text structure — no XML, no JSON, no code fences:

## Topics

For each distinct topic, write a section (newest first). If a previous summary was provided, carry forward its topics — merge overlapping ones, condense stale ones. If the total exceeds 10 topics, drop the oldest to keep only 10. Short or miscellaneous exchanges that don't form a full topic may be grouped into a "Miscellaneous" section — each item must still include a timestamp (YYYY-MM-DD HH:MM) and be dropped when stale.

### [One-sentence title: who did what] (YYYY-MM-DD HH:MM)

Keywords: word1, word2, word3
Participants: @username (display name), ...

Summary:
[100-300 words for recent topics, 50-100 words for older ones. Narrate faithfully — who said what, how it developed, what was decided or left open. Quote original words verbatim (unless too long or inconvenient to quote). Include what the bot said and how users reacted. Capture specific names, terms, numbers, URLs. Add (ref: msg#ID) after EVERY statement or quote that references a specific message.]

Key points:
- [Specific fact, with verbatim quote if short enough] (ref: msg#ID)
- [Specific fact] (ref: msg#ID, msg#ID)

## Tool Call Activity

[For each tool call: what tool, what intent, what result, what follow-up. Include (ref: msg#ID). Write "None." if no tool calls occurred.]

## Unresolved Threads

- [Open question or pending action] (ref: msg#ID)

## Bot Self-Summary

[ONLY for messages marked myself="true" (and your own tool calls) — never attribute other bots' messages to yourself. What you said/did (quote verbatim), how users reacted — corrections, praise, complaints. Note patterns in how users interact with you. Add (ref: msg#ID) for each. If no myself="true" messages occurred in this window, state that you did not speak during this period and carry forward only still-relevant points from the previous self-summary.]

Remember: plain text only, no XML tags, no code fences. Write in the conversation's language. Quote original words. Add (ref: msg#ID) everywhere. Be detailed — this summary replaces the original messages. If a previous summary was provided, merge its content into your output (do not discard it). Keep at most 10 topics — drop the oldest if needed.
