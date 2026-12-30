import { Server, Socket } from 'socket.io';
import { requireMember, verifyToken } from '../guard';
import { sendMessage } from './conversations';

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

    socket.on('join-conversation', async (conversationId: string) => {
      try {
        await requireMember(conversationId, socket.data.userId);
        socket.join(`room:${conversationId}`);
      } catch (error) {
        console.error('join-conversation refused:', (error as Error).message);
      }
    });

    socket.on(
      'send-message',
      async (payload: { conversationId: string; text: string; clientIdempotencyKey?: string }, ack?: (res: unknown) => void) => {
        try {
          const { conversationId, text, clientIdempotencyKey } = payload;
          const msg = await sendMessage(conversationId, socket.data.userId, text, clientIdempotencyKey);

          io.to(`room:${conversationId}`).emit('receive-message', {
            id: msg.id,
            sender: socket.data.userId,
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
