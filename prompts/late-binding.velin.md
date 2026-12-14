<script setup>
import { computed } from 'vue'

const props = defineProps({
  // 'primary' | 'probe' — same prop as the system template.
  mode: { type: String, required: true },

  timeNow: { type: String, required: true },
  nowMs: { type: Number, default: () => Date.now() },
  activeBackgroundTasks: { type: Array, default: () => [] },
  activeSubagents: { type: Array, default: () => [] },

  // primary-only signals
  mustSendMessage: { type: Boolean, default: true },
  interruptReason: { type: String, default: '' },
  // The probe's reason (decide tool's `reason` arg) when probe gated this
  // primary call. Forwarded as advisory context — primary may act differently.
  probeReason: { type: String, default: '' },
})

const formatPreview = (value) => {
  const clean = value.replace(/\s+/g, ' ').trim()
  return clean.length > 60 ? `${clean.slice(0, 60)}...` : clean
}

const backgroundTaskItems = computed(() =>
  props.activeBackgroundTasks.map((t) => {
    const elapsedSec = Math.max(0, Math.floor((props.nowMs - t.startedMs) / 1000))
    const timeoutSec = Math.round(t.timeoutMs / 1000)
    const intention = t.intention ? ` [${t.intention}]` : ''
    return {
      id: t.id,
      prefix: `#${t.id} running ${elapsedSec}s/${timeoutSec}s (${t.lines} lines, ${t.bytes} bytes)${intention}: `,
      cmdPreview: formatPreview(t.command),
    }
  })
)

const subagentItems = computed(() =>
  props.activeSubagents.map((s) => {
    const sinceMs = s.status === 'running' && s.startedAt !== undefined ? s.startedAt : s.updatedAt
    const ageSec = Math.max(0, Math.floor((props.nowMs - sinceMs) / 1000))
    const presetTag = s.preset ? ` [${s.preset}]` : ''
    const detailParts = [s.backend]
    if (s.status === 'running') {
      if (s.currentTool) detailParts.push(`tool: ${s.currentTool}`)
      else if (s.lastTool) detailParts.push(`last: ${s.lastTool}`)
      if (s.toolCallCount !== undefined) detailParts.push(`${s.toolCallCount} ${s.toolCallCount === 1 ? 'tool' : 'tools'}`)
    }
    return {
      id: s.subagentId,
      prefix: `${s.subagentId} ${s.status} ${ageSec}s${presetTag} (${detailParts.join(', ')}): `,
      taskPreview: formatPreview(s.task),
    }
  })
)
</script>

<template v-if="mode === 'primary'">
[{{ timeNow }}] {{ mustSendMessage ? 'reply_required' : 'reply_optional' }}<template v-if="probeReason"><br>Hint: {{ probeReason }}</template><template v-if="interruptReason === 'restart'"><br>Interrupted: process restarted mid-turn; any in-flight tool call may have been interrupted with unknown state. Inspect current state before retrying.</template><template v-else-if="interruptReason === 'new_messages'"><br>Interrupted: new messages arrived mid-turn.</template><template v-if="backgroundTaskItems.length > 0"><br>Background tasks:<template v-for="item in backgroundTaskItems" :key="item.id"><br>- {{ item.prefix }}<code>{{ item.cmdPreview }}</code></template></template><template v-if="subagentItems.length > 0"><br>Subagents:<template v-for="item in subagentItems" :key="item.id"><br>- {{ item.prefix }}{{ item.taskPreview }}</template></template>
</template>
<template v-else-if="mode === 'probe'">
Current time: {{ timeNow }}

## Your task

You are given two pieces of materials: a personality description of a chatbot and a chatlog of a Telegram group chat.

Your task:
1. Predict how the chatbot will immediately act in the chatroom: send a message (`send_message`), perform a silent or non-message action without needing to speak (`any`), or do nothing (`no_action`).
2. Call the `decide` tool to submit your decision.

The chatlog may contain multiple chatbots. please focus on the chatbot that matches the provided personality description.

You MUST call `decide` exactly once. You MUST NOT call other tools than `decide`.

<template v-if="backgroundTaskItems.length > 0">

Background tasks:<template v-for="item in backgroundTaskItems" :key="item.id"><br>- {{ item.prefix }}<code>{{ item.cmdPreview }}</code></template>

</template>
<template v-if="subagentItems.length > 0">

Subagents:<template v-for="item in subagentItems" :key="item.id"><br>- {{ item.prefix }}{{ item.taskPreview }}</template>

</template>

</template>
