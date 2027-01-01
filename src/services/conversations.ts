import { randomUUID } from 'crypto';

import { pool } from '../db';
import { HttpError } from '../errors';
import { type Me, requireMember, requireOpen, uuid } from '../guard';
import { emit } from '../realtime';
import { endCallsIn } from './calls';
import { report } from './moderation';

// Raw queries return timestamps as Postgres text, which some browsers cannot parse.
const iso = (value: string | Date | null) => (value === null ? null : new Date(value).toISOString());

const pair = (a: string, b: string) => (a < b ? [a, b] : [b, a]);

/** This person's conversations, newest activity first. Expired messages are never previewed. */
export async function listConversations(userId: string) {
  const { rows } = await pool.query(
    `SELECT c.id, u.display_name AS "name", c.created_at AS "createdAt", c.ended_at AS "endedAt",
            m.text AS "lastText", m.created_at AS "lastAt", (m.sender_id = $1::text) AS "lastMine",
            EXISTS (SELECT 1 FROM connections k WHERE k.user_a = LEAST($1::uuid, u.id) AND k.user_b = GREATEST($1::uuid, u.id)) AS "connected"
     FROM conversations c
     JOIN users u ON u.id = CASE WHEN c.user_a_id = $1::uuid THEN c.user_b_id ELSE c.user_a_id END
     LEFT JOIN LATERAL (
       SELECT text, sender_id, created_at FROM messages
       WHERE conversation_id = c.id AND expires_at > now()
       ORDER BY created_at DESC LIMIT 1
     ) m ON true
     WHERE (c.user_a_id = $1::uuid OR c.user_b_id = $1::uuid)
       AND NOT EXISTS (SELECT 1 FROM blocks b WHERE (b.blocker_id = $1::uuid AND b.blocked_id = u.id)
                                                 OR (b.blocker_id = u.id AND b.blocked_id = $1::uuid))
     ORDER BY COALESCE(m.created_at, c.created_at) DESC
     LIMIT 100`,
    [userId],
  );
  return rows.map((r) => ({ ...r, createdAt: iso(r.createdAt), endedAt: iso(r.endedAt), lastAt: iso(r.lastAt) }));
}

/** One conversation: the other person's chosen name, its state and the unexpired messages. */
export async function getThread(id: string, userId: string) {
  const conversation = await requireMember(id, userId);
  const [other, mine, connected, messages] = await Promise.all([
    pool.query('SELECT display_name FROM users WHERE id = $1', [conversation.otherId]),
    pool.query('SELECT 1 FROM reconnect_requests WHERE conversation_id = $1 AND user_id = $2', [id, userId]),
    pool.query('SELECT 1 FROM connections WHERE user_a = $1 AND user_b = $2', pair(userId, conversation.otherId)),
    pool.query(
      `SELECT * FROM (
         SELECT id, sender_id AS "sender", text, created_at AS "createdAt", client_idempotency_key AS "clientKey"
         FROM messages WHERE conversation_id = $1 AND expires_at > now()
         ORDER BY created_at DESC LIMIT 200
       ) recent ORDER BY "createdAt"`,
      [id],
    ),
  ]);
  return {
    name: other.rows[0]?.display_name ?? 'Someone',
    ended: conversation.ended,
    // The other person's request stays private until both have asked.
    reconnectRequested: Boolean(mine.rowCount),
    connected: Boolean(connected.rowCount),
    messages: messages.rows.map((r) => ({ ...r, createdAt: iso(r.createdAt) })),
  };
}

