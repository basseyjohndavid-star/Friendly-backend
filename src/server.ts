import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import cors from '@fastify/cors';

import { db, pool } from './db';
import { messages } from './db/schema';
import { HttpError } from './errors';
import { loginUser, registerUser } from './services/auth';
import { firstZodError, loginSchema, registerSchema } from './validation';
import { createStory, getUserStories } from './services/stories';
import { getOrCreateConversation, reportMessage } from './services/conversations';
import { getPresignedUrl } from './services/avatar';
import { createCallToken } from './services/call';
import { findMatch, leaveQueue } from './services/match';
import { getOtherName, getProfile, listConversations, listMessages } from './services/history';
import { isUuid, requireMember, requireSameAgeGroup, requireUser } from './guard';
import { eq } from 'drizzle-orm';

function parseOrigins(): string[] {
  return (process.env.CORS_ORIGIN ?? '*')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
}

function sendError(request: FastifyRequest, reply: FastifyReply, error: unknown, fallback: string) {
  if (error instanceof HttpError) {
    return reply.code(error.statusCode).send({ success: false, error: error.message });
  }
  request.log.error(error);
  return reply.code(500).send({ success: false, error: fallback });
}

export function buildServer(): FastifyInstance {
  const fastify = Fastify({ logger: true });
  const allowedOrigins = parseOrigins();

  fastify.register(cors, {
    origin: (origin, callback) => {
      if (!origin || allowedOrigins.includes('*') || allowedOrigins.includes(origin)) {
        callback(null, true);
        return;
      }
      callback(null, false);
    },
    methods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
  });

  fastify.get('/', async () => ({
    name: 'Freendly API',
    status: 'ok',
    health: '/health',
  }));

  fastify.get('/health', async (_request, reply) => {
    try {
      await pool.query('select 1');
      return { status: 'ok', service: 'freendly-backend' };
    } catch (error) {
      fastify.log.error(error);
      return reply.code(503).send({ status: 'error', service: 'freendly-backend' });
    }
  });

  fastify.post('/auth/register', async (request, reply) => {
    const parsed = registerSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        success: false,
        error: firstZodError(parsed.error, 'Invalid registration details'),
      });
    }

    try {
      const result = await registerUser(parsed.data);
      return reply.code(201).send({ success: true, user: result.user, token: result.token });
    } catch (error) {
      return sendError(request, reply, error, 'Registration failed');
    }
  });

  fastify.post('/auth/login', async (request, reply) => {
    const parsed = loginSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        success: false,
        error: firstZodError(parsed.error, 'Invalid login details'),
      });
    }

    try {
      const result = await loginUser(parsed.data);
      return reply.code(200).send({ success: true, user: result.user, token: result.token });
    } catch (error) {
      return sendError(request, reply, error, 'Login failed');
    }
  });

  // Everything below needs a login token. The caller's id always comes from the token.
  const guarded = (handler: (userId: string, request: FastifyRequest) => Promise<object>) =>
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        return await handler(requireUser(request.headers.authorization), request);
      } catch (error) {
        return sendError(request, reply, error, 'Request failed');
      }
    };
  const body = (request: FastifyRequest) => (request.body ?? {}) as Record<string, string | undefined>;

  fastify.post('/stories', guarded(async (userId, request) => {
    const { type, content } = body(request);
    if ((type !== 'text' && type !== 'voice') || !content) {
      throw new HttpError(400, 'type and content required');
    }
    return { success: true, story: await createStory(userId, type, content) };
  }));

  fastify.get('/stories', guarded(async (userId, request) => {
    const owner = (request.query as { userId?: string }).userId ?? userId;
    if (!isUuid(owner)) throw new HttpError(400, 'Invalid userId');
    return { success: true, stories: await getUserStories(owner) };
  }));

  fastify.post('/conversations', guarded(async (userId, request) => {
    const { userBId } = body(request);
    if (!isUuid(userBId) || userBId === userId) throw new HttpError(400, 'userBId required');
    await requireSameAgeGroup(userId, userBId);
    return { success: true, conversation: await getOrCreateConversation(userId, userBId) };
  }));

  fastify.get('/me', guarded(async (userId) => {
    const user = await getProfile(userId);
    if (!user) throw new HttpError(401, 'Please log in');
    return { success: true, user };
  }));

  fastify.get('/conversations', guarded(async (userId) => ({
    success: true,
    conversations: await listConversations(userId),
  })));

  fastify.get('/conversations/:id/messages', guarded(async (userId, request) => {
    const { id } = request.params as { id: string };
    const conversation = await requireMember(id, userId);
    return {
      success: true,
      name: await getOtherName(id, userId),
      ended: Boolean(conversation.endedAt),
      messages: await listMessages(id),
    };
  }));

  // Matchmaking: POST joins or checks the queue, DELETE leaves it.
  fastify.post('/queue', guarded(async (userId) => ({ success: true, ...(await findMatch(userId)) })));
  fastify.delete('/queue', guarded(async (userId) => {
    await leaveQueue(userId);
    return { success: true };
  }));

  fastify.post('/conversations/:id/call-token', guarded(async (userId, request) => {
    const { id } = request.params as { id: string };
    const conversation = await requireMember(id, userId);
    if (conversation.endedAt) throw new HttpError(410, 'This conversation has ended');
    await requireSameAgeGroup(conversation.userAId, conversation.userBId);
    return { success: true, ...(await createCallToken(conversation.id, userId)) };
  }));

  // Message sending route (adds expiresAt = now + 24h)
  fastify.post('/messages', guarded(async (userId, request) => {
    const { conversationId, text } = body(request);
    if (!conversationId || !text) throw new HttpError(400, 'conversationId and text are required');
    await requireMember(conversationId, userId);
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000); // 24 hours
    const [newMessage] = await db
      .insert(messages)
      .values({ conversationId, senderId: userId, text, expiresAt })
      .returning();
    return { success: true, message: newMessage };
  }));

  fastify.post('/messages/:id/report', guarded(async (userId, request) => {
    const { id } = request.params as { id: string };
    const { reason } = body(request);
    if (!reason) throw new HttpError(400, 'reason required');
    const [message] = isUuid(id)
      ? await db.select().from(messages).where(eq(messages.id, id)).limit(1)
      : [];
    if (!message) throw new HttpError(404, 'Message not found');
    await requireMember(message.conversationId, userId);
    await reportMessage(id, userId, reason);
    return { success: true };
  }));

  fastify.post('/avatar/presign', guarded(async (userId) => ({
    success: true,
    ...(await getPresignedUrl(userId)),
  })));

  return fastify;
}
