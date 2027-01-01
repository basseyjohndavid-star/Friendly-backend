import { Server, Socket } from 'socket.io';

import { pool } from '../db';
import { loadUser, requireMember, verifyToken } from '../guard';
import { setRealtime } from '../realtime';
import { sendMessage } from './conversations';

export function attachChatIO(io: Server) {
  setRealtime(io);
  io.use((socket, next) => {
    try {
      socket.data.userId = verifyToken(socket.handshake.auth?.token);
      next();
    } catch (error) {
      next(error as Error);
    }
  });

  io.on('connection', (socket: Socket) => {
    socket.join(`user:${socket.data.userId}`);

    const join = (event: string, allowed: (id: string) => Promise<string>) =>
      socket.on(event, async (id: string, ack?: (res: unknown) => void) => {
        try {
          await socket.join(await allowed(id));
          ack?.({ ok: true });
        } catch {
          ack?.({ ok: false });
        }
      });

    join('join-conversation', async (id) => `room:${(await requireMember(id, socket.data.userId)).id}`);
    join('join-group', async (id) => {
      const { rowCount } = await pool.query('SELECT 1 FROM group_members WHERE group_id = $1 AND user_id = $2', [
        id,
        socket.data.userId,
      ]);
      if (!rowCount) throw new Error('not a member');
      return `group:${id}`;
    });

    socket.on(
      'send-message',
      async (payload: { conversationId?: string; text?: string; clientIdempotencyKey?: string }, ack?: (res: unknown) => void) => {
        try {
          const me = await loadUser(socket.data.userId);
          const id = await sendMessage(me, payload?.conversationId, payload?.text, payload?.clientIdempotencyKey);
          ack?.({ ok: true, id });
        } catch (error) {
          ack?.({ ok: false, error: (error as Error).message });
        }
      },
    );
  });
}
