import { stdin, stdout } from 'node:process';
import * as readline from 'node:readline/promises';

import type { Logger } from '@guiiai/logg';
import { TelegramClient } from 'teleproto';
import { StringSession } from 'teleproto/sessions';

import { saveUserbotSession } from './session';
import type { TelegramSessionPaths } from './session';

export const runTelegramLogin = async (options: {
  apiId: number;
  apiHash: string;
  sessionPaths: TelegramSessionPaths;
  logger: Logger;
}): Promise<void> => {
  const log = options.logger.withContext('login');
  const rl = readline.createInterface({ input: stdin, output: stdout });
  const client = new TelegramClient(new StringSession(''), options.apiId, options.apiHash, {
    connectionRetries: 3,
  });

  try {
    log.log('Connecting to Telegram...');
    await client.start({
      phoneNumber: async () => await rl.question('Phone number (with country code, e.g. +86...): '),
      phoneCode: async () => await rl.question('Verification code: '),
      password: async hint => await rl.question(hint ? `2FA password (hint: ${hint}): ` : '2FA password: '),
      onError: error => {
        log.withError(error).error('Login failed');
      },
    });

    const me = await client.getMe();
    log.withFields({ id: String(me.id), username: me.username }).log('Authenticated');
    await client.getDialogs({ limit: 500 });

    saveUserbotSession(options.sessionPaths, client.session);
    log.log('Userbot session saved');
  } finally {
    rl.close();
    await client.disconnect();
  }
};
