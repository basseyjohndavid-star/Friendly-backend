import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import cors from '@fastify/cors';

import { pool } from './db';
import { HttpError } from './errors';
import { loginUser, registerUser } from './services/auth';
import { firstZodError, loginSchema, registerSchema } from './validation';
import { createStory, deleteStory, getStory, listStories, reportStory } from './services/stories';
import { endConversation, getChat, getOrCreateConversation, reportMessage, sendMessage } from './services/conversations';
import { getPresignedUrl } from './services/avatar';
import { createCallToken } from './services/call';
import { findMatch, leaveQueue } from './services/match';
import { isUuid, requireAdult, requireMember, requireSameAgeGroup, requireUser } from './guard';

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
    return { success: true, story: await createStory(userId, type, content) };
  }));

  fastify.get('/stories', guarded(async (userId) => ({ success: true, stories: await listStories(userId) })));

  const storyId = (request: FastifyRequest) => (request.params as { id: string }).id;

  fastify.get('/stories/:id', guarded(async (userId, request) => ({
    success: true,
    story: await getStory(storyId(request), userId),
  })));

  fastify.delete('/stories/:id', guarded(async (userId, request) => {
    await deleteStory(storyId(request), userId);
    return { success: true };
  }));

  fastify.post('/stories/:id/report', guarded(async (userId, request) => {
    await reportStory(storyId(request), userId, body(request).reason);
    return { success: true };
  }));

  fastify.post('/conversations', guarded(async (userId, request) => {
    const { userBId } = body(request);
    if (!isUuid(userBId) || userBId === userId) throw new HttpError(400, 'userBId required');
    await requireSameAgeGroup(userId, userBId);
    return { success: true, conversation: await getOrCreateConversation(userId, userBId) };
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
    await requireAdult(userId);
    return { success: true, ...(await createCallToken(conversation.id, userId)) };
  }));

  fastify.get('/conversations/:id', guarded(async (userId, request) => {
    const { id } = request.params as { id: string };
    return { success: true, ...(await getChat(id, userId)) };
  }));

  fastify.post('/conversations/:id/end', guarded(async (userId, request) => {
    const { id } = request.params as { id: string };
    await endConversation(id, userId);
    return { success: true };
  }));

  // Message sending route (messages expire after 24 hours)
  fastify.post('/messages', guarded(async (userId, request) => {
    const { conversationId, text } = body(request);
    return { success: true, message: await sendMessage(conversationId, userId, text) };
  }));

  fastify.post('/messages/:id/report', guarded(async (userId, request) => {
    const { id } = request.params as { id: string };
    await reportMessage(id, userId, body(request).reason);
    return { success: true };
  }));

  fastify.post('/avatar/presign', guarded(async (userId) => ({
    success: true,
    ...(await getPresignedUrl(userId)),
  })));

  return fastify;
}
