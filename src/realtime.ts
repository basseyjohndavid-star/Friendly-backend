import type { Server } from 'socket.io';

let io: Server | null = null;
export const setRealtime = (server: Server) => {
  io = server;
};
export const emit = (room: string, event: string, payload: object = {}) => {
  io?.to(room).emit(event, payload);
};
