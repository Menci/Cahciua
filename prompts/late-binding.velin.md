<script setup>
import { computed } from 'vue'

const props = defineProps({
  // 'primary' | 'probe' — same prop as the system template.
  mode: { type: String, required: true },

  timeNow: { type: String, required: true },
  nowMs: { type: Number, default: () => Date.now() },

  // primary-only signals
  mustSendMessage: { type: Boolean, default: true },
  isInterrupted: { type: Boolean, default: false },
  activeBackgroundTasks: { type: Array, default: () => [] },
  // The probe's reason (decide tool's `reason` arg) when probe gated this
  // primary call. Forwarded as advisory context — primary may act differently.
  probeReason: { type: String, default: '' },
})

const formatCommandPreview = (command) => {
  const clean = String(command ?? '').replace(/\s+/g, ' ').trim()
  return clean.length > 60 ? `${clean.slice(0, 60)}...` : clean
}

const backgroundTaskItems = computed(() => {
  const tasks = props.activeBackgroundTasks
  if (!tasks || tasks.length === 0) return []
  return tasks.map((t) => {
    const elapsedSec = Math.max(0, Math.floor((props.nowMs - t.startedMs) / 1000))
    const timeoutSec = Math.round(t.timeoutMs / 1000)
    const intention = t.intention ? ` [${t.intention}]` : ''
    return {
      id: t.id,
      prefix: `#${t.id} running ${elapsedSec}s/${timeoutSec}s (${t.lines} lines, ${t.bytes} bytes)${intention}: `,
      cmdPreview: formatCommandPreview(t.command),
    }
  })
})
</script>

<template v-if="mode === 'primary'">
[{{ timeNow }}] {{ mustSendMessage ? 'reply_required' : 'reply_optional' }}<template v-if="probeReason"><br>Hint: {{ probeReason }}</template><template v-if="isInterrupted"><br>Interrupted: new messages arrived mid-turn.</template><template v-if="backgroundTaskItems.length > 0"><br>Background tasks:<template v-for="item in backgroundTaskItems" :key="item.id"><br>- {{ item.prefix }}<code>{{ item.cmdPreview }}</code></template></template>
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

</template>
