import { pool } from '../db';
import { HttpError } from '../errors';
import { isUuid, requireAdult } from '../guard';

/*
 * Stories are text, or up to 60 seconds of audio kept as a data URL in Postgres.
 * The audience is people the author has had a conversation with. They last 24 hours.
 * Stories are for adults only until a teen version is approved.
 */
const MAX_TEXT = 500;
const MAX_AUDIO = 700_000; // characters of data URL, comfortably 60s of compressed speech
const AUDIO = /^data:audio\/(webm|mp4|ogg)(;codecs=[\w.,-]+)?;base64,[A-Za-z0-9+/]+=*$/;

/** True when $1 may see the stories of the author in s.user_id. */
const VISIBLE = `(s.user_id = $1 OR (
  EXISTS (SELECT 1 FROM conversations c
          WHERE (c.user_a_id = $1 AND c.user_b_id = s.user_id) OR (c.user_b_id = $1 AND c.user_a_id = s.user_id))
  AND NOT EXISTS (SELECT 1 FROM reports r
          WHERE (r.reporter_id = $1 AND r.reported_user_id = s.user_id)
             OR (r.reporter_id = s.user_id AND r.reported_user_id = $1))
  AND u.age_group = '18+'))`;

export async function createStory(userId: string, type: unknown, content: unknown) {
  await requireAdult(userId);
  const clean = typeof content === 'string' ? content.trim() : '';
  if (type === 'text') {
    if (!clean) throw new HttpError(400, 'Write something first');
    if (clean.length > MAX_TEXT) throw new HttpError(400, `Stories can be up to ${MAX_TEXT} characters`);
  } else if (type === 'voice') {
    if (clean.length > MAX_AUDIO) throw new HttpError(413, 'That recording is too long');
    if (!AUDIO.test(clean)) throw new HttpError(400, 'That recording could not be read');
  } else {
    throw new HttpError(400, 'A story is either text or voice');
  }
  const { rows } = await pool.query(
    `INSERT INTO stories (user_id, type, content, expires_at)
     VALUES ($1, $2, $3, now() + interval '24 hours') RETURNING id`,
    [userId, type, clean]
  );
  return { id: rows[0].id as string };
}

/** The live stories this person may see, oldest first. Audio is fetched one story at a time. */
export async function listStories(userId: string) {
  await requireAdult(userId);
  const { rows } = await pool.query(
    `SELECT s.id, s.type, CASE WHEN s.type = 'text' THEN s.content END AS text,
            s.created_at AS "createdAt", s.user_id AS "authorId", u.display_name AS "authorName",
            s.user_id = $1 AS mine
     FROM stories s JOIN users u ON u.id = s.user_id
     WHERE s.expires_at > now() AND ${VISIBLE}
     ORDER BY s.created_at`,
    [userId]
  );
  return rows;
}

async function visibleStory(storyId: string, userId: string) {
  await requireAdult(userId);
  const { rows } = isUuid(storyId)
    ? await pool.query(
        `SELECT s.id, s.user_id, s.type, s.content FROM stories s JOIN users u ON u.id = s.user_id
         WHERE s.id = $2 AND s.expires_at > now() AND ${VISIBLE}`,
        [userId, storyId]
      )
    : { rows: [] };
  if (!rows[0]) throw new HttpError(404, 'This story is no longer available');
  return rows[0] as { id: string; user_id: string; type: 'text' | 'voice'; content: string };
}

export async function getStory(storyId: string, userId: string) {
  const story = await visibleStory(storyId, userId);
  return { id: story.id, type: story.type, content: story.content };
}

export async function deleteStory(storyId: string, userId: string): Promise<void> {
  const { rowCount } = isUuid(storyId)
    ? await pool.query('DELETE FROM stories WHERE id = $1 AND user_id = $2', [storyId, userId])
    : { rowCount: 0 };
  if (!rowCount) throw new HttpError(404, 'Story not found or not yours');
}

/** Keeps a copy of the story for moderators, and hides the two people from each other. */
export async function reportStory(storyId: string, reporterId: string, reason: unknown): Promise<void> {
  const clean = typeof reason === 'string' ? reason.trim().slice(0, 500) : '';
  if (!clean) throw new HttpError(400, 'reason required');
  const story = await visibleStory(storyId, reporterId);
  if (story.user_id === reporterId) throw new HttpError(400, 'You cannot report your own story');
  await pool.query(
    `INSERT INTO reports (reporter_id, reported_user_id, conversation_id, message_id, message_text, reason)
     SELECT $1, $2, c.id, $3, $4, $5 FROM conversations c
     WHERE (c.user_a_id = $1 AND c.user_b_id = $2) OR (c.user_b_id = $1 AND c.user_a_id = $2)
     ORDER BY c.created_at DESC LIMIT 1
     ON CONFLICT (reporter_id, message_id) DO NOTHING`,
    [reporterId, story.user_id, story.id, story.content, clean]
  );
}

export async function deleteExpiredStories(): Promise<void> {
  await pool.query('DELETE FROM stories WHERE expires_at < now()');
}
