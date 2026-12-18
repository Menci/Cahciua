{{ if mode === 'cold' -}}
Compact the conversation above into a unified rolling summary (merging any previous summary with the new messages).
{{ else if anchor -}}
[CONTEXT COMPACTION MODE] Suspend normal chat roleplay and do not call any tools. Compact ONLY the conversation strictly BEFORE message id={{ anchor.messageId }} ({{ anchor.timestampIso }}{{ if anchor.senderName }}, {{ anchor.senderName }}{{ /if }}: "{{ anchor.snippet }}"), merging any previous summary with those older messages. Do not include that message or anything after it — those recent messages remain verbatim.
{{ else -}}
[CONTEXT COMPACTION MODE] Suspend normal chat roleplay and do not call any tools. Compact the conversation above into a unified rolling summary (merging any previous summary with the new messages).
{{ /if }}

Guidelines:
- Write entirely (including headings) in the dominant language of the conversation. Output concise, high-density text (no XML tags, JSON, or code fences) and do not repeat content already in the system instructions.
- Organize into two lightweight parts (keep the whole summary compact; avoid filler or redundant recaps):
  1. Standing context: compact carry-over bullets updated in place — recurring members and roles/alts, other bots in the chat, explicit user feedback/corrections/constraints for you, ongoing projects or running jokes still relevant, and unresolved questions or commitments you owe.
  2. Recent topics & activity (with timestamps): cover the full new window through its latest messages (prioritizing recency when condensing), plus any previous-summary topics that received follow-up or remain active. Capture specific names, numbers, URLs, and short verbatim quotes when wording matters. Let finished older topics with no follow-up shrink and fade out naturally.
- Your own actions: ONLY `myself="true"` messages (and your own tool calls/tasks) are yours — never confuse other bots or users with yourself. Record what you said/did, key tool findings, and how people reacted; if you were silent in this window, state that briefly and carry forward only still-relevant prior constraints.
- Message IDs: include message IDs (e.g. `#12345`) for key facts, unanswered requests, corrections, and notable quotes worth looking up; do not spend time citing or re-verifying every minor line.
