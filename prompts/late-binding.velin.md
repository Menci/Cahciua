<script setup>
import { computed } from 'vue'

const props = defineProps({
  // 'primary' | 'probe' — same prop as the system template.
  mode: { type: String, required: true },

  timeNow: { type: String, required: true },

  // primary-only signals
  mustSendMessage: { type: Boolean, default: true },
  isInterrupted: { type: Boolean, default: false },
  activeBackgroundTasks: { type: Array, default: () => [] },
  // The probe's reason (decide tool's `reason` arg) when probe gated this
  // primary call. Forwarded as advisory context — primary may act differently.
  probeReason: { type: String, default: '' },
})

const backgroundTasksXml = computed(() => {
  const tasks = props.activeBackgroundTasks
  if (!tasks || tasks.length === 0) return ''
  const lines = ['<active-background-tasks>']
  for (const t of tasks) {
    lines.push(`<task id="${t.id}" type="${t.typeName}" timeout-ms="${t.timeoutMs}" started-ms="${t.startedMs}">`)
    if (t.intention) lines.push(`<intention>${t.intention}</intention>`)
    lines.push(`<live-summary>\n${t.liveSummary}\n</live-summary>`)
    lines.push('</task>')
  }
  lines.push('</active-background-tasks>')
  return lines.join('\n')
})
</script>

Current time: {{ timeNow }}

<template v-if="mode === 'primary'">
<template v-if="mustSendMessage">
Turn instruction: Inspect the new chatlog updates. You MUST send at least one response message via `send_message` on this turn.
</template>
<template v-else>
Turn instruction: Inspect the new chatlog updates and run any needed tool actions. Sending a message is NOT required on this turn; once your silent actions are done (or if no action is needed), finish without calling any more tools.
</template>
<template v-if="probeReason">
Hint: {{ probeReason }} (advisory only; use your own judgement)
</template>
<template v-if="isInterrupted">
Interrupted: New messages arrived while you were performing your earlier tool calls. Review the new messages and continue, adjust, or drop your previous work as appropriate.
</template>
<template v-if="backgroundTasksXml">
Active background tasks:
{{ backgroundTasksXml }}
</template>
</template>
<template v-else-if="mode === 'probe'">

## Your task

You are given two pieces of materials: a personality description of a chatbot and a chatlog of a Telegram group chat.

Your task:
1. Predict how the chatbot will immediately act in the chatroom: send a message (`send_message`), perform a silent or non-message action without needing to speak (`any`), or do nothing (`no_action`).
2. Call the `decide` tool to submit your decision.

The chatlog may contain multiple chatbots. please focus on the chatbot that matches the provided personality description.

You MUST call `decide` exactly once. You MUST NOT call other tools than `decide`.

<template v-if="backgroundTasksXml">

Active background tasks the bot is currently waiting on:
{{ backgroundTasksXml }}

</template>

</template>
