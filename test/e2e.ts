/** End-to-end checks against a running server and a throwaway database: API_URL, DATABASE_URL. */
import assert from 'node:assert';
import { Pool } from 'pg';
import { io } from 'socket.io-client';

const API = process.env.API_URL ?? 'http://localhost:3000';
const db = new Pool({ connectionString: process.env.DATABASE_URL });
const run = Date.now().toString(36);
let passed = 0;
const ok = (value: unknown, label: string) => {
  assert.ok(value, label);
  passed++;
  console.log('  ok', label);
};

type User = { id: string; token: string; email: string; name: string };

async function call(user: User | null, method: string, path: string, body?: unknown) {
  const res = await fetch(API + path, {
    method,
    headers: {
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(user ? { authorization: `Bearer ${user.token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: (await res.json()) as any };
}

async function register(name: string, year = 1995): Promise<User> {
  const email = `${name.toLowerCase()}-${run}@example.com`;
  const res = await call(null, 'POST', '/auth/register', {
    displayName: name,
    email,
    password: 'Password123',
    dateOfBirth: `01/01/${year}`,
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return { id: res.body.user.id, token: res.body.token, email, name };
}

const prefs = (u: User, purpose: string, language = 'en') => call(u, 'PATCH', '/me', { purpose, language });

async function match(a: User, b: User) {
  await call(a, 'POST', '/queue', {});
  const res = await call(b, 'POST', '/queue', {});
  await call(a, 'POST', '/queue', {});
  return res.body.conversationId as string | null;
}

async function clearQueue(...users: User[]) {
  await Promise.all(users.map((u) => call(u, 'DELETE', '/queue')));
}

async function main() {
  await db.query('DELETE FROM match_queue');

  console.log('age gate');
  const child = await call(null, 'POST', '/auth/register', {
    displayName: 'Kid', email: `kid-${run}@example.com`, password: 'Password123', dateOfBirth: `01/01/${new Date().getFullYear() - 10}`,
  });
  ok(child.status === 400, 'under 13 is refused');
  const [ada, bola, chi, dayo] = await Promise.all([register('Ada'), register('Bola'), register('Chi'), register('Dayo')]);
  const [teen, teen2] = await Promise.all([register('Teni', new Date().getFullYear() - 15), register('Tobi', new Date().getFullYear() - 16)]);
  ok((await call(teen, 'GET', '/me')).body.user.ageGroup === '13-17', '15 year old is in the teen group');

  console.log('username');
  for (const bad of ['call 08031234567', 'me@mail.com', 'snapchat me', 'Adm1n', 'ashawo']) {
    assert.ok((await call(ada, 'POST', '/username/check', { username: bad })).body.problem, bad);
  }
  ok(true, 'phone, email, handle, reserved and banned names are refused');
  ok((await call(ada, 'POST', '/username', { username: `Owl ${run}` })).status === 200, 'username is saved');
  ok((await call(bola, 'POST', '/username', { username: `owl ${run}` })).status === 409, 'a taken username is refused, ignoring case');

  console.log('verification');
  ok((await call(ada, 'POST', '/verification/start', {})).status === 400, 'needs consent');
  const v = await call(ada, 'POST', '/verification/start', { consent: true });
  ok(v.body.status === 'awaiting_provider' && (await call(ada, 'GET', '/me')).body.user.isVerified === false, 'no provider: recorded, not marked verified');

  console.log('matching');
  await prefs(ada, 'just-talk');
  await prefs(bola, 'make-friends');
  await prefs(chi, 'just-talk', 'pcm');
  await prefs(dayo, 'just-talk');
  await prefs(teen, 'just-talk');
  await prefs(teen2, 'just-talk');
  ok((await match(ada, bola)) === null, 'different purpose does not match');
  await clearQueue(ada, bola);
  ok((await match(ada, chi)) === null, 'different language does not match');
  await clearQueue(ada, chi);
  ok((await match(ada, teen)) === null, 'teen and adult never match');
  await clearQueue(ada, teen);
  await call(ada, 'POST', '/queue', { broaden: true });
  ok((await call(teen, 'POST', '/queue', { broaden: true })).body.conversationId === null, 'broadening does not cross age groups');
  await clearQueue(ada, teen);
  await call(bola, 'POST', '/queue', { broaden: true });
  ok((await call(chi, 'POST', '/queue', {})).body.conversationId === null, 'one broadened person is not enough');
  ok((await call(chi, 'POST', '/queue', { broaden: true })).body.conversationId, 'both broadened: matched across purpose and language');
  await clearQueue(bola, chi);
  const cid = (await match(ada, dayo))!;
  ok(cid, 'same purpose and language match');
  await clearQueue(ada, dayo);
  ok((await match(ada, dayo)) === null, 'no duplicate chat with an open conversation');
  await clearQueue(ada, dayo);

  console.log('chat');
  const socket = io(API, { auth: { token: ada.token } });
  const emit = (event: string, data: unknown) => new Promise<any>((done) => socket.emit(event, data, done));
  await emit('join-conversation', cid);
  const first = await emit('send-message', { conversationId: cid, text: 'hello', clientIdempotencyKey: 'k1' });
  const again = await emit('send-message', { conversationId: cid, text: 'hello', clientIdempotencyKey: 'k1' });
  ok(first.ok && first.id === again.id, 'a retried send is stored once');
  ok((await call(bola, 'GET', `/conversations/${cid}/messages`)).status === 404, 'outsiders cannot read the chat');
  const ttl = await db.query(`SELECT round(extract(epoch FROM expires_at - created_at) / 3600) AS h FROM messages WHERE id = $1`, [first.id]);
  ok(Number(ttl.rows[0].h) === 24, 'messages expire after 24 hours');

  console.log('calls');
  if (process.env.LIVEKIT) {
    ok((await call(ada, 'POST', `/conversations/${cid}/call-token`)).status === 409, 'no room pass before acceptance');
    const inv = await call(ada, 'POST', `/conversations/${cid}/call`);
    ok(inv.body.call.status === 'ringing', 'invite rings');
    ok((await call(dayo, 'GET', '/calls/incoming')).body.call.id === inv.body.call.id, 'the other person sees it');
    ok((await call(ada, 'POST', `/calls/${inv.body.call.id}/accept`)).status === 403, 'the caller cannot accept their own invite');
    await call(dayo, 'POST', `/calls/${inv.body.call.id}/decline`);
    ok((await call(ada, 'POST', `/conversations/${cid}/call`)).status === 429, 'cooldown after a decline');
    const back = (await call(dayo, 'POST', `/conversations/${cid}/call`)).body.call;
    await call(ada, 'POST', `/calls/${back.id}/accept`);
    ok((await call(ada, 'POST', `/conversations/${cid}/call-token`)).body.token, 'accepted call gives a room pass');
    await call(ada, 'POST', `/calls/${back.id}/end`);
    ok((await call(ada, 'POST', `/conversations/${cid}/call-token`)).status === 409, 'no pass after the call ends');
  }

  console.log('end and reconnect');
  await call(ada, 'POST', `/conversations/${cid}/end`);
  ok((await emit('send-message', { conversationId: cid, text: 'x' })).ok === false, 'no messages after end');
  ok((await call(ada, 'POST', `/conversations/${cid}/reconnect`)).body.connected === false, 'one request does not reconnect');
  const theirs = (await call(dayo, 'GET', `/conversations/${cid}/messages`)).body;
  ok(theirs.ended && !theirs.reconnectRequested && !theirs.connected, 'the other person is not told about it');
  ok((await call(dayo, 'POST', `/conversations/${cid}/reconnect`)).body.connected === true, 'both agree: reconnected');

  console.log('stories');
  ok((await call(ada, 'POST', '/stories', { type: 'text', content: 'hi from ada' })).status === 200, 'text story posts');
  ok((await call(ada, 'POST', '/stories', { type: 'voice', mime: 'audio/webm', durationSeconds: 61, audio: 'AAAA' })).status === 400, 'over 60 seconds refused');
  ok((await call(ada, 'POST', '/stories', { type: 'image', content: 'x' })).status === 400, 'images refused');
  await call(ada, 'POST', '/stories', { type: 'voice', mime: 'audio/webm', durationSeconds: 3, audio: Buffer.from('abc').toString('base64') });
  const seen = (await call(dayo, 'GET', '/stories')).body.stories;
  ok(seen.length === 2, 'a connection sees them');
  ok((await call(bola, 'GET', '/stories')).body.stories.length === 0, 'a stranger does not');
  const voice = seen.find((s: any) => s.type === 'voice');
  ok((await call(dayo, 'GET', `/stories/${voice.id}/audio`)).body.audio, 'voice story audio is served');
  ok((await call(bola, 'GET', `/stories/${voice.id}/audio`)).status === 404, 'but not to a stranger');
  ok((await call(teen, 'GET', '/stories')).status === 403 && (await call(teen, 'POST', '/stories', { type: 'text', content: 'x' })).status === 403, 'stories are off for teens');

  console.log('teen journey');
  const teenChat = (await match(teen, teen2))!;
  ok(teenChat, 'teens match teens');
  ok((await call(teen, 'POST', `/conversations/${teenChat}/call`)).status === 403, 'voice calls are off for teens');

  console.log('groups');
  const g = (await call(ada, 'POST', '/groups', { name: 'Lounge', privacy: 'private' })).body.id;
  ok(g, 'create group');
  ok((await call(ada, 'POST', `/groups/${g}/members`, { userId: bola.id })).status === 403, 'cannot add a stranger');
  ok((await call(ada, 'POST', `/groups/${g}/members`, { userId: dayo.id })).status === 200, 'add a connection');
  ok((await call(dayo, 'PATCH', `/groups/${g}`, { name: 'Mine' })).status === 403, 'members cannot rename');
  await call(ada, 'PATCH', `/groups/${g}/members/${dayo.id}`, { role: 'admin' });
  ok((await call(dayo, 'PATCH', `/groups/${g}`, { privacy: 'public', name: 'Night Lounge' })).status === 200, 'new admin changes privacy and name');
  ok((await call(teen, 'POST', '/groups/join', { groupId: g })).status === 404, 'teens cannot join an adult group');
  await call(ada, 'POST', `/groups/${g}/messages`, { kind: 'poll', text: 'Jollof?', options: ['Naija', 'Ghana'] });
  let t = (await call(dayo, 'GET', `/groups/${g}`)).body;
  const poll = t.messages[0];
  await call(dayo, 'POST', `/groups/${g}/messages/${poll.id}/vote`, { choice: 0 });
  await call(dayo, 'POST', `/groups/${g}/messages/${poll.id}/vote`, { choice: 1 });
  t = (await call(dayo, 'GET', `/groups/${g}`)).body;
  ok(t.messages[0].votes['1'] === 1 && !t.messages[0].votes['0'] && t.messages[0].myVote === 1, 'one changeable vote each');
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64');
  const img = await call(ada, 'POST', `/groups/${g}/messages`, { kind: 'image', mime: 'image/jpeg', image: jpeg });
  ok(img.status === (process.env.GROUP_IMAGES_ENABLED === 'true' ? 200 : 403), 'image sharing follows the release switch');
  await call(ada, 'DELETE', `/groups/${g}/members/${dayo.id}`);
  ok((await call(dayo, 'GET', `/groups/${g}`)).status === 404, 'removed member loses access');

  console.log('settings');
  ok((await call(bola, 'PATCH', '/me', { email: `new-${run}@example.com` })).status === 403, 'email change needs the password');
  ok((await call(bola, 'PATCH', '/me', { email: `new-${run}@example.com`, currentPassword: 'Password123' })).status === 200, 'email changes');
  ok((await call(bola, 'PATCH', '/me', { displayName: `Kite ${run}`, notifications: false, messageTtlHours: 1, allowCalls: false })).status === 200, 'name and preferences change');
  const me = (await call(bola, 'GET', '/me')).body.user;
  ok(me.displayName === `Kite ${run}` && me.messageTtlHours === 1 && !me.notifications, 'changes are saved');
  ok((await call(bola, 'PATCH', '/me', { isVerified: true })).status === 400, 'cannot self-verify');
  ok((await call(bola, 'GET', '/account/export')).body.data.profile.email === `new-${run}@example.com`, 'data export');

  console.log('report, block, moderation, deletion');
  ok((await call(dayo, 'POST', `/conversations/${cid}/report`, { category: 'harassment', messageId: first.id })).status === 200, 'report a message');
  await call(dayo, 'POST', `/conversations/${cid}/block`);
  ok(!(await call(dayo, 'GET', '/conversations')).body.conversations.some((c: any) => c.id === cid), 'blocked chat is hidden');
  ok((await call(ada, 'POST', `/conversations/${cid}/reconnect`)).status === 403, 'blocked person cannot reconnect');
  ok((await match(ada, dayo)) === null, 'blocked pair never matches');
  await clearQueue(ada, dayo);
  ok((await call(bola, 'GET', '/moderation')).status === 403, 'only moderators see the queue');
  const held = await call(ada, 'POST', '/account/delete', { password: 'Password123' });
  ok(held.body.status === 'held', 'deletion is held while a report is open');
  if (process.env.MODERATOR_TOKEN_EMAIL) {
    const login = await call(null, 'POST', '/auth/login', { email: process.env.MODERATOR_TOKEN_EMAIL, password: 'Password123' });
    const mod = { token: login.body.token } as User;
    const q = (await call(mod, 'GET', '/moderation')).body;
    const mine = q.reports.find((r: any) => r.reportedName === `Owl ${run}`);
    ok(mine && mine.evidence === 'hello' && mine.severity === 'medium', 'case shows severity and only the reported message');
    await call(mod, 'POST', `/moderation/reports/${mine.id}`, { action: 'suspend', note: 'test' });
    ok((await call(ada, 'POST', '/queue', {})).status === 403, 'suspended account cannot match');
    ok((await call(mod, 'GET', '/moderation')).body.audit[0].action === 'suspend', 'action is in the audit log');
  }
  ok((await call(chi, 'POST', '/account/delete', { password: 'Password123' })).body.status === 'deleted', 'account deletes');
  ok((await call(chi, 'GET', '/me')).status === 401, 'its token stops working');

  socket.disconnect();
  await db.end();
  console.log(`\n${passed} checks passed`);
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
