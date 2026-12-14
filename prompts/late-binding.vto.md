{{>
const formatPreview = (value) => {
  const clean = value.replace(/\s+/g, ' ').trim();
  return clean.length > 60 ? `${clean.slice(0, 60)}...` : clean;
};

const resolvedNowMs = nowMs ?? Date.now();
const backgroundTaskItems = activeBackgroundTasks.map((t) => {
  const elapsedSec = Math.max(0, Math.floor((resolvedNowMs - t.startedMs) / 1000));
  const timeoutSec = Math.round(t.timeoutMs / 1000);
  const intention = t.intention ? ` [${t.intention}]` : '';
  return {
    prefix: `#${t.id} running ${elapsedSec}s/${timeoutSec}s (${t.lines} lines, ${t.bytes} bytes)${intention}: `,
    cmdPreview: formatPreview(t.command),
  };
});

const subagentItems = activeSubagents.map((s) => {
  const sinceMs = s.status === 'running' && s.startedAt !== undefined ? s.startedAt : s.updatedAt;
  const ageSec = Math.max(0, Math.floor((resolvedNowMs - sinceMs) / 1000));
  const presetTag = s.preset ? ` [${s.preset}]` : '';
  const detailParts = [s.backend];
  if (s.status === 'running') {
    if (s.currentTool) detailParts.push(`tool: ${s.currentTool}`);
    else if (s.lastTool) detailParts.push(`last: ${s.lastTool}`);
    if (s.toolCallCount !== undefined) detailParts.push(`${s.toolCallCount} ${s.toolCallCount === 1 ? 'tool' : 'tools'}`);
  }
  return {
    prefix: `${s.subagentId} ${s.status} ${ageSec}s${presetTag} (${detailParts.join(', ')}): `,
    taskPreview: formatPreview(s.task),
  };
});
}}
{{ if mode === 'primary' }}
[{{ timeNow }}] {{ replySuggested ? 'reply_suggested' : 'reply_optional' }}
{{ if probeReason }}
Hint: {{ probeReason }}
{{ /if }}
{{ if interruptReason === 'restart' }}
Interrupted: process restarted mid-turn; any in-flight tool call may have been interrupted with unknown state. Inspect current state before retrying.
{{ else if interruptReason === 'new_messages' }}
Interrupted: new messages arrived mid-turn.
{{ /if }}
{{ if backgroundTaskItems.length > 0 }}
Background tasks:
{{ for item of backgroundTaskItems }}
- {{ item.prefix }}`{{ item.cmdPreview }}`
{{ /for }}
{{ /if }}
{{ if subagentItems.length > 0 }}
Subagents:
{{ for item of subagentItems }}
- {{ item.prefix }}{{ item.taskPreview }}
{{ /for }}
{{ /if }}
{{ else if mode === 'probe' }}
Current time: {{ timeNow }}

## Your task

You are given two pieces of materials: a personality description of a chatbot and a chatlog of a Telegram group chat.

Your task:
1. Predict how the chatbot will immediately act in the chatroom: send a message (`send_message`), perform a silent or non-message action without needing to speak (`any`), or do nothing (`no_action`).
2. Call the `decide` tool to submit your decision.

The chatlog may contain multiple chatbots. please focus on the chatbot that matches the provided personality description.

You MUST call `decide` exactly once. You MUST NOT call other tools than `decide`.
{{ if backgroundTaskItems.length > 0 }}

Background tasks:
{{ for item of backgroundTaskItems }}
- {{ item.prefix }}`{{ item.cmdPreview }}`
{{ /for }}
{{ /if }}
{{ if subagentItems.length > 0 }}

Subagents:
{{ for item of subagentItems }}
- {{ item.prefix }}{{ item.taskPreview }}
{{ /for }}
{{ /if }}
{{ /if }}
