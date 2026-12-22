import Fastify from 'fastify';
import { registerUser } from './services/auth';

export function buildServer() {
  const fastify = Fastify({ logger: true });

  fastify.get('/health', async () => ({ status: 'ok' }));

  // ---- Auth routes ----
  fastify.post('/auth/register', async (request, reply) => {
    try {
      const { displayName, email, password, dateOfBirth } = request.body as RegisterPayload;
      const user = await registerUser({ displayName, email, password, dateOfBirth });
      return {
        success: true,
        user: {
          id: user.id,
          displayName: user.displayName,
          email: user.email,
        },
      };
    } catch (err: any) {
      if (err?.status) {
        return reply.code(err.status).send({ success: false, error: err.message });
      }
      fastify.log.error(err);
      return reply.code(500).send({ success: false, error: 'Internal server error' });
    }
  });

  return fastify;
}
