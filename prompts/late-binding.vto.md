{{>
const formatPreview = (value) => {
  const clean = value.replace(/\s+/g, ' ').trim();
  return clean.length > 60 ? `${clean.slice(0, 60)}...` : clean;
};

const resolvedNowMs = nowMs ?? Date.now();
const backgroundTaskItems = (activeTasks ?? []).map((t) => {
  const elapsedSec = Math.max(0, Math.floor((resolvedNowMs - t.startedAtMs) / 1000));
  const budget = t.timeoutMs !== undefined ? `${elapsedSec}s/${Math.round(t.timeoutMs / 1000)}s` : `${elapsedSec}s`;
  const outputStats = t.bytes > 0 ? ` (${t.lines} lines, ${t.bytes} bytes)` : '';
  const intention = t.intention ? ` [${t.intention}]` : '';
  return {
    prefix: `#${t.id} [${t.toolName}] running ${budget}${outputStats}${intention}: `,
    cmdPreview: formatPreview(t.preview),
  };
});

const subagentItems = (activeSubagents ?? []).map((s) => {
  const sinceMs = s.status === 'running' ? s.startedAt : s.updatedAt;
  const ageSec = Math.max(0, Math.floor((resolvedNowMs - sinceMs) / 1000));
  const presetTag = s.preset ? ` [${s.preset}]` : '';
  const detailParts = [s.backend];
  if (s.status === 'running') {
    if (s.currentTool) detailParts.push(`tool: ${s.currentTool}`);
    else if (s.lastTool) detailParts.push(`last: ${s.lastTool}`);
    detailParts.push(`${s.toolCallCount} ${s.toolCallCount === 1 ? 'tool' : 'tools'}`);
  }
  return {
    prefix: `${s.subagentId} ${s.status} ${ageSec}s${presetTag} (${detailParts.join(', ')}): `,
    taskPreview: formatPreview(s.task),
  };
});
}}
{{ if mode === 'primary' }}
[{{ timeNow }}]
{{ if trigger?.kind === 'probe' && trigger.encourageSticker }}
Note: This is a playful moment where replying with a fitting sticker (standalone or with a short line) would land well.
{{ /if }}
{{ if trigger?.kind === 'restart' }}
Note: process restarted mid-turn; any tool call marked interrupted has unknown outcome. Inspect current state before retrying.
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

Decide whether the chatbot should act now. Respond ONLY with a raw JSON object: {"act": true | false, "reason": "<brief reason>"}
{{ else if mode === 'probe_decisions' }}
Current time: {{ timeNow }}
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
{{ else if mode === 'send_guard' }}
Current time: {{ timeNow }}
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

{{ candidateMessageXml }}

Review the candidate outgoing message above. Respond ONLY with a raw JSON object: {"allow": true} or {"allow": false, "reason": "<concise problem>", "suggestion": "<optional fix>"}
{{ else if mode === 'send_guard_decisions' }}
Current time: {{ timeNow }}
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

{{ candidateMessageXml }}
{{ else if mode === 'subagent' }}
[{{ timeNow }}]
{{ if backgroundTaskItems.length > 0 }}
Background tasks:
{{ for item of backgroundTaskItems }}
- {{ item.prefix }}`{{ item.cmdPreview }}`
{{ /for }}
{{ /if }}
{{ /if }}