export async function sendMessage(me: Me, conversationId: unknown, text: unknown, clientKey?: unknown) {
  const conversation = await requireOpen(conversationId, me);
  if (typeof text !== 'string' || !text.trim() || text.length > 2000) {
    throw new HttpError(400, 'Messages must be 1 to 2000 characters');
  }
  const key = typeof clientKey === 'string' && clientKey ? clientKey : randomUUID();
  // A retry of a message that did arrive must not store it twice.
  const existing = await pool.query(
    'SELECT id FROM messages WHERE conversation_id = $1 AND sender_id = $2 AND client_idempotency_key = $3',
    [conversation.id, me.id, key],
  );
  if (existing.rows[0]) return existing.rows[0].id as string;

  const { rows } = await pool.query(
    `INSERT INTO messages (conversation_id, sender_id, text, client_idempotency_key, expires_at)
     SELECT $1, $2, $3, $4, now() + make_interval(hours => message_ttl_hours) FROM users WHERE id = $5
     RETURNING id, created_at`,
    [conversation.id, me.id, text, key, me.id],
  );
  emit(`room:${conversation.id}`, 'receive-message', {
    id: rows[0].id,
    sender: me.id,
    text,
    createdAt: rows[0].created_at,
    conversationId: conversation.id,
    clientKey: key,
  });
  return rows[0].id as string;
}

/** End or skip. Either person can, at any time; nobody is told which one it was. */
export async function endConversation(me: Me, id: string) {
  const conversation = await requireMember(id, me.id);
  await pool.query('UPDATE conversations SET ended_at = COALESCE(ended_at, now()) WHERE id = $1', [conversation.id]);
  await endCallsIn(conversation.id);
  emit(`room:${conversation.id}`, 'conversation-changed');
}

export async function requestReconnect(me: Me, id: string) {
  const conversation = await requireMember(id, me.id);
  if (!conversation.ended) throw new HttpError(409, 'End the conversation before asking to reconnect');
  const blocked = await pool.query(
    'SELECT 1 FROM blocks WHERE (blocker_id = $1 AND blocked_id = $2) OR (blocker_id = $2 AND blocked_id = $1)',
    [me.id, conversation.otherId],
  );
  if (blocked.rowCount) throw new HttpError(403, 'You cannot talk with this user');
  await pool.query('INSERT INTO reconnect_requests VALUES ($1, $2) ON CONFLICT DO NOTHING', [conversation.id, me.id]);
  const both = await pool.query('SELECT count(*)::int AS n FROM reconnect_requests WHERE conversation_id = $1', [conversation.id]);
  if (both.rows[0].n < 2) return { connected: false };
  await pool.query('INSERT INTO connections VALUES ($1, $2) ON CONFLICT DO NOTHING', pair(me.id, conversation.otherId));
  await pool.query('UPDATE conversations SET ended_at = NULL WHERE id = $1', [conversation.id]);
  await pool.query('DELETE FROM reconnect_requests WHERE conversation_id = $1', [conversation.id]);
  emit(`room:${conversation.id}`, 'conversation-changed');
  return { connected: true };
}

export async function blockUser(me: Me, otherId: string) {
  await pool.query('INSERT INTO blocks VALUES ($1, $2) ON CONFLICT DO NOTHING', [me.id, otherId]);
  await pool.query('DELETE FROM connections WHERE user_a = $1 AND user_b = $2', pair(me.id, otherId));
}

export async function blockInConversation(me: Me, id: string) {
  const conversation = await requireMember(id, me.id);
  await blockUser(me, conversation.otherId);
  await endConversation(me, id);
}

/** Moderators get only the few messages around what was reported, not the whole chat. */
export async function reportConversation(me: Me, id: string, body: { category?: unknown; note?: unknown; messageId?: unknown }) {
  const conversation = await requireMember(id, me.id);
  const { rows } = body.messageId
    ? await pool.query('SELECT sender_id, text FROM messages WHERE id = $1 AND conversation_id = $2', [
        uuid(body.messageId, 'Message not found'),
        conversation.id,
      ])
    : await pool.query(
        'SELECT sender_id, text FROM messages WHERE conversation_id = $1 AND sender_id = $2 ORDER BY created_at DESC LIMIT 5',
        [conversation.id, conversation.otherId],
      );
  await report(me, conversation.otherId, 'Chat', body, rows.reverse().map((m) => m.text).join('\n'));
}
