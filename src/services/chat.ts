import { Server, Socket } from 'socket.io';
import { randomUUID } from 'crypto';
import { and, eq } from 'drizzle-orm';
import { db } from '../db';
import { messages } from '../db/schema';
import { requireMember, verifyToken } from '../guard';

export function attachChatIO(io: Server) {
  io.use((socket, next) => {
    try {
      socket.data.userId = verifyToken(socket.handshake.auth?.token);
      next();
    } catch (error) {
      next(error as Error);
    }
  });

  io.on('connection', (socket: Socket) => {
    console.log('user connected:', socket.id);

    socket.on('join-conversation', async (conversationId: string, ack?: (res: unknown) => void) => {
      try {
        await requireMember(conversationId, socket.data.userId);
        await socket.join(`room:${conversationId}`);
        ack?.({ ok: true });
      } catch (error) {
        ack?.({ ok: false });
        console.error('join-conversation refused:', (error as Error).message);
      }
    });

    socket.on(
      'send-message',
      async (payload: { conversationId: string; text: string; clientIdempotencyKey?: string }, ack?: (res: unknown) => void) => {
        try {
          const { conversationId, text, clientIdempotencyKey } = payload;
          const conversation = await requireMember(conversationId, socket.data.userId);
          if (conversation.endedAt) throw new Error('This conversation has ended');
          if (typeof text !== 'string' || !text.trim() || text.length > 2000) {
            throw new Error('Messages must be 1 to 2000 characters');
          }

          // A retry of a message that did arrive must not store it twice.
          if (clientIdempotencyKey) {
            const [existing] = await db
              .select({ id: messages.id })
              .from(messages)
              .where(
                and(
                  eq(messages.conversationId, conversationId),
                  eq(messages.senderId, socket.data.userId),
                  eq(messages.clientIdempotencyKey, clientIdempotencyKey),
                ),
              )
              .limit(1);
            if (existing) return ack?.({ ok: true, id: existing.id });
          }
          const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
          const [msg] = await db
            .insert(messages)
            .values({
              id: randomUUID(),
              conversationId,
              senderId: socket.data.userId,
              text,
              clientIdempotencyKey: clientIdempotencyKey ?? randomUUID(),
              expiresAt,
            })
            .returning();

          io.to(`room:${conversationId}`).emit('receive-message', {
            id: msg.id,
            sender: socket.data.userId,
            text: msg.text,
            createdAt: msg.createdAt,
            conversationId,
            clientKey: msg.clientIdempotencyKey,
          });

          ack?.({ ok: true, id: msg.id });
        } catch (err) {
          ack?.({ ok: false, error: (err as Error).message });
        }
      }
    );

    socket.on('disconnect', () => {
      console.log('user disconnected:', socket.id);
    });
  });
}
