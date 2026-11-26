// Contact names are not unique (invite by email, migration 0043): two invitees of the same name must each get a
// contact, and an inviter must never learn that another contact bears the name they typed. The name stays indexed
// for the operator tools and seeds that look a contact up by name (findContactByName refuses an ambiguous one).

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { contacts } from './schema';

describe('contacts.name_bidx', () => {
  const cfg = getTableConfig(contacts);

  it('is not unique in the schema, and still indexed', () => {
    const col = cfg.columns.find((c) => c.name === 'name_bidx')!;
    expect(col.isUnique).toBe(false);
    expect(cfg.uniqueConstraints.flatMap((u) => u.columns.map((c) => c.name))).not.toContain('name_bidx');
    const idx = cfg.indexes.find((i) => i.config.name === 'contacts_name_bidx_idx');
    expect(idx).toBeDefined();
    expect(idx!.config.unique).toBe(false);
  });

  it('migration 0043 drops the unique index and creates the plain one', () => {
    const sql = readFileSync(join(__dirname, '..', '..', 'drizzle', '0043_invite_by_email.sql'), 'utf8');
    expect(sql).toMatch(/DROP INDEX IF EXISTS "?contacts_name_bidx_key"?/);
    expect(sql).toMatch(/CREATE INDEX IF NOT EXISTS "?contacts_name_bidx_idx"? ON "?contacts"? \("?name_bidx"?\)/);
  });

  it('user_id stays unique: one contact per account', () => {
    expect(cfg.columns.find((c) => c.name === 'user_id')!.isUnique).toBe(true);
  });
});
