import { readFileSync } from 'node:fs';

import type { Logger } from '@guiiai/logg';

export interface ContactRecord {
  readonly id: string;
  readonly accessHash?: string;
  readonly firstName?: string;
  readonly lastName?: string;
  readonly phone?: string;
  readonly deleted?: boolean;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isEnoent = (err: unknown): boolean =>
  typeof err === 'object' && err !== null && (err as NodeJS.ErrnoException).code === 'ENOENT';

const parseContactsJson = (raw: unknown): ContactRecord[] => {
  if (!isRecord(raw))
    throw new TypeError('Invalid contacts file: expected top-level JSON object');
  if (raw.users === undefined) return [];
  if (!Array.isArray(raw.users))
    throw new TypeError('Invalid contacts file: expected "users" to be an array');

  return raw.users.map((entry, idx) => {
    if (!isRecord(entry) || typeof entry.id !== 'string')
      throw new TypeError(`Invalid contacts file: users[${idx}].id must be a string`);
    if (entry.accessHash !== undefined && typeof entry.accessHash !== 'string')
      throw new TypeError(`Invalid contacts file: users[${idx}].accessHash must be a string`);
    if (entry.firstName !== undefined && typeof entry.firstName !== 'string')
      throw new TypeError(`Invalid contacts file: users[${idx}].firstName must be a string`);
    if (entry.lastName !== undefined && typeof entry.lastName !== 'string')
      throw new TypeError(`Invalid contacts file: users[${idx}].lastName must be a string`);
    if (entry.phone !== undefined && typeof entry.phone !== 'string')
      throw new TypeError(`Invalid contacts file: users[${idx}].phone must be a string`);
    if (entry.deleted !== undefined && typeof entry.deleted !== 'boolean')
      throw new TypeError(`Invalid contacts file: users[${idx}].deleted must be a boolean`);
    return {
      id: entry.id,
      ...(entry.accessHash !== undefined ? { accessHash: entry.accessHash } : {}),
      ...(entry.firstName !== undefined ? { firstName: entry.firstName } : {}),
      ...(entry.lastName !== undefined ? { lastName: entry.lastName } : {}),
      ...(entry.phone !== undefined ? { phone: entry.phone } : {}),
      ...(entry.deleted !== undefined ? { deleted: entry.deleted } : {}),
    };
  });
};

export const readContactsFile = (path: string): ContactRecord[] =>
  parseContactsJson(JSON.parse(readFileSync(path, 'utf-8')));

export const resolveContactsPath = (contactsPath?: string): string =>
  contactsPath ?? process.env.CONTACTS_PATH ?? 'contacts.json';

export const loadContacts = (logger: Logger, contactsPath?: string): Map<string, string> => {
  const path = resolveContactsPath(contactsPath);
  let users: ContactRecord[];
  try {
    users = readContactsFile(path);
  } catch (err: unknown) {
    if (isEnoent(err)) {
      logger.withFields({ path }).warn('Contacts file not found, skipping');
      return new Map();
    }
    throw err;
  }

  const map = new Map<string, string>();
  for (const user of users) {
    if (user.deleted) continue;
    const name = [user.firstName, user.lastName].filter(Boolean).join(' ');
    if (name) map.set(user.id, name);
  }

  logger.withFields({ count: map.size }).log('Loaded contacts');
  return map;
};
