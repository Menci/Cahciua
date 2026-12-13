import { readFileSync } from 'node:fs';

import type { Logger } from '@guiiai/logg';
import * as v from 'valibot';

const ContactUserSchema = v.object({
  id: v.string(),
  firstName: v.optional(v.string()),
  lastName: v.optional(v.string()),
  deleted: v.optional(v.boolean()),
});

const ContactsFileSchema = v.object({
  users: v.optional(v.array(ContactUserSchema), []),
});

const isEnoent = (err: unknown): boolean =>
  typeof err === 'object' && err !== null && (err as NodeJS.ErrnoException).code === 'ENOENT';

export const loadContacts = (logger: Logger, contactsPath?: string): Map<string, string> => {
  const path = contactsPath ?? process.env.CONTACTS_PATH ?? 'contacts.json';
  let raw: string;
  try {
    raw = readFileSync(path, 'utf-8');
  } catch (err: unknown) {
    if (isEnoent(err)) {
      logger.withFields({ path }).warn('Contacts file not found, skipping');
      return new Map();
    }
    throw err;
  }

  const data = v.parse(ContactsFileSchema, JSON.parse(raw));

  const map = new Map<string, string>();
  for (const user of data.users) {
    if (user.deleted) continue;
    const name = [user.firstName, user.lastName].filter(Boolean).join(' ');
    if (name) map.set(user.id, name);
  }

  logger.withFields({ count: map.size }).log('Loaded contacts');
  return map;
};
