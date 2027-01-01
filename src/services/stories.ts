import { pool } from '../db';
import { HttpError } from '../errors';
import { type Me, requireActive, requireAdult, uuid } from '../guard';
import { report } from './moderation';

const MAX_AUDIO_BYTES = 1_200_000;

// Mine, plus those of connections who share with connections. Blocking removes the connection.
const VISIBLE = `s.expires_at > now() AND (s.user_id = $1 OR (u.story_audience = 'connections' AND EXISTS (
  SELECT 1 FROM connections k WHERE k.user_a = LEAST($1::uuid, s.user_id) AND k.user_b = GREATEST($1::uuid, s.user_id))))`;

export async function createStory(me: Me, body: Record<string, unknown>) {
  requireActive(me);
  requireAdult(me, 'Stories');
  let content = '';
  let audio: Buffer | null = null;
  let mime: string | null = null;
  let seconds: number | null = null;

  if (body.type === 'text') {
    content = String(body.content ?? '').trim();
    if (!content || content.length > 500) throw new HttpError(400, 'Write 1 to 500 characters');
  } else if (body.type === 'voice') {
    mime = String(body.mime ?? '');
    seconds = Math.ceil(Number(body.durationSeconds));
    if (!/^audio\/(webm|mp4|ogg|mpeg)(;.*)?$/.test(mime)) throw new HttpError(400, 'Voice stories must be audio');
    if (!(seconds >= 1 && seconds <= 60)) throw new HttpError(400, 'Voice stories can be up to 60 seconds');
    audio = Buffer.from(String(body.audio ?? ''), 'base64');
    if (!audio.length || audio.length > MAX_AUDIO_BYTES) throw new HttpError(400, 'That recording is too large');
  } else {
    throw new HttpError(400, 'Stories are text or voice only');
  }

  await pool.query(
    `INSERT INTO stories (user_id, type, content, audio, mime, duration_seconds, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, now() + interval '24 hours')`,
    [me.id, body.type, content, audio, mime, seconds],
  );
}

export async function listStories(me: Me) {
  requireAdult(me, 'Stories');
  const { rows } = await pool.query(
    `SELECT s.id, s.type, s.content, s.duration_seconds AS "durationSeconds", s.created_at AS "createdAt",
            u.display_name AS "name", s.user_id = $1 AS "mine"
     FROM stories s JOIN users u ON u.id = s.user_id WHERE ${VISIBLE} ORDER BY s.created_at DESC LIMIT 100`,
    [me.id],
  );
  return rows;
}

async function visibleStory(me: Me, id: string) {
  requireAdult(me, 'Stories');
  const { rows } = await pool.query(
    `SELECT s.* FROM stories s JOIN users u ON u.id = s.user_id WHERE s.id = $2 AND ${VISIBLE}`,
    [me.id, uuid(id, 'Story not found')],
  );
  if (!rows[0]) throw new HttpError(404, 'Story not found');
  return rows[0];
}

export async function storyAudio(me: Me, id: string) {
  const story = await visibleStory(me, id);
  if (!story.audio) throw new HttpError(404, 'Story not found');
  return { mime: story.mime as string, audio: (story.audio as Buffer).toString('base64') };
}

export async function deleteStory(me: Me, id: string) {
  const { rowCount } = await pool.query('DELETE FROM stories WHERE id = $1 AND user_id = $2', [uuid(id, 'Story not found'), me.id]);
  if (!rowCount) throw new HttpError(404, 'Story not found');
}

export async function reportStory(me: Me, id: string, body: { category?: unknown; note?: unknown }) {
  const story = await visibleStory(me, id);
  await report(me, story.user_id, 'Story', body, story.content || '(voice story)');
}
