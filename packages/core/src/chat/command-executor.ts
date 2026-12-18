import type { Agent, BackgroundTaskScope } from '@cahciua/agent';
import type { ActiveSubagentInfo, RunningBackgroundTaskSummary } from '@cahciua/contracts';
import type { Logger } from '@guiiai/logg';

import type { ChatSlashCommand } from './commands';
import type { SubagentManager } from './subagent-manager';
import type { ChatEnv } from '../env';

export interface QueuedCommand {
  readonly command: ChatSlashCommand;
  readonly messageId: string;
  readonly eventId: number;
  readonly operator?: string;
}

export interface ExecuteSlashCommandDeps {
  readonly env: ChatEnv;
  readonly agent: Agent;
  readonly taskScope: BackgroundTaskScope;
  readonly subagents?: SubagentManager;
  readonly getRunningTasks: () => RunningBackgroundTaskSummary[];
  readonly getActiveSubagents: () => ActiveSubagentInfo[];
  readonly isDisposed: () => boolean;
  readonly log: Logger;
}

const sendCommandReply = async (
  env: ChatEnv,
  log: Logger,
  replyToMessageId: string,
  text: string,
): Promise<string | undefined> => {
  try {
    const sent = await env.services.platform.sendMessage(env.chatId, text, replyToMessageId);
    return sent.messageId;
  } catch (error) {
    log.withError(error).warn('Failed to send slash command reply');
    return undefined;
  }
};

/** Executes an authorized operator slash command sequentially on the chat lane. */
export const executeChatSlashCommand = async (
  deps: ExecuteSlashCommandDeps,
  item: QueuedCommand,
  signal: AbortSignal,
): Promise<void> => {
  const { env, agent, taskScope, subagents, getRunningTasks, getActiveSubagents, isDisposed, log } = deps;
  const { stores } = env;
  const { command, messageId, eventId, operator } = item;

  log.withFields({ command, messageId, ...(operator ? { operator } : {}) }).log('Operator command');

  switch (command) {
  case 'offline':
    if (agent.hasUnfinishedTurn()) await agent.reset();
    stores.window.setOffline();
    if (eventId > 0) stores.window.advanceLastProcessedEventId(eventId);
    await sendCommandReply(
      env,
      log,
      messageId,
      'Offline mode enabled. I will only respond when @mentioned or replied to, then automatically return online.',
    );
    break;

  case 'online': {
    const latestId = stores.events.loadLatestEventId();
    stores.window.setOnline(latestId);
    await sendCommandReply(env, log, messageId, 'Online mode enabled.');
    break;
  }

  case 'clear': {
    taskScope.killAll();
    if (subagents) await subagents.killAllActive();
    await agent.reset();
    const preReplyLatestId = stores.events.loadLatestEventId();
    const replyMessageId = await sendCommandReply(
      env,
      log,
      messageId,
      'Context cleared and active background tasks/subagents stopped.',
    );
    let clearCursor = preReplyLatestId + 1;
    if (replyMessageId !== undefined) {
      const firstPost = stores.events.loadEventsFromId(preReplyLatestId + 1)[0];
      if (firstPost?.event.payload.type === 'message'
        && firstPost.event.payload.isSelfSent
        && firstPost.event.payload.messageId === replyMessageId) {
        clearCursor = firstPost.id + 1;
      }
    }
    stores.window.clearWindow(clearCursor);
    break;
  }

  case 'compact': {
    await sendCommandReply(
      env,
      log,
      messageId,
      'Compacting conversation context. Messages will not be processed until compaction completes.',
    );
    try {
      const compacted = await agent.compact({ mode: 'manual' }, signal);
      if (!isDisposed() && !signal.aborted) {
        await sendCommandReply(
          env,
          log,
          messageId,
          compacted ? 'Context compaction complete.' : 'Nothing to compact.',
        );
      }
    } catch (error) {
      if (!isDisposed() && !signal.aborted) {
        await sendCommandReply(
          env,
          log,
          messageId,
          'Context compaction failed. Check the logs for details.',
        );
      }
      throw error;
    }
    break;
  }

  case 'status': {
    const w = stores.window.load();
    const stats = agent.getStats();
    const lines = [
      '<b>Status</b>',
      `mode: ${w.offline ? 'offline' : 'online'}`,
      `backend: ${agent.backendKind} (${agent.model})`,
      `window: epoch=${w.windowEpochId}, cursor=${w.cursorEventId}, processed=${w.lastProcessedEventId}, summary=${w.summary ? `${w.summary.length} chars` : 'none'}`,
      `session: warm=${stats.warm}, tokens=${stats.lastInputTokens}, images=${stats.activeImageCount}, steps=${stats.stepCount}`,
      `running: ${getRunningTasks().length} tasks, ${getActiveSubagents().length} subagents`,
    ];
    await sendCommandReply(env, log, messageId, lines.join('\n'));
    break;
  }
  }
};
