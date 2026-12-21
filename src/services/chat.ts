import { Server, Socket } from 'socket.io';
import { randomUUID } from 'crypto';
import { db } from '../db';
import { messages } from '../db/schema';

export function attachChatIO(io: Server) {
  io.on('connection', (socket: Socket) => {
    console.log('user connected:', socket.id);

    socket.on('join-conversation', (conversationId: string) => {
      socket.join(`room:${conversationId}`);
    });

    socket.on(
      'send-message',
      async (payload: { conversationId: string; text: string; clientIdempotencyKey?: string }, ack?: (res: unknown) => void) => {
        try {
          const { conversationId, text, clientIdempotencyKey } = payload;
          const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
          const [msg] = await db
            .insert(messages)
            .values({
              id: randomUUID(),
              conversationId,
              senderId: socket.id,
              text,
              clientIdempotencyKey: clientIdempotencyKey ?? randomUUID(),
              expiresAt,
            })
            .returning();

          io.to(`room:${conversationId}`).emit('receive-message', {
            id: msg.id,
            sender: socket.id,
            text: msg.text,
            createdAt: msg.createdAt,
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
