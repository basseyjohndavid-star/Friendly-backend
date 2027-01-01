import { AccessToken, RoomServiceClient, TrackSource } from 'livekit-server-sdk';

import { pool } from '../db';
import { HttpError } from '../errors';
import { type Me, requireAdult, requireMember, requireOpen, uuid } from '../guard';
import { emit } from '../realtime';

const RING_SECONDS = 45;
const COOLDOWN_MINUTES = 5;

function livekit() {
  const { LIVEKIT_URL: url, LIVEKIT_API_KEY: key, LIVEKIT_API_SECRET: secret } = process.env;
  if (!url || !key || !secret) throw new HttpError(503, 'Voice calls are not set up yet');
  return { url, key, secret };
}

/** A short-lived pass into one LiveKit room, audio only. */
export async function roomToken(room: string, me: Me) {
  const { url, key, secret } = livekit();
  const accessToken = new AccessToken(key, secret, { identity: me.id, name: me.displayName, ttl: '10m' });
  accessToken.addGrant({
    roomJoin: true,
    room,
    canPublishSources: [TrackSource.MICROPHONE],
    canSubscribe: true,
    canPublishData: false,
  });
  return { url, token: await accessToken.toJwt() };
}

async function closeRoom(room: string) {
  try {
    const { url, key, secret } = livekit();
    await new RoomServiceClient(url.replace(/^ws/, 'http'), key, secret).deleteRoom(room);
  } catch {
    // The room may never have opened.
  }
}

const expireRinging = () =>
  pool.query(
    `UPDATE calls SET status = 'missed', updated_at = now()
     WHERE status = 'ringing' AND created_at < now() - interval '${RING_SECONDS} seconds'`,
  );

const FIELDS = `c.id, c.conversation_id AS "conversationId", c.status, c.caller_id AS "callerId"`;

export async function currentCall(me: Me, conversationId: string) {
  await requireMember(conversationId, me.id);
  await expireRinging();
  const { rows } = await pool.query(
    `SELECT ${FIELDS} FROM calls c WHERE c.conversation_id = $1 ORDER BY c.created_at DESC LIMIT 1`,
    [conversationId],
  );
  return rows[0] ? { ...rows[0], mine: rows[0].callerId === me.id } : null;
}

export async function incomingCall(me: Me) {
  await expireRinging();
  const { rows } = await pool.query(
    `SELECT ${FIELDS}, u.display_name AS "name" FROM calls c JOIN users u ON u.id = c.caller_id
     WHERE c.callee_id = $1 AND c.status = 'ringing' ORDER BY c.created_at DESC LIMIT 1`,
    [me.id],
  );
  return rows[0] ?? null;
}

const changed = (call: { conversationId: string }, ...users: string[]) => {
  emit(`room:${call.conversationId}`, 'call-changed');
  users.forEach((id) => emit(`user:${id}`, 'call-changed'));
};

/** Invite only: no token and no room until the other person accepts. */
export async function invite(me: Me, conversationId: string) {
  requireAdult(me, 'Voice calls');
  const conversation = await requireOpen(conversationId, me);
  livekit();
  await expireRinging();
  const other = await pool.query('SELECT allow_calls FROM users WHERE id = $1', [conversation.otherId]);
  if (!other.rows[0]?.allow_calls) throw new HttpError(403, 'This person is not taking calls');
  const live = await currentCall(me, conversation.id);
  if (live && (live.status === 'ringing' || live.status === 'accepted')) return live;
  const cooling = await pool.query(
    `SELECT 1 FROM calls WHERE conversation_id = $1 AND caller_id = $2 AND status IN ('declined', 'missed')
     AND updated_at > now() - interval '${COOLDOWN_MINUTES} minutes'`,
    [conversation.id, me.id],
  );
  if (cooling.rowCount) throw new HttpError(429, `Wait ${COOLDOWN_MINUTES} minutes before calling again. You can keep chatting.`);
  await pool.query('INSERT INTO calls (conversation_id, caller_id, callee_id) VALUES ($1, $2, $3)', [
    conversation.id,
    me.id,
    conversation.otherId,
  ]);
  changed({ conversationId: conversation.id }, conversation.otherId);
  return currentCall(me, conversation.id);
}

const MOVES = {
  accept: { from: ['ringing'], to: 'accepted', who: 'callee' },
  decline: { from: ['ringing'], to: 'declined', who: 'callee' },
  cancel: { from: ['ringing'], to: 'cancelled', who: 'caller' },
  end: { from: ['accepted'], to: 'ended', who: 'either' },
} as const;

export async function answer(me: Me, callId: string, move: string) {
  const rule = MOVES[move as keyof typeof MOVES];
  if (!rule) throw new HttpError(404, 'Not found');
  await expireRinging();
  const { rows } = await pool.query('SELECT * FROM calls WHERE id = $1 AND (caller_id = $2 OR callee_id = $2)', [
    uuid(callId, 'Call not found'),
    me.id,
  ]);
  const call = rows[0];
  if (!call) throw new HttpError(404, 'Call not found');
  if (rule.who !== 'either' && call[`${rule.who}_id`] !== me.id) throw new HttpError(403, 'Not allowed');
  if (move === 'accept') {
    requireAdult(me, 'Voice calls');
    await requireOpen(call.conversation_id, me);
  }
  const moved = await pool.query(
    'UPDATE calls SET status = $2, updated_at = now() WHERE id = $1 AND status = ANY($3) RETURNING id',
    [call.id, rule.to, rule.from],
  );
  if (!moved.rowCount) throw new HttpError(409, 'This call is over');
  if (move === 'end') await closeRoom(`conversation:${call.conversation_id}`);
  changed({ conversationId: call.conversation_id }, call.caller_id, call.callee_id);
}

export async function callToken(me: Me, conversationId: string) {
  requireAdult(me, 'Voice calls');
  const conversation = await requireOpen(conversationId, me);
  const live = await currentCall(me, conversation.id);
  if (live?.status !== 'accepted') throw new HttpError(409, 'The call has not been accepted');
  return roomToken(`conversation:${conversation.id}`, me);
}

export async function endCallsIn(conversationId: string) {
  const { rowCount } = await pool.query(
    `UPDATE calls SET status = 'ended', updated_at = now() WHERE conversation_id = $1 AND status IN ('ringing', 'accepted')`,
    [conversationId],
  );
  if (rowCount) await closeRoom(`conversation:${conversationId}`);
}
