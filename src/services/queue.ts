import Redis from 'ioredis';
import { ConversationPurpose, InterestTag } from '../types';

const redis = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379');

export async function enqueueUser(
  userId: string,
  purpose?: ConversationPurpose,
  interests?: InterestTag[]
): Promise<boolean> {
  const key = `freendly:queue:${userId}`;
  const payload = JSON.stringify({ purpose, interests });
  const result = await redis.set(key, payload, 'EX', 7 * 24 * 60 * 60, 'NX');
  if (result !== 'OK') return false;
  await redis.sadd('freendly:queue:random', userId);
  return true;
}

export async function dequeueUser(userId: string): Promise<void> {
  await redis.del(`freendly:queue:${userId}`);
  await redis.srem('freendly:queue:random', userId);
}

export async function tryMatch(): Promise<{ userA: string; userB: string } | null> {
  const members = await redis.spop('freendly:queue:random', 2);
  if (members.length === 2) {
    return { userA: members[0], userB: members[1] };
  }
  if (members.length === 1) {
    await redis.sadd('freendly:queue:random', members[0]);
  }
  return null;
}
