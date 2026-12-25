import { migration } from 'drizzle-orm/nodepg-migrator';

export const __up = async (db) => {
  await db.alterTable('users').addColumn('notifications', 'boolean').default(true);
  await db.alterTable('users').addColumn('privacy_mode', 'text').default('public');
  await db.alterTable('users').addColumn('avatar_url', 'text');
  // create stories table
  await db.createTable('stories').addColumn('id', 'uuid').primaryKey().defaultRandom().addColumn('user_id', 'uuid').references(() => 'users.id', { onDelete: 'cascade' }).addColumn('type', 'text').notNull().addColumn('content', 'text').notNull().addColumn('created_at', 'timestamp', { withTimezone: true }).defaultNow().addColumn('expires_at', 'timestamp', { withTimezone: true }).notNull();
};

export const __down = async (db) => {
  await db.dropTable('stories');
  await db.alterTable('users').dropColumn('notifications');
  await db.alterTable('users').dropColumn('privacy_mode');
  await db.alterTable('users').dropColumn('avatar_url');
};
