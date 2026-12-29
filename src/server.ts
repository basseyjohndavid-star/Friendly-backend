import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import cors from '@fastify/cors';

import { pool } from './db';
import { HttpError } from './errors';
import { loginUser, registerUser } from './services/auth';
import { firstZodError, loginSchema, registerSchema } from './validation';
import { createStory, getUserStories } from './services/stories';
import { getOrCreateConversation, reportMessage } from './services/conversations';
import { handler as avatarHandler } from './services/avatar';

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
    methods: ['GET', 'POST', 'OPTIONS'],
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

  // NEW: Stories routes
  fastify.post('/stories', async (request, reply) => {
    const { userId, type, content } = request.body as {
      userId: string;
      type: 'text' | 'voice';
      content: string;
    };
    const story = await createStory(userId, type, content);
    return { success: true, story };
  });

  fastify.get('/stories', async (request, reply) => {
    const { userId } = request.query as { userId?: string };
    if (!userId) {
      return reply.code(400).send({ success: false, error: 'userId required' });
    }
    const storiesList = await getUserStories(userId);
    return { success: true, stories: storiesList };
  });

  // NEW: Conversation routes
  fastify.post('/conversations', async (request, reply) => {
    const { userAId, userBId } = request.body as { userAId: string; userBId: string };
    if (!userAId || !userBId) {
      return reply.code(400).send({ success: false, error: 'userAId and userBId required' });
    }
    const conversation = await getOrCreateConversation(userAId, userBId);
    return { success: true, conversation };
  });

  // Message sending route (adds expiresAt = now + 24h)
  fastify.post('/messages', async (request, reply) => {
    const { conversationId, senderId, text } = request.body as {
      conversationId: string;
      senderId: string;
      text: string;
    };
    if (!conversationId || !senderId || !text) {
      return reply.code(400).send({ success: false, error: 'conversationId, senderId, and text are required' });
    }
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000); // 24 hours
    const [newMessage] = await pool.query<
      { id: string; conversationId: string; senderId: string; text: string; createdAt: Date; expiresAt: Date }
    >(
      `INSERT INTO messages (conversationId, senderId, text, createdAt, expiresAt) VALUES ($1, $2, $3, NOW(), $4) RETURNING *`,
      [conversationId, senderId, text, expiresAt]
    );
    return { success: true, message: newMessage };
  });

  // Report a message
  fastify.post('/messages/:id/report', async (request, reply) => {
    const { id } = request.params as { id: string };
    const { reason } = request.body as { reason: string };
    if (!reason) {
      return reply.code(400).send({ success: false, error: 'reason required' });
    }
    await reportMessage(id, '<reporter>', reason); // reporterId could be extracted from JWT later
    return { success: true };
  });

  // NEW: Avatar upload presign URL route
  fastify.post('/avatar/presign', async (request, reply) => {
    const result = await avatarHandler(request, reply);
    if (result && result.success) {
      return reply.send(result);
    }
    // avatarHandler already sent an error response
    return;
  });

  return fastify;
}
