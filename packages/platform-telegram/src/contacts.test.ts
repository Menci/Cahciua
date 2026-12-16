import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Logger } from '@guiiai/logg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createMessageAdapter } from './adaptation';
import { loadContacts } from './contacts';

const createMockLogger = () => {
  const warn = vi.fn();
  const log = vi.fn();
  const logger = {
    withFields: vi.fn(),
    warn,
    log,
  };
  logger.withFields.mockReturnValue(logger);
  return logger;
};

describe('loadContacts', () => {
  let directory = '';

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'cahciua-contacts-test-'));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(directory, { recursive: true, force: true });
  });

  it('loads valid contacts from explicit path over CONTACTS_PATH, skipping deleted and nameless users', () => {
    const envPath = join(directory, 'env-contacts.json');
    const explicitPath = join(directory, 'explicit-contacts.json');
    writeFileSync(envPath, JSON.stringify({ users: [{ id: '999', firstName: 'EnvOnly' }] }));
    writeFileSync(explicitPath, JSON.stringify({
      className: 'contacts.Contacts',
      users: [
        { id: '1', firstName: 'Alice', lastName: 'Smith', accessHash: '12345' },
        { id: '2', firstName: 'Bob' },
        { id: '3', firstName: 'Deleted', deleted: true },
        { id: '4', firstName: '', lastName: '' },
      ],
    }));
    vi.stubEnv('CONTACTS_PATH', envPath);

    const logger = createMockLogger();
    const contacts = loadContacts(logger as unknown as Logger, explicitPath);
    expect([...contacts.entries()]).toEqual([
      ['1', 'Alice Smith'],
      ['2', 'Bob'],
    ]);

    const fromEnv = loadContacts(logger as unknown as Logger);
    expect([...fromEnv.entries()]).toEqual([['999', 'EnvOnly']]);
  });

  it('returns an empty map when users is omitted or the file does not exist', () => {
    const emptyUsersPath = join(directory, 'empty-users.json');
    writeFileSync(emptyUsersPath, JSON.stringify({}));
    const logger = createMockLogger();

    expect(loadContacts(logger as unknown as Logger, emptyUsersPath).size).toBe(0);

    const missingPath = join(directory, 'does-not-exist.json');
    expect(loadContacts(logger as unknown as Logger, missingPath).size).toBe(0);
    expect(logger.warn).toHaveBeenCalledWith('Contacts file not found, skipping');
  });

  it('throws on malformed JSON, invalid schema, and non-ENOENT read errors', () => {
    const logger = createMockLogger();

    const badJsonPath = join(directory, 'bad.json');
    writeFileSync(badJsonPath, '{not valid json');
    expect(() => loadContacts(logger as unknown as Logger, badJsonPath)).toThrow(SyntaxError);

    const badSchemaPath = join(directory, 'bad-schema.json');
    writeFileSync(badSchemaPath, JSON.stringify({ users: [{ id: 123, firstName: 'NumericId' }] }));
    expect(() => loadContacts(logger as unknown as Logger, badSchemaPath)).toThrow();

    const wrongUsersTypePath = join(directory, 'wrong-users-type.json');
    writeFileSync(wrongUsersTypePath, JSON.stringify({ users: 'not-an-array' }));
    expect(() => loadContacts(logger as unknown as Logger, wrongUsersTypePath)).toThrow();

    // Passing a directory triggers EISDIR rather than ENOENT and must propagate.
    expect(() => loadContacts(logger as unknown as Logger, directory)).toThrow();
  });

  it('stamps contactName onto adapted ChatUsers via createMessageAdapter', () => {
    const adapter = createMessageAdapter(new Map([['u1', 'Owner Alias']]));
    const adapted = adapter.adaptUser({
      id: 'u1',
      firstName: 'Public',
      lastName: 'Name',
      username: 'pub',
      isBot: false,
    });
    expect(adapted).toMatchObject({
      id: 'u1',
      displayName: 'Public Name',
      contactName: 'Owner Alias',
      username: 'pub',
    });

    const unmapped = adapter.adaptUser({
      id: 'u2',
      firstName: 'Plain',
      isBot: false,
    });
    expect(unmapped.contactName).toBeUndefined();
  });
});
