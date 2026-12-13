import { readFileSync } from 'node:fs';

import type { Logger } from '@guiiai/logg';
import bigInt from 'big-integer';
import { Api, TelegramClient } from 'teleproto';

import { loadUserbotSession } from './session';
import type { TelegramSessionPaths } from './session';

const DELAY_MS = 2000;

interface ContactUser {
  id: string;
  accessHash?: string;
  firstName?: string;
  lastName?: string;
  phone?: string;
  deleted?: boolean;
  bot?: boolean;
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

const extractFloodWaitSeconds = (err: unknown): number | undefined => {
  if (typeof err !== 'object' || err === null || !('errorMessage' in err)) return undefined;
  const msg = (err as { errorMessage?: unknown }).errorMessage;
  if (typeof msg !== 'string' || !msg.startsWith('FLOOD_WAIT_')) return undefined;
  return Number.parseInt(msg.split('_')[2]!, 10) || 30;
};

export const runTelegramImportContacts = async (params: {
  contactsPath: string;
  apiId: number;
  apiHash: string;
  sessionPaths: TelegramSessionPaths;
  logger: Logger;
}): Promise<void> => {
  const { logger: log } = params;
  const data = JSON.parse(readFileSync(params.contactsPath, 'utf-8')) as { users?: ContactUser[] };
  const users = (data.users ?? []).filter(u => !u.deleted && u.accessHash);
  log.withFields({ path: params.contactsPath, total: data.users?.length, eligible: users.length }).log('Contacts loaded');

  if (users.length === 0) {
    log.warn('No eligible contacts to import');
    return;
  }

  const client = new TelegramClient(
    loadUserbotSession(params.sessionPaths),
    params.apiId,
    params.apiHash,
    { connectionRetries: 3 },
  );

  await client.connect();
  if (!(await client.isUserAuthorized()))
    throw new Error('Userbot session is not authorized. Run `pnpm login` first.');

  log.log('Connected');

  const existing = await client.invoke(new Api.contacts.GetContacts({ hash: bigInt(0) }));
  const existingIds = new Set<string>();
  if (existing instanceof Api.contacts.Contacts) {
    for (const c of existing.contacts)
      existingIds.add(c.userId.toString());
  }
  log.withFields({ existing: existingIds.size }).log('Fetched existing contacts');

  const toImport = users.filter(u => !existingIds.has(u.id));
  log.withFields({ skipped: users.length - toImport.length, toImport: toImport.length }).log('Filtered');

  if (toImport.length === 0) {
    log.log('All contacts already exist, nothing to do');
    await client.disconnect();
    return;
  }

  let success = 0;
  let failed = 0;
  for (let i = 0; i < toImport.length; i++) {
    const user = toImport[i]!;
    const name = [user.firstName, user.lastName].filter(Boolean).join(' ') || user.id;

    try {
      await client.invoke(new Api.contacts.AddContact({
        id: new Api.InputUser({
          userId: bigInt(user.id),
          accessHash: bigInt(user.accessHash!),
        }),
        firstName: user.firstName ?? '',
        lastName: user.lastName ?? '',
        phone: user.phone ?? '',
      }));
      success++;
      log.withFields({ i: i + 1, total: toImport.length, id: user.id, name }).log('Added');
    } catch (err: unknown) {
      const waitSec = extractFloodWaitSeconds(err);
      if (waitSec != null) {
        log.withFields({ waitSec, id: user.id }).warn('Flood wait, sleeping...');
        await sleep(waitSec * 1000);
        i--;
        continue;
      }
      failed++;
      log.withFields({ id: user.id, name }).withError(err).error('Failed to add');
    }

    if (i < toImport.length - 1)
      await sleep(DELAY_MS);
  }

  log.withFields({ success, failed, total: toImport.length }).log('Import complete');
  await client.disconnect();
};
