import { pool } from '../db';
import { HttpError } from '../errors';

/** A waiting person who has not polled for this long has left (the app polls every 3s). */
const STALE_AFTER = '15 seconds';

/** Keep in step with the choices on the app's queue screen. "any" means the person chose to broaden. */
const PURPOSES = ['talk', 'friends', 'deep', 'fun', 'listen', 'lounge'];

/**
 * Join the queue, or check on it: the app calls this repeatedly while waiting.
 * Only people in the same age group (13-17 or 18+) are ever paired.
 */
export async function findMatch(userId: string, requested?: unknown): Promise<{ conversationId: string | null }> {
  const purpose = typeof requested === 'string' && PURPOSES.includes(requested) ? requested : 'any';
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // One matchmaking decision at a time, so nobody is paired twice.
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('matchmaking'))`);
    await client.query(`DELETE FROM match_queue WHERE last_seen < now() - interval '${STALE_AFTER}'`);

    const conversationId = await decide(client.query.bind(client), userId, purpose);
    await client.query('COMMIT');
    return { conversationId };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function decide(
  query: (sql: string, values: string[]) => Promise<{ rows: Record<string, string | null>[] }>,
  userId: string,
  purpose: string
): Promise<string | null> {
  // Someone else may have paired with us since the last check.
  const mine = await query('SELECT conversation_id FROM match_queue WHERE user_id = $1', [userId]);
  if (mine.rows[0]?.conversation_id) {
    await query('DELETE FROM match_queue WHERE user_id = $1', [userId]);
    return mine.rows[0].conversation_id;
  }

  const me = await query('SELECT age_group FROM users WHERE id = $1', [userId]);
  if (!me.rows[0]) throw new HttpError(401, 'Please log in');

  const partner = await query(
    `SELECT q.user_id FROM match_queue q JOIN users u ON u.id = q.user_id
     WHERE q.conversation_id IS NULL AND q.user_id <> $1 AND u.age_group = $2 AND q.purpose = $3
       AND NOT EXISTS (
         SELECT 1 FROM reports r
         WHERE (r.reporter_id = $1 AND r.reported_user_id = q.user_id)
            OR (r.reporter_id = q.user_id AND r.reported_user_id = $1))
     ORDER BY q.joined_at LIMIT 1`,
    [userId, me.rows[0].age_group as string, purpose]
  );

  if (!partner.rows[0]) {
    await query(
      `INSERT INTO match_queue (user_id, purpose) VALUES ($1, $2)
       ON CONFLICT (user_id) DO UPDATE SET last_seen = now(), purpose = $2`,
      [userId, purpose]
    );
    return null;
  }

  const partnerId = partner.rows[0].user_id as string;
  const created = await query('INSERT INTO conversations (user_a_id, user_b_id) VALUES ($1, $2) RETURNING id', [
    partnerId,
    userId,
  ]);
  const conversationId = created.rows[0].id as string;
  await query('UPDATE match_queue SET conversation_id = $2 WHERE user_id = $1', [partnerId, conversationId]);
  await query('DELETE FROM match_queue WHERE user_id = $1', [userId]);
  return conversationId;
}

export async function leaveQueue(userId: string): Promise<void> {
  await pool.query('DELETE FROM match_queue WHERE user_id = $1', [userId]);
}
