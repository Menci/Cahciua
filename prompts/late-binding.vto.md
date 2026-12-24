{{>
const formatPreview = (value) => {
  const clean = value.replace(/\s+/g, ' ').trim();
  return clean.length > 60 ? `${clean.slice(0, 60)}...` : clean;
};

const resolvedNowMs = nowMs ?? Date.now();
const activeCellItems = (activeTasks ?? []).map((c) => {
  const elapsedSec = Math.max(0, Math.floor((resolvedNowMs - c.startedAtMs) / 1000));
  const toolsTag = c.activeTools.length > 0 ? ` [awaiting: ${c.activeTools.join(', ')}]` : '';
  return {
    prefix: `cell #${c.cellId} running ${elapsedSec}s${toolsTag}: `,
    codePreview: formatPreview(c.preview),
  };
});

const subagentItems = (activeSubagents ?? []).map((s) => {
  const sinceMs = s.status === 'running' && s.startedAt !== undefined ? s.startedAt : s.updatedAt;
  const ageSec = Math.max(0, Math.floor((resolvedNowMs - sinceMs) / 1000));
  const detailParts = [s.backend];
  if (s.status === 'running') {
    if (s.currentTool) detailParts.push(`tool: ${s.currentTool}`);
    else if (s.lastTool) detailParts.push(`last: ${s.lastTool}`);
    detailParts.push(`${s.toolCallCount} ${s.toolCallCount === 1 ? 'tool' : 'tools'}`);
  }
  return {
    prefix: `${s.agentPath} ${s.status} ${ageSec}s (${detailParts.join(', ')}): `,
    taskPreview: formatPreview(s.taskPreview),
  };
});
}}
{{ if mode === 'primary' || mode === 'subagent' }}
[{{ timeNow }}]
{{ if mode === 'primary' && trigger?.kind === 'probe' && trigger.encourageSticker }}
Note: This is a playful moment where replying with a fitting sticker (standalone or with a short line) would land well.
{{ /if }}
{{ if mode === 'primary' && trigger?.kind === 'probe' && trigger.encourageEcho }}
Note: People are echoing a recent message or sticker right now — joining in (e.g. forwarding it with `forward_messages`, or repeating it naturally) would fit the vibe if you want to play along.
{{ /if }}
{{ if mode === 'primary' && trigger?.kind === 'restart' }}
Note: process restarted mid-turn; any tool call marked interrupted has unknown outcome. Inspect current state before retrying.
{{ /if }}
{{ if activeCellItems.length > 0 }}
Running code cells (use `wait` with `cell_id` to inspect, await, or terminate):
{{ for item of activeCellItems }}
- {{ item.prefix }}`{{ item.codePreview }}`
{{ /for }}
{{ /if }}
{{ if subagentItems.length > 0 }}
Subagents:
{{ for item of subagentItems }}
- {{ item.prefix }}{{ item.taskPreview }}
{{ /for }}
{{ /if }}
{{ else if mode === 'probe' || mode === 'probe_decisions' || mode === 'send_guard' || mode === 'send_guard_decisions' }}
Current time: {{ timeNow }}
{{ if activeCellItems.length > 0 }}

Running code cells:
{{ for item of activeCellItems }}
- {{ item.prefix }}`{{ item.codePreview }}`
{{ /for }}
{{ /if }}
{{ if subagentItems.length > 0 }}

Subagents:
{{ for item of subagentItems }}
- {{ item.prefix }}{{ item.taskPreview }}
{{ /for }}
{{ /if }}
{{ if mode === 'probe' }}

Decide whether the chatbot should act now. Respond ONLY with a raw JSON object: {"act": true | false, "reason": "<brief reason>"}
{{ else if mode === 'send_guard' }}

{{ candidateMessageXml }}

Review the candidate outgoing message above. Respond ONLY with a raw JSON object: {"allow": true} or {"allow": false, "reason": "<concise problem>", "suggestion": "<optional fix>"}
{{ else if mode === 'send_guard_decisions' }}

{{ candidateMessageXml }}
{{ /if }}
{{ /if }}
