import * as bcrypt from 'bcryptjs';
import { createHmac, randomUUID, timingSafeEqual } from 'crypto';
import { z } from 'zod';

import { pool } from '../db';
import { HttpError } from '../errors';
import { type Me } from '../guard';
import { checkPublicName } from './identity';

export const PURPOSES = ['just-talk', 'make-friends', 'deep-conversation', 'entertainment', 'need-someone-to-listen', 'nigerian-lounge'] as const;
export const INTERESTS = ['music', 'sports', 'technology', 'school', 'culture', 'books', 'work', 'everyday'] as const;

export const isModerator = (me: Me) =>
  (process.env.MODERATOR_EMAILS ?? '').toLowerCase().split(',').map((e) => e.trim()).includes(me.email);

export async function getProfile(me: Me) {
  const { rows } = await pool.query(
    `SELECT id, display_name AS "displayName", username, email, age_group AS "ageGroup",
            is_verified AS "isVerified", verification_status AS "verificationStatus", purpose, interests, language,
            notifications, message_ttl_hours AS "messageTtlHours", story_audience AS "storyAudience",
            allow_calls AS "allowCalls"
     FROM users WHERE id = $1`,
    [me.id],
  );
  return { ...rows[0], suspended: me.suspended, moderator: isModerator(me) };
}

export async function usernameProblem(name: string, userId: string): Promise<string | null> {
  try {
    const clean = checkPublicName(name);
    const { rowCount } = await pool.query(
      'SELECT 1 FROM users WHERE id <> $2 AND (lower(username) = lower($1) OR lower(display_name) = lower($1))',
      [clean, userId],
    );
    return rowCount ? 'That name is taken' : null;
  } catch (error) {
    if (error instanceof HttpError) return error.message;
    throw error;
  }
}

export async function setUsername(me: Me, name: string) {
  const problem = await usernameProblem(name, me.id);
  if (problem) throw new HttpError(problem === 'That name is taken' ? 409 : 400, problem);
  const clean = checkPublicName(name);
  try {
    await pool.query('UPDATE users SET username = $2, display_name = $2, updated_at = now() WHERE id = $1', [me.id, clean]);
  } catch (error) {
    if ((error as { code?: string }).code === '23505') throw new HttpError(409, 'That name is taken');
    throw error;
  }
}

const settings = z
  .object({
    displayName: z.string(),
    email: z.string().trim().toLowerCase().email('Enter a valid e-mail address'),
    currentPassword: z.string(),
    purpose: z.enum(PURPOSES),
    interests: z.array(z.enum(INTERESTS)).max(INTERESTS.length),
    language: z.enum(['en', 'pcm']),
    notifications: z.boolean(),
    messageTtlHours: z.union([z.literal(1), z.literal(8), z.literal(24)]),
    storyAudience: z.enum(['connections', 'nobody']),
    allowCalls: z.boolean(),
  })
  .partial()
  .strict();

const COLUMNS: Record<string, string> = {
  purpose: 'purpose',
  interests: 'interests',
  language: 'language',
  notifications: 'notifications',
  messageTtlHours: 'message_ttl_hours',
  storyAudience: 'story_audience',
  allowCalls: 'allow_calls',
};

async function checkPassword(userId: string, password: unknown) {
  const { rows } = await pool.query('SELECT password_hash FROM users WHERE id = $1', [userId]);
  if (typeof password !== 'string' || !(await bcrypt.compare(password, rows[0].password_hash))) {
    throw new HttpError(403, 'Your password is not correct');
  }
}

