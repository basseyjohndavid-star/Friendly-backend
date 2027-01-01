import { pool } from '../db';
import { HttpError } from '../errors';
import { type Me, requireActive } from '../guard';

/** A waiting person who has not polled for this long has left (the app polls every 3s). */
const STALE_AFTER = '15 seconds';

export type QueueState = { conversationId: string | null; waitedSeconds: number; broadened: boolean };

/**
 * Join the queue, or check on it: the app calls this repeatedly while waiting.
 * Age group is a hard rule. Purpose and language must also match until BOTH people broaden their search.
 * Blocked people, and pairs with an open or recently ended chat, are never paired.
 */
export async function findMatch(me: Me, broaden: boolean): Promise<QueueState> {
  requireActive(me);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // One matchmaking decision at a time, so nobody is paired twice.
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('matchmaking'))`);
    await client.query(`DELETE FROM match_queue WHERE last_seen < now() - interval '${STALE_AFTER}'`);

    const done = async (state: QueueState) => {
      await client.query('COMMIT');
      return state;
    };

    // Someone else may have paired with us since the last check.
    const mine = (await client.query('SELECT conversation_id FROM match_queue WHERE user_id = $1', [me.id])).rows[0];
    if (mine?.conversation_id) {
      await client.query('DELETE FROM match_queue WHERE user_id = $1', [me.id]);
      return await done({ conversationId: mine.conversation_id, waitedSeconds: 0, broadened: false });
    }

    const row = (
      await client.query(
        `INSERT INTO match_queue (user_id, broadened) VALUES ($1, $2)
         ON CONFLICT (user_id) DO UPDATE SET last_seen = now(), broadened = match_queue.broadened OR $2
         RETURNING broadened, extract(epoch FROM now() - joined_at)::int AS waited`,
        [me.id, broaden],
      )
    ).rows[0];

    const partner = (
      await client.query(
        `SELECT q.user_id FROM match_queue q
         JOIN users u ON u.id = q.user_id
         JOIN users me ON me.id = $1
         WHERE q.conversation_id IS NULL AND q.user_id <> me.id AND u.age_group = $2
           AND (u.suspended_until IS NULL OR u.suspended_until < now())
           AND ((u.language = me.language AND u.purpose IS NOT DISTINCT FROM me.purpose) OR ($3 AND q.broadened))
           AND NOT EXISTS (SELECT 1 FROM blocks b WHERE (b.blocker_id = me.id AND b.blocked_id = u.id)
                                                     OR (b.blocker_id = u.id AND b.blocked_id = me.id))
           AND NOT EXISTS (SELECT 1 FROM conversations c
                           WHERE ((c.user_a_id = me.id AND c.user_b_id = u.id) OR (c.user_a_id = u.id AND c.user_b_id = me.id))
                             AND (c.ended_at IS NULL OR c.ended_at > now() - interval '1 hour'))
         ORDER BY cardinality(ARRAY(SELECT unnest(u.interests) INTERSECT SELECT unnest(me.interests))) DESC, q.joined_at
         LIMIT 1`,
        [me.id, me.ageGroup, row.broadened],
      )
    ).rows[0];

    if (!partner) return await done({ conversationId: null, waitedSeconds: row.waited, broadened: row.broadened });

    const created = await client.query(
      'INSERT INTO conversations (user_a_id, user_b_id) VALUES ($1, $2) RETURNING id',
      [partner.user_id, me.id],
    );
    const conversationId: string = created.rows[0].id;
    await client.query('UPDATE match_queue SET conversation_id = $2 WHERE user_id = $1', [partner.user_id, conversationId]);
    await client.query('DELETE FROM match_queue WHERE user_id = $1', [me.id]);
    return await done({ conversationId, waitedSeconds: row.waited, broadened: row.broadened });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    if (error instanceof HttpError) throw error;
    throw error;
  } finally {
    client.release();
  }
}

export async function leaveQueue(userId: string): Promise<void> {
  await pool.query('DELETE FROM match_queue WHERE user_id = $1', [userId]);
}
