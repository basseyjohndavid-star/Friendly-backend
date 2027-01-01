import { randomBytes } from 'crypto';

import { pool } from '../db';
import { HttpError } from '../errors';
import { isBlocked, loadUser, type Me, requireActive, requireAdult, uuid } from '../guard';
import { emit } from '../realtime';
import { roomToken } from './calls';
import { report } from './moderation';

const MAX_MEMBERS = 50;
const MAX_IMAGE_BYTES = 600_000;
export const imagesEnabled = () => process.env.GROUP_IMAGES_ENABLED === 'true';

const cleanName = (value: unknown) => {
  const name = String(value ?? '').trim();
  if (name.length < 2 || name.length > 40) throw new HttpError(400, 'Group names are 2 to 40 characters');
  return name;
};

async function membership(me: Me, groupId: string) {
  const { rows } = await pool.query(
    `SELECT g.*, m.role FROM groups g JOIN group_members m ON m.group_id = g.id
     WHERE g.id = $1 AND m.user_id = $2 AND g.age_group = $3`,
    [uuid(groupId, 'Group not found'), me.id, me.ageGroup],
  );
  if (!rows[0]) throw new HttpError(404, 'Group not found');
  return rows[0] as { id: string; name: string; privacy: string; admins_only_post: boolean; invite_code: string; role: string };
}

async function requireAdmin(me: Me, groupId: string) {
  const group = await membership(me, groupId);
  if (group.role !== 'admin') throw new HttpError(403, 'Only group admins can do that');
  return group;
}

const changed = (groupId: string) => emit(`group:${groupId}`, 'group-changed', { groupId });

export async function myGroups(me: Me) {
  const mine = await pool.query(
    `SELECT g.id, g.name, last.text AS "lastText", last.kind AS "lastKind"
     FROM groups g JOIN group_members m ON m.group_id = g.id AND m.user_id = $1
     LEFT JOIN LATERAL (SELECT text, kind, created_at FROM group_messages
                        WHERE group_id = g.id AND expires_at > now() ORDER BY created_at DESC LIMIT 1) last ON true
     WHERE g.age_group = $2 ORDER BY COALESCE(last.created_at, g.created_at) DESC`,
    [me.id, me.ageGroup],
  );
  const open = await pool.query(
    `SELECT g.id, g.name, (SELECT count(*)::int FROM group_members WHERE group_id = g.id) AS members
     FROM groups g WHERE g.privacy = 'public' AND g.age_group = $2
       AND NOT EXISTS (SELECT 1 FROM group_members WHERE group_id = g.id AND user_id = $1)
     ORDER BY g.created_at DESC LIMIT 30`,
    [me.id, me.ageGroup],
  );
  return { groups: mine.rows, discover: open.rows };
}

export async function createGroup(me: Me, body: Record<string, unknown>) {
  requireActive(me);
  const { rows } = await pool.query(
    'INSERT INTO groups (name, age_group, privacy, invite_code) VALUES ($1, $2, $3, $4) RETURNING id',
    [cleanName(body.name), me.ageGroup, body.privacy === 'public' ? 'public' : 'private', randomBytes(6).toString('hex')],
  );
  await pool.query(`INSERT INTO group_members (group_id, user_id, role) VALUES ($1, $2, 'admin')`, [rows[0].id, me.id]);
  return { id: rows[0].id as string };
}