export async function updateSettings(me: Me, body: unknown) {
  const parsed = settings.safeParse(body);
  if (!parsed.success) throw new HttpError(400, parsed.error.issues[0]?.message ?? 'Invalid settings');
  const { displayName, email, currentPassword, ...rest } = parsed.data;

  if (email && email !== me.email) {
    await checkPassword(me.id, currentPassword);
    const taken = await pool.query('SELECT 1 FROM users WHERE email = $1 AND id <> $2', [email, me.id]);
    if (taken.rowCount) throw new HttpError(409, 'An account with this email already exists');
    await pool.query('UPDATE users SET email = $2 WHERE id = $1', [me.id, email]);
  }
  if (displayName && displayName !== me.displayName) await setUsername(me, displayName);
  for (const [key, value] of Object.entries(rest)) {
    await pool.query(`UPDATE users SET ${COLUMNS[key]} = $2, updated_at = now() WHERE id = $1`, [me.id, value]);
  }
}

/**
 * No verification provider has been chosen. With VERIFICATION_URL unset we record consent and say so;
 * nothing is ever marked verified except by a signed provider callback.
 */
export async function startVerification(me: Me, consent: unknown) {
  if (consent !== true) throw new HttpError(400, 'Your consent is needed to start verification');
  const provider = process.env.VERIFICATION_URL;
  const ref = randomUUID();
  const status = provider ? 'pending' : 'awaiting_provider';
  await pool.query(
    `UPDATE users SET verification_consent_at = now(), verification_ref = $2, verification_status = $3
     WHERE id = $1 AND verification_status <> 'verified'`,
    [me.id, ref, status],
  );
  return { status, url: provider ? `${provider}?ref=${ref}` : null };
}

export async function verificationCallback(body: { ref?: unknown; status?: unknown }, signature: unknown) {
  const secret = process.env.VERIFICATION_WEBHOOK_SECRET;
  if (!secret) throw new HttpError(404, 'Not found');
  const expected = Buffer.from(createHmac('sha256', secret).update(`${body.ref}.${body.status}`).digest('hex'));
  const given = Buffer.from(String(signature ?? ''));
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw new HttpError(401, 'Bad signature');
  if (body.status !== 'verified' && body.status !== 'failed') throw new HttpError(400, 'Unknown status');
  await pool.query(
    'UPDATE users SET verification_status = $2, is_verified = $3 WHERE verification_ref = $1',
    [body.ref, body.status, body.status === 'verified'],
  );
}

export async function exportData(me: Me) {
  const [messages, stories, requests] = await Promise.all([
    pool.query('SELECT text, created_at FROM messages WHERE sender_id = $1 AND expires_at > now()', [me.id]),
    pool.query('SELECT type, content, created_at FROM stories WHERE user_id = $1 AND expires_at > now()', [me.id]),
    pool.query('SELECT type, status, detail, created_at FROM account_requests WHERE user_id = $1', [me.id]),
  ]);
  return { profile: await getProfile(me), messages: messages.rows, stories: stories.rows, requests: requests.rows };
}

export async function correctionRequest(me: Me, detail: unknown) {
  if (typeof detail !== 'string' || !detail.trim()) throw new HttpError(400, 'Tell us what is wrong');
  await pool.query(
    `INSERT INTO account_requests (user_id, type, detail, status) VALUES ($1, 'correction', $2, 'open')`,
    [me.id, detail.slice(0, 1000)],
  );
}

/** Deletes at once, unless a safety report about the account is still open (a legal hold). */
export async function deleteAccount(me: Me, password: unknown): Promise<{ status: 'deleted' | 'held' }> {
  await checkPassword(me.id, password);
  const held = await pool.query(`SELECT 1 FROM reports WHERE reported_id = $1 AND status = 'open'`, [me.id]);
  if (held.rowCount) {
    await pool.query(
      `INSERT INTO account_requests (user_id, type, status)
       SELECT $1, 'deletion', 'held' WHERE NOT EXISTS
         (SELECT 1 FROM account_requests WHERE user_id = $1 AND type = 'deletion' AND status = 'held')`,
      [me.id],
    );
    return { status: 'held' };
  }
  await pool.query('DELETE FROM messages WHERE sender_id = $1', [me.id]);
  await pool.query('DELETE FROM users WHERE id = $1', [me.id]);
  return { status: 'deleted' };
}
