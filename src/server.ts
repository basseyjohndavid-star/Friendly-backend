import Fastify from 'fastify';

export function buildServer() {
  const fastify = Fastify({ logger: true });

  fastify.get('/health', async () => ({ status: 'ok' }));

  return fastify;
}
