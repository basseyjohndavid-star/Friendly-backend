import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import cors from '@fastify/cors';

import { pool } from './db';
import { HttpError } from './errors';
import { loginUser, registerUser } from './services/auth';
import { firstZodError, loginSchema, registerSchema } from './validation';
import { createStory, getUserStories } from './services/stories';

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

  return fastify;
}