import type { FastifyInstance, FastifyReply, FastifyRequest, HTTPMethods } from 'fastify';

import { HttpError } from './errors';
import { loadUser, type Me, verifyToken } from './guard';
import * as account from './services/account';
import * as calls from './services/calls';
import * as chats from './services/conversations';
import * as groups from './services/groups';
import { findMatch, leaveQueue } from './services/match';
import * as moderation from './services/moderation';
import * as stories from './services/stories';

type Input = { me: Me; params: Record<string, string>; body: Record<string, unknown> };
type Handler = (input: Input) => Promise<object | void | null>;

export function sendError(request: FastifyRequest, reply: FastifyReply, error: unknown, fallback: string) {
  if (error instanceof HttpError) {
    return reply.code(error.statusCode).send({ success: false, error: error.message });
  }
  request.log.error(error);
  return reply.code(500).send({ success: false, error: fallback });
}

/** Every route here needs a login token. The caller's id always comes from the token. */
export function registerRoutes(fastify: FastifyInstance) {
  const route = (method: HTTPMethods, url: string, handler: Handler, bodyLimit?: number) =>
    fastify.route({
      method,
      url,
      bodyLimit,
      handler: async (request, reply) => {
        try {
          const me = await loadUser(verifyToken(request.headers.authorization?.replace(/^Bearer /, '')));
          const result = await handler({
            me,
            params: request.params as Record<string, string>,
            body: (request.body ?? {}) as Record<string, unknown>,
          });
          return { success: true, ...(result ?? {}) };
        } catch (error) {
          return sendError(request, reply, error, 'Request failed');
        }
      },
    });

  // Account, identity, verification, preferences
  route('GET', '/me', async ({ me }) => ({ user: await account.getProfile(me) }));
  route('PATCH', '/me', async ({ me, body }) => account.updateSettings(me, body));
  route('POST', '/username/check', async ({ me, body }) => ({
    problem: await account.usernameProblem(String(body.username ?? ''), me.id),
  }));
  route('POST', '/username', async ({ me, body }) => account.setUsername(me, String(body.username ?? '')));
  route('POST', '/verification/start', async ({ me, body }) => account.startVerification(me, body.consent));
  route('GET', '/account/export', async ({ me }) => ({ data: await account.exportData(me) }));
  route('POST', '/account/correction', async ({ me, body }) => account.correctionRequest(me, body.detail));
  route('POST', '/account/delete', async ({ me, body }) => account.deleteAccount(me, body.password));

  fastify.post('/verification/callback', async (request, reply) => {
    try {
      await account.verificationCallback((request.body ?? {}) as { ref?: string }, request.headers['x-signature']);
      return { success: true };
    } catch (error) {
      return sendError(request, reply, error, 'Request failed');
    }
  });

  // Matching
  route('POST', '/queue', async ({ me, body }) => findMatch(me, body.broaden === true));
  route('DELETE', '/queue', async ({ me }) => leaveQueue(me.id));

  // Conversations
  route('GET', '/conversations', async ({ me }) => ({ conversations: await chats.listConversations(me.id) }));
  route('GET', '/conversations/:id/messages', async ({ me, params }) => chats.getThread(params.id, me.id));
  route('POST', '/conversations/:id/end', async ({ me, params }) => chats.endConversation(me, params.id));
  route('POST', '/conversations/:id/reconnect', async ({ me, params }) => chats.requestReconnect(me, params.id));
  route('POST', '/conversations/:id/block', async ({ me, params }) => chats.blockInConversation(me, params.id));
  route('POST', '/conversations/:id/report', async ({ me, params, body }) => chats.reportConversation(me, params.id, body));

  // Calls
  route('GET', '/calls/incoming', async ({ me }) => ({ call: await calls.incomingCall(me) }));
  route('GET', '/conversations/:id/call', async ({ me, params }) => ({ call: await calls.currentCall(me, params.id) }));
  route('POST', '/conversations/:id/call', async ({ me, params }) => ({ call: await calls.invite(me, params.id) }));
  route('POST', '/calls/:id/:move', async ({ me, params }) => calls.answer(me, params.id, params.move));
  route('POST', '/conversations/:id/call-token', async ({ me, params }) => calls.callToken(me, params.id));

  // Groups
  route('GET', '/groups', async ({ me }) => groups.myGroups(me));
  route('POST', '/groups', async ({ me, body }) => groups.createGroup(me, body));
  route('POST', '/groups/join', async ({ me, body }) => groups.join(me, body));
  route('GET', '/groups/:id', async ({ me, params }) => groups.thread(me, params.id));
  route('PATCH', '/groups/:id', async ({ me, params, body }) => groups.updateGroup(me, params.id, body));
  route('POST', '/groups/:id/members', async ({ me, params, body }) => groups.addMember(me, params.id, body.userId));
  route('PATCH', '/groups/:id/members/:userId', async ({ me, params, body }) =>
    groups.setRole(me, params.id, params.userId, body.role));
  route('DELETE', '/groups/:id/members/:userId', async ({ me, params }) => groups.removeMember(me, params.id, params.userId));
  route('POST', '/groups/:id/messages', async ({ me, params, body }) => groups.post(me, params.id, body), 1_000_000);
  route('POST', '/groups/:id/messages/:messageId/vote', async ({ me, params, body }) =>
    groups.vote(me, params.id, params.messageId, body.choice));
  route('GET', '/groups/:id/messages/:messageId/image', async ({ me, params }) => groups.image(me, params.id, params.messageId));
  route('POST', '/groups/:id/messages/:messageId/report', async ({ me, params, body }) =>
    groups.reportMessage(me, params.id, params.messageId, body));
  route('POST', '/groups/:id/call-token', async ({ me, params }) => groups.callToken(me, params.id));

  // Stories (adults only, enforced in the service)
  route('GET', '/stories', async ({ me }) => ({ stories: await stories.listStories(me) }));
  route('POST', '/stories', async ({ me, body }) => stories.createStory(me, body), 2_000_000);
  route('GET', '/stories/:id/audio', async ({ me, params }) => stories.storyAudio(me, params.id));
  route('DELETE', '/stories/:id', async ({ me, params }) => stories.deleteStory(me, params.id));
  route('POST', '/stories/:id/report', async ({ me, params, body }) => stories.reportStory(me, params.id, body));

  // Moderation
  route('GET', '/moderation', async ({ me }) => moderation.queue(me));
  route('POST', '/moderation/reports/:id', async ({ me, params, body }) => moderation.act(me, params.id, body.action, body.note));
}

/** Expired content is hidden by every query; this removes it from the database too. */
export async function purgeExpired(query: (sql: string) => Promise<unknown>) {
  for (const table of ['messages', 'group_messages', 'stories']) {
    await query(`DELETE FROM ${table} WHERE expires_at < now()`);
  }
}
