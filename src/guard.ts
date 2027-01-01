import * as jwt from 'jsonwebtoken';
import { z } from 'zod';

import { pool } from './db';
import { HttpError } from './errors';
import { computeAge } from './validation';

/** Returns the user id from a login token, or throws 401. */
export function verifyToken(token: unknown): string {
  try {
    const payload = jwt.verify(String(token), process.env.JWT_SECRET as string, { algorithms: ['HS256'] });
    if (typeof payload !== 'string' && payload.sub) return payload.sub;
  } catch {
    // fall through
  }
  throw new HttpError(401, 'Please log in');
}

export function isUuid(value: unknown): value is string {
  return z.string().uuid().safeParse(value).success;
}

export function uuid(value: unknown, what = 'Not found'): string {
  if (!isUuid(value)) throw new HttpError(404, what);
  return value;
}

export type Me = {
  id: string;
  email: string;
  displayName: string;
  ageGroup: '13-17' | '18+';
  suspended: boolean;
};

export const ageGroupFor = (isoDate: string) => (computeAge(new Date(`${isoDate}T00:00:00`)) < 18 ? '13-17' : '18+');

/** The account behind a token, with the age group recalculated from the date of birth. */
export async function loadUser(userId: string): Promise<Me> {
  const { rows } = await pool.query(
    `SELECT id, email, display_name, date_of_birth, age_group, suspended_until > now() AS suspended
     FROM users WHERE id = $1`,
    [userId],
  );
  const row = rows[0];
  if (!row) throw new HttpError(401, 'Please log in');
  const ageGroup = ageGroupFor(row.date_of_birth);
  if (ageGroup !== row.age_group) await pool.query('UPDATE users SET age_group = $2 WHERE id = $1', [userId, ageGroup]);
  return { id: row.id, email: row.email, displayName: row.display_name, ageGroup, suspended: Boolean(row.suspended) };
}

export function requireActive(me: Me) {
  if (me.suspended) throw new HttpError(403, 'Your account is suspended');
}

export function requireAdult(me: Me, feature: string) {
  if (me.ageGroup !== '18+') throw new HttpError(403, `${feature} are turned off for teen accounts`);
}

export async function isBlocked(a: string, b: string): Promise<boolean> {
  const { rowCount } = await pool.query(
    'SELECT 1 FROM blocks WHERE (blocker_id = $1 AND blocked_id = $2) OR (blocker_id = $2 AND blocked_id = $1)',
    [a, b],
  );
  return Boolean(rowCount);
}

export type Conversation = { id: string; otherId: string; ended: boolean };

/** The conversation, only if this user is one of its two members. */
export async function requireMember(conversationId: unknown, userId: string): Promise<Conversation> {
  const { rows } = await pool.query(
    `SELECT id, CASE WHEN user_a_id = $2 THEN user_b_id ELSE user_a_id END AS "otherId", ended_at IS NOT NULL AS ended
     FROM conversations WHERE id = $1 AND (user_a_id = $2 OR user_b_id = $2)`,
    [uuid(conversationId, 'Conversation not found'), userId],
  );
  if (!rows[0]) throw new HttpError(404, 'Conversation not found');
  return rows[0];
}

/** Teenagers (13-17) and adults must never be put in a conversation, call or group together. */
export async function requireSameAgeGroup(userAId: string, userBId: string): Promise<void> {
  const [a, b] = await Promise.all([loadUser(userAId), loadUser(userBId)]);
  if (a.ageGroup !== b.ageGroup) throw new HttpError(403, 'You cannot talk with this user');
}

/** A conversation this person may still write or call in. */
export async function requireOpen(conversationId: unknown, me: Me): Promise<Conversation> {
  requireActive(me);
  const conversation = await requireMember(conversationId, me.id);
  if (conversation.ended) throw new HttpError(410, 'This conversation has ended');
  if (await isBlocked(me.id, conversation.otherId)) throw new HttpError(403, 'You cannot talk with this user');
  await requireSameAgeGroup(me.id, conversation.otherId);
  return conversation;
}