async function addUser(groupId: string, userId: string) {
  const blocked = await pool.query(
    `SELECT 1 FROM group_members m JOIN blocks b ON (b.blocker_id = m.user_id AND b.blocked_id = $2)
     WHERE m.group_id = $1 AND m.role = 'admin'`,
    [groupId, userId],
  );
  if (blocked.rowCount) throw new HttpError(403, 'This person cannot join the group');
  const count = await pool.query('SELECT count(*)::int AS n FROM group_members WHERE group_id = $1', [groupId]);
  if (count.rows[0].n >= MAX_MEMBERS) throw new HttpError(409, 'This group is full');
  await pool.query('INSERT INTO group_members (group_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [groupId, userId]);
  emit(`user:${userId}`, 'groups-changed');
  changed(groupId);
}

/** Join a public group by id, or any group with its invite code. */
export async function join(me: Me, body: Record<string, unknown>) {
  requireActive(me);
  const { rows } = body.code
    ? await pool.query('SELECT id FROM groups WHERE invite_code = $1 AND age_group = $2', [String(body.code).trim(), me.ageGroup])
    : await pool.query(`SELECT id FROM groups WHERE id = $1 AND privacy = 'public' AND age_group = $2`, [
        uuid(body.groupId, 'Group not found'),
        me.ageGroup,
      ]);
  if (!rows[0]) throw new HttpError(404, 'Group not found');
  await addUser(rows[0].id, me.id);
  return { id: rows[0].id as string };
}

/** Admins add people from their own connections, never strangers. */
export async function addMember(me: Me, groupId: string, userId: unknown) {
  await requireAdmin(me, groupId);
  const other = uuid(userId, 'Person not found');
  const connected = await pool.query(
    'SELECT 1 FROM connections WHERE user_a = LEAST($1::uuid, $2::uuid) AND user_b = GREATEST($1::uuid, $2::uuid)',
    [me.id, other],
  );
  if (!connected.rowCount || (await isBlocked(me.id, other)) || (await loadUser(other)).ageGroup !== me.ageGroup) {
    throw new HttpError(403, 'You can only add your own connections');
  }
  await addUser(groupId, other);
}

async function tidy(groupId: string) {
  // A group always has an admin while it has members.
  await pool.query(
    `UPDATE group_members SET role = 'admin' WHERE group_id = $1
     AND user_id = (SELECT user_id FROM group_members WHERE group_id = $1 ORDER BY joined_at LIMIT 1)
     AND NOT EXISTS (SELECT 1 FROM group_members WHERE group_id = $1 AND role = 'admin')`,
    [groupId],
  );
  await pool.query('DELETE FROM groups WHERE id = $1 AND NOT EXISTS (SELECT 1 FROM group_members WHERE group_id = $1)', [groupId]);
  changed(groupId);
}

export async function removeMember(me: Me, groupId: string, userId: string) {
  if (userId === me.id) await membership(me, groupId);
  else await requireAdmin(me, groupId);
  await pool.query('DELETE FROM group_members WHERE group_id = $1 AND user_id = $2', [groupId, uuid(userId)]);
  emit(`user:${userId}`, 'groups-changed');
  await tidy(groupId);
}

export async function setRole(me: Me, groupId: string, userId: string, role: unknown) {
  await requireAdmin(me, groupId);
  if (role !== 'admin' && role !== 'member') throw new HttpError(400, 'Unknown role');
  await pool.query('UPDATE group_members SET role = $3 WHERE group_id = $1 AND user_id = $2', [groupId, uuid(userId), role]);
  await tidy(groupId);
}

export async function updateGroup(me: Me, groupId: string, body: Record<string, unknown>) {
  await requireAdmin(me, groupId);
  if (body.name !== undefined) await pool.query('UPDATE groups SET name = $2 WHERE id = $1', [groupId, cleanName(body.name)]);
  if (body.privacy === 'public' || body.privacy === 'private') {
    await pool.query('UPDATE groups SET privacy = $2 WHERE id = $1', [groupId, body.privacy]);
  }
  if (typeof body.adminsOnlyPost === 'boolean') {
    await pool.query('UPDATE groups SET admins_only_post = $2 WHERE id = $1', [groupId, body.adminsOnlyPost]);
  }
  changed(groupId);
}

export async function thread(me: Me, groupId: string) {
  const group = await membership(me, groupId);
  const members = await pool.query(
    `SELECT u.id, u.display_name AS "name", m.role FROM group_members m JOIN users u ON u.id = m.user_id
     WHERE m.group_id = $1 ORDER BY m.role, u.display_name`,
    [group.id],
  );
  const messages = await pool.query(
    `SELECT * FROM (
       SELECT g.id, g.sender_id AS "sender", u.display_name AS "author", g.kind, g.text, g.options,
              g.created_at AS "createdAt",
              (SELECT json_object_agg(choice, n) FROM (SELECT choice, count(*)::int AS n FROM poll_votes WHERE message_id = g.id GROUP BY choice) v) AS votes,
              (SELECT choice FROM poll_votes WHERE message_id = g.id AND user_id = $2) AS "myVote"
       FROM group_messages g JOIN users u ON u.id = g.sender_id
       WHERE g.group_id = $1 AND g.expires_at > now()
         AND NOT EXISTS (SELECT 1 FROM blocks b WHERE b.blocker_id = $2 AND b.blocked_id = g.sender_id)
       ORDER BY g.created_at DESC LIMIT 200
     ) recent ORDER BY "createdAt"`,
    [group.id, me.id],
  );
  const connections = await pool.query(
    `SELECT u.id, u.display_name AS "name" FROM connections k
     JOIN users u ON u.id = CASE WHEN k.user_a = $2 THEN k.user_b ELSE k.user_a END
     WHERE (k.user_a = $2 OR k.user_b = $2) AND u.age_group = $3
       AND NOT EXISTS (SELECT 1 FROM group_members WHERE group_id = $1 AND user_id = u.id)`,
    [group.id, me.id, me.ageGroup],
  );
  return {
    group: {
      id: group.id,
      name: group.name,
      privacy: group.privacy,
      adminsOnlyPost: group.admins_only_post,
      admin: group.role === 'admin',
      inviteCode: group.role === 'admin' || group.privacy === 'public' ? group.invite_code : null,
    },
    members: members.rows,
    addable: group.role === 'admin' ? connections.rows : [],
    messages: messages.rows,
    can: { images: imagesEnabled() && me.ageGroup === '18+', calls: me.ageGroup === '18+' },
  };
}

export async function post(me: Me, groupId: string, body: Record<string, unknown>) {
  requireActive(me);
  const group = await membership(me, groupId);
  if (group.admins_only_post && group.role !== 'admin') throw new HttpError(403, 'Only admins can post in this group');
  const kind = String(body.kind ?? 'text');
  let text = String(body.text ?? '').trim();
  let options: string[] | null = null;
  let image: Buffer | null = null;
  let mime: string | null = null;

  if (kind === 'poll') {
    options = Array.isArray(body.options) ? body.options.map((o) => String(o).trim()).filter(Boolean) : [];
    if (!text || options.length < 2 || options.length > 6) throw new HttpError(400, 'A poll needs a question and 2 to 6 choices');
    if (options.some((o) => o.length > 100)) throw new HttpError(400, 'Keep each choice under 100 characters');
  } else if (kind === 'image') {
    requireAdult(me, 'Images');
    if (!imagesEnabled()) throw new HttpError(403, 'Images are not switched on yet');
    mime = String(body.mime ?? '');
    image = Buffer.from(String(body.image ?? ''), 'base64');
    // Check the file's own first bytes, not just the type the client claims.
    const jpeg = image[0] === 0xff && image[1] === 0xd8;
    const png = image.subarray(0, 4).toString('hex') === '89504e47';
    if (!((mime === 'image/jpeg' && jpeg) || (mime === 'image/png' && png))) throw new HttpError(400, 'Send a JPEG or PNG image');
    if (image.length > MAX_IMAGE_BYTES) throw new HttpError(400, 'That image is too large');
    text = 'Photo';
  } else if (kind !== 'text') {
    throw new HttpError(400, 'Unknown message type');
  }
  if (!text || text.length > 2000) throw new HttpError(400, 'Messages must be 1 to 2000 characters');

  await pool.query(
    `INSERT INTO group_messages (group_id, sender_id, kind, text, options, image, mime, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, now() + interval '24 hours')`,
    [group.id, me.id, kind, text, options, image, mime],
  );
  changed(group.id);
}

async function message(me: Me, groupId: string, messageId: string) {
  await membership(me, groupId);
  const { rows } = await pool.query(
    'SELECT * FROM group_messages WHERE id = $1 AND group_id = $2 AND expires_at > now()',
    [uuid(messageId, 'Message not found'), groupId],
  );
  if (!rows[0]) throw new HttpError(404, 'Message not found');
  return rows[0];
}

export async function vote(me: Me, groupId: string, messageId: string, choice: unknown) {
  const poll = await message(me, groupId, messageId);
  const n = Number(choice);
  if (poll.kind !== 'poll' || !Number.isInteger(n) || n < 0 || n >= poll.options.length) throw new HttpError(400, 'Unknown choice');
  await pool.query(
    'INSERT INTO poll_votes VALUES ($1, $2, $3) ON CONFLICT (message_id, user_id) DO UPDATE SET choice = $3',
    [poll.id, me.id, n],
  );
  changed(groupId);
}

export async function image(me: Me, groupId: string, messageId: string) {
  const row = await message(me, groupId, messageId);
  if (!row.image) throw new HttpError(404, 'Message not found');
  return { mime: row.mime as string, image: (row.image as Buffer).toString('base64') };
}

export async function reportMessage(me: Me, groupId: string, messageId: string, body: { category?: unknown; note?: unknown }) {
  const row = await message(me, groupId, messageId);
  await report(me, row.sender_id, 'Group', body, row.text);
}

export async function callToken(me: Me, groupId: string) {
  requireActive(me);
  requireAdult(me, 'Voice calls');
  const group = await membership(me, groupId);
  return roomToken(`group:${group.id}`, me);
}
