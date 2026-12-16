import { retryTransient } from '@cahciua/contracts';
import type { PlatformCommandRegistration } from '@cahciua/contracts';
import type { Logger } from '@guiiai/logg';
import bigInt from 'big-integer';
import { Api, type TelegramClient } from 'teleproto';

import {
  getTelegramRetryAfterMs,
  isInaccessibleChatError,
  isParticipantLookupError,
  isTransientTelegramError,
} from './telegram-errors';

const toInputUserFromList = (users: readonly Api.TypeUser[], targetUserId: string): Api.InputUser | undefined => {
  const found = users.find(
    (user): user is Api.User => user instanceof Api.User && String(user.id) === targetUserId,
  );
  if (!found) return undefined;
  return new Api.InputUser({
    userId: found.id,
    accessHash: found.accessHash ?? bigInt(0),
  });
};

export interface BotCommandsDeps {
  readonly client: TelegramClient;
  readonly resolveChatPeer: (chatId: string) => Promise<Api.TypeInputPeer>;
  readonly logger: Logger;
}

export const createBotCommands = (deps: BotCommandsDeps) => {
  const { client, resolveChatPeer, logger: log } = deps;

  const invokeCommandRpc = <T>(label: string, run: () => Promise<T>): Promise<T> =>
    retryTransient(run, {
      maxRetries: 2,
      baseDelayMs: 500,
      maxDelayMs: 3_000,
      shouldRetry: isTransientTelegramError,
      getRetryAfterMs: getTelegramRetryAfterMs,
      onRetry: ({ error, attempt, maxRetries, delayMs }) => {
        log.withError(error).withFields({ label, attempt, maxRetries, delayMs })
          .warn('Transient Telegram bot command RPC error; retrying');
      },
    });

  const applyScopedCommands = async (
    label: string,
    scope: Api.TypeBotCommandScope,
    commands: Api.BotCommand[],
  ): Promise<void> => {
    if (commands.length === 0) {
      await invokeCommandRpc(label, () =>
        client.invoke(new Api.bots.ResetBotCommands({ scope, langCode: '' })));
      return;
    }
    await invokeCommandRpc(label, () =>
      client.invoke(new Api.bots.SetBotCommands({ scope, langCode: '', commands })));
  };

  const registerCommands = async (registration: PlatformCommandRegistration): Promise<void> => {
    const commands = registration.operatorCommands.map(
      cmd => new Api.BotCommand({ command: cmd.command, description: cmd.description }),
    );

    // Clear public scopes so non-operator members do not see restricted commands in `/`.
    await applyScopedCommands('reset:default', new Api.BotCommandScopeDefault(), []);
    await applyScopedCommands('reset:chats', new Api.BotCommandScopeChats(), []);
    await applyScopedCommands('reset:users', new Api.BotCommandScopeUsers(), []);

    // Expose operator commands to all group/supergroup administrators automatically.
    await applyScopedCommands('set:chat_admins', new Api.BotCommandScopeChatAdmins(), commands);

    // Expose operator commands to configured privileged UIDs in each configured chat so they
    // still get `/` autocomplete in groups where they are not Telegram administrators.
    let operatorScopes = 0;
    for (const [chatId, userIds] of registration.operatorUserIdsByChat) {
      if (userIds.size === 0) continue;
      let peer: Api.TypeInputPeer;
      try {
        peer = await invokeCommandRpc(`resolve:${chatId}`, () => resolveChatPeer(chatId));
      } catch (error) {
        if (isInaccessibleChatError(error)) {
          log.withError(error).withFields({ chatId }).warn('Skipping command registration for inaccessible chat');
          continue;
        }
        throw error;
      }

      if (peer instanceof Api.InputPeerChannel) {
        for (const targetUserId of userIds) {
          let inputUser: Api.InputUser | undefined;
          try {
            const participant = await invokeCommandRpc(`participant:${chatId}:${targetUserId}`, () =>
              client.invoke(new Api.channels.GetParticipant({
                channel: peer,
                participant: new Api.InputPeerUser({ userId: bigInt(targetUserId), accessHash: bigInt(0) }),
              })));
            inputUser = toInputUserFromList(participant.users, targetUserId);
          } catch (error) {
            if (isParticipantLookupError(error)) {
              log.withError(error).withFields({ chatId, userId: targetUserId })
                .debug('Operator command scope skipped; user not resolved in channel');
              continue;
            }
            throw error;
          }
          if (!inputUser) continue;
          await applyScopedCommands(
            `set:peer_user:${chatId}:${targetUserId}`,
            new Api.BotCommandScopePeerUser({ peer, userId: inputUser }),
            commands,
          );
          operatorScopes++;
        }
      } else if (peer instanceof Api.InputPeerChat) {
        let fullChat: Api.messages.ChatFull;
        try {
          fullChat = await invokeCommandRpc(`full_chat:${chatId}`, () =>
            client.invoke(new Api.messages.GetFullChat({ chatId: peer.chatId })));
        } catch (error) {
          if (isInaccessibleChatError(error)) {
            log.withError(error).withFields({ chatId }).warn('Skipping command registration for inaccessible basic group');
            continue;
          }
          throw error;
        }
        for (const targetUserId of userIds) {
          const inputUser = toInputUserFromList(fullChat.users, targetUserId);
          if (!inputUser) continue;
          await applyScopedCommands(
            `set:peer_user:${chatId}:${targetUserId}`,
            new Api.BotCommandScopePeerUser({ peer, userId: inputUser }),
            commands,
          );
          operatorScopes++;
        }
      } else if (peer instanceof Api.InputPeerUser && userIds.has(chatId)) {
        await applyScopedCommands(
          `set:peer:${chatId}`,
          new Api.BotCommandScopePeer({ peer }),
          commands,
        );
        operatorScopes++;
      }
    }

    log.withFields({
      commands: registration.operatorCommands.map(c => c.command),
      operatorScopes,
    }).log('Registered Telegram bot commands');
  };

  return { registerCommands };
};
