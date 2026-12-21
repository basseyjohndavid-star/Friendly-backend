# Freendly Backend

Prototype backend for the Freendly anonymous conversation platform.

## Tech Stack

- Node.js + TypeScript + Fastify
- PostgreSQL + Drizzle ORM
- Redis
- Socket.IO
- LiveKit (for optional voice calls)

## Getting Started

```bash
npm install
cp .env.example .env   # update values
npm run db:push        # create tables
npm run dev            # start the server
```

## Environment Variables

See `.env.example` for the required environment variables.
