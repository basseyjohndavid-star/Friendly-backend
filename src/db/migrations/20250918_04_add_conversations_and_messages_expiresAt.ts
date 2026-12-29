import { migration } from 'drizzle-orm/nodepg-migrator';

export const __up = async (db) => {
  // create conversations table
  await db.createTable('conversations').addColumn('id', 'uuid').primaryKey().defaultRandom().addColumn('userAId', 'uuid').references(() => 'users.id', { onDelete: 'cascade' }).addColumn('userBId', 'uuid').references(() => 'users.id', { onDelete: 'cascade' }).addColumn('createdAt', 'timestamp', { withTimezone: true }).defaultNow().addColumn('endedAt', 'timestamp', { withTimezone: true });
  // add expiresAt column to messages (24h TTL)
  await db.alterTable('messages').addColumn('expiresAt', 'timestamp', { withTimezone: true }).notNull();
};

export const __down = async (db) => {
  await db.alterTable('messages').dropColumn('expiresAt');
  await db.dropTable('conversations');
};
