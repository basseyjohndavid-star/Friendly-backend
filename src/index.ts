import 'dotenv/config';
import { Server } from 'socket.io';

import { pool } from './db';
import { runMigrations } from './db/migrate';
import { attachChatIO } from './services/chat';
import { purgeExpired } from './routes';
import { buildServer } from './server';

async function main() {
  if (!process.env.DATABASE_URL) {
    throw new Error('DATABASE_URL is required');
  }
  if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 16) {
    throw new Error('JWT_SECRET must be set to a value of at least 16 characters');
  }

  await runMigrations();

  const fastify = buildServer();
  const port = Number(process.env.PORT ?? 3000);

  await fastify.listen({ port, host: '0.0.0.0' });

  const origins = (process.env.CORS_ORIGIN ?? '*')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);

  const io = new Server(fastify.server, {
    cors: { origin: origins.includes('*') ? true : origins },
  });

  attachChatIO(io);

  const purge = () => purgeExpired((sql) => pool.query(sql)).catch((error) => fastify.log.error(error));
  void purge();
  setInterval(purge, 10 * 60 * 1000).unref();

  fastify.log.info(`Freendly backend listening on port ${port}`);

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    fastify.log.info('Shutting down Freendly backend...');
    io.close();
    await fastify.close();
    await pool.end();
    process.exit(0);
  };

  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
