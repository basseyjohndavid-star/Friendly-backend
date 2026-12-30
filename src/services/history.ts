import { pool } from '../db';

// Raw queries return timestamps as Postgres text, which some browsers cannot parse.
const iso = (value: string | Date | null) => (value === null ? null : new Date(value).toISOString());

/** This person's conversations, newest activity first. Expired messages are never previewed. */
export async function listConversations(userId: string) {
  const { rows } = await pool.query(
    `SELECT c.id, u.display_name AS "name", c.created_at AS "createdAt", c.ended_at AS "endedAt",
            m.text AS "lastText", m.created_at AS "lastAt", (m.sender_id = $1::text) AS "lastMine"
     FROM conversations c
     JOIN users u ON u.id = CASE WHEN c.user_a_id = $1::uuid THEN c.user_b_id ELSE c.user_a_id END
     LEFT JOIN LATERAL (
       SELECT text, sender_id, created_at FROM messages
       WHERE conversation_id = c.id AND expires_at > now()
       ORDER BY created_at DESC LIMIT 1
     ) m ON true
     WHERE c.user_a_id = $1::uuid OR c.user_b_id = $1::uuid
     ORDER BY COALESCE(m.created_at, c.created_at) DESC
     LIMIT 100`,
    [userId],
  );
  return rows.map((r) => ({ ...r, createdAt: iso(r.createdAt), endedAt: iso(r.endedAt), lastAt: iso(r.lastAt) }));
}

/** The newest unexpired messages of a conversation, oldest first. Check membership before calling. */
export async function listMessages(conversationId: string) {
  const { rows } = await pool.query(
    `SELECT * FROM (
       SELECT id, sender_id AS "sender", text, created_at AS "createdAt",
              client_idempotency_key AS "clientKey"
       FROM messages WHERE conversation_id = $1 AND expires_at > now()
       ORDER BY created_at DESC LIMIT 200
     ) recent ORDER BY "createdAt"`,
    [conversationId],
  );
  return rows.map((r) => ({ ...r, createdAt: iso(r.createdAt) }));
}

/** What a person may see about an account: their own, and the other member's chosen name. */
export async function getProfile(userId: string) {
  const { rows } = await pool.query(
    `SELECT display_name AS "displayName", email, age_group AS "ageGroup", is_verified AS "isVerified"
     FROM users WHERE id = $1`,
    [userId],
  );
  return rows[0];
}

export async function getOtherName(conversationId: string, userId: string): Promise<string> {
  const { rows } = await pool.query(
    `SELECT u.display_name AS "name" FROM conversations c
     JOIN users u ON u.id = CASE WHEN c.user_a_id = $2::uuid THEN c.user_b_id ELSE c.user_a_id END
     WHERE c.id = $1`,
    [conversationId, userId],
  );
  return rows[0]?.name ?? 'Someone';
}
