import 'dotenv/config';
import { Server } from 'socket.io';
import { buildServer } from './server';
import { attachChatIO } from './services/chat';

async function main() {
  const fastify = buildServer();

  await fastify.listen({ port: Number(process.env.PORT ?? 3000), host: '0.0.0.0' });

  const io = new Server(fastify.server, {
    cors: { origin: process.env.CORS_ORIGIN?.split(',') ?? '*' },
  });

  attachChatIO(io);

  fastify.log.info('Freendly backend listening');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
