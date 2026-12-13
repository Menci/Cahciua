# Driver Development Guide

## Boundaries

Driver is deliberately explicit rather than plugin-driven. New behavior must fit one existing owner before a new abstraction is introduced.

```text
index.ts                   per-chat scope composition and MCP/ACP lifecycle ownership
scheduler.ts               reply eligibility and debounce timers
wakeup.ts                  probe -> typing + steering + stateful primary session dispatch
primary/                   unified stateful PrimarySession adapters (Builtin LLM & ACP)
primary-tools.ts           ordered primary tool construction
compaction-controller.ts   independent compaction effect + primary session reset hook
compaction.ts              summary LLM call
context.ts                 pure context composition, probe synthesis, and history optimization
tools/                     one module per tool or execution concern
```

Probe is not a generic tool-loop feature. Compaction is not a turn feature. Keep both as explicit phases/controllers.

## Adding A Tool

1. Implement the tool in `src/driver/tools/<name>.ts` with `createTool()`.
2. Export it from `src/driver/tools/index.ts`.
3. Add it to `createPrimaryTools()` in the required model-visible order.
4. Put capability-specific group policy in chat `systemFiles`; do not advertise a disabled tool in shared prompts.
5. Test schema, validation, result payload, and follow-up behavior.

Tool results return `requiresFollowUp`. `send_message` maps its `still_working` argument to that flag (pausing typing and terminating Builtin LLM's step loop / marking an ACP turn as winding down when `false`); action and inspection tools return `true` so the model observes their result in a subsequent step. To finish silently without speaking, primary simply finishes without calling any more tools.

`ban_spammer` is opt-in through `tools.banSpammer` (default false), enforced at tool exposure and backend authorization. Group decision policy lives in chat `systemFiles` and reaches both probe and primary. The callback is bound to the current chat; its inputs are an evidence message ID and a private reason. The Telegram service owns archive author lookup, permission, protection, and count checks, and runs ban and message deletion independently.

Deployment-local group policies can identify eligible accounts through sufficient conversational history showing exclusively one-off solicitation. Genuine questions, feedback, and ordinary exchanges establish normal participation. For normal members discussing topics outside the bot's permitted scope, the bot remains silent on that topic and leaves member conduct to human administrators. Archived names and messages serve as internal reference examples interpreted in context. When eligible cleanup is the sole reason to act, the group policy directs probe to choose `decide(should_act="any")` so primary can execute `ban_spammer` and finish silently without calling any more tools. Moderation omits chat announcements when cleanup succeeds or when the target or its messages were already absent; only operational problems blocking cleanup instruct primary to send a brief error notice (referencing `[spam 账号](tg://user?id=...)` when available and never echoing names, usernames, spam content, or reasoning).

## Adding Wake-Up Behavior

Probe and primary logic lives in `executeWakeup()`. Changes must preserve:

- invalid or missing probe output fails closed;
- probe omits `forceToolChoice` when the probe model's `forceToolChoiceSupport` is `none` or `reasoningDisabledOnly`, treating responses without a `decide` call as `no_action`;
- probe persistence precedes primary activation;
- `decide` supports `send_message`, `any`, and `no_action`;
- both `send_message` and `any` activate typing (when configured) and run primary without `forceToolChoice` or forced fallback retries;
- `send_message` vs `any` expectation is conveyed via the per-turn late-binding envelope;
- only interrupted-loop continuation bypasses probe, recovering its `send_message` vs `any` mode from the latest activated probe row;
- completed Builtin LLM primary steps persist before interruption checks;
- steering-capable ACP sessions forward live external deltas mid-turn unless `send_message(still_working !== true)` already completed with no active tools;
- typing begins only after activation, pauses when `send_message(still_working !== true)` completes (resuming on subsequent tool starts), and stops in `finally`.

Add characterization tests in `driver-characterization.test.ts` before changing any of these rules.

## Primary Session Changes

`src/driver/primary/llm-adapter.ts` owns the Builtin LLM step loop ordering:

```text
model -> tools -> persist (primary_session_entries + turn_responses_v2) -> terminal/follow-up decision -> interrupt -> continue
```

Do not add abort checks between model output, side effects, and persistence. That creates externally visible actions without a durable TR and causes duplicate actions on retry.

`src/driver/primary/acp-adapter.ts` owns ACP session creation/resume, loopback MCP tool dispatch, shadow `TurnResponseV2` persistence (`requiresFollowUp: false`), mid-turn steering handover, and `systemHash`/cross-adapter re-seeding.

## Scheduler Changes

The scheduler is the only owner of debounce timers. It receives signals from the chat scope and calls a wake-up executor with an RC snapshot.

Preserve trigger-sender semantics and hard-cap behavior. Use fake timers for tests. Scheduler cleanup cancels pending timers but does not preempt an already-running LLM/tool operation.

## Compaction Changes

Compaction observes RC independently from the reply scheduler. Trigger estimates exclude the existing summary. A successful compaction persists metadata before updating the signal/cursor.

Do not store summaries as TRs or delete historical rows.

## Testing Checklist

- Probe: valid `send_message`/`any`/`no_action`, missing/malformed `decide`, persistence order.
- Primary: `still_working` (typing pause + Builtin LLM exit + ACP wind-down guard), silent `any` completion, interrupted continuation preserving `any` vs `send_message`, stateful persistence of silent turns & envelopes, cross-model reasoning stripping, cross-adapter Scheme B re-seeding, ACP steering handover, confidential moderation error handling.
- Moderation: per-chat opt-in, omitted schemas and shared prompt introductions, group policy injection into both probe/primary, sender/chat binding, 9/10-message boundary, protected members, permissions, deletion age, independent ban/deletion outcomes, silent settlement on absent targets/messages, and confidential error reporting.
- Scheduler: sender-aware delay, typing extension, hard cap, cleanup.
- Compaction: threshold boundaries, cursor window, primary session reset hook, persistence/update order.
- Context & Deltas: RC/TR ordering, immutable-prefix `<message-edited>`/`<message-deleted>` deltas, reasoning compatibility, image and tool-result trimming.
