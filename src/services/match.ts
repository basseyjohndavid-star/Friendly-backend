import { randomUUID } from 'crypto';
import { db } from '../db';
import { conversations } from '../db/schema';
import { dequeueUser, enqueueUser, tryMatch } from './queue';

export async function userJoinQueue(
  userId: string,
  purpose?: string,
  interests?: string[]
): Promise<{ conversationId: string | null; partner: string | null }> {
  const added = await enqueueUser(userId, purpose as any, interests as any);
  if (!added) return { conversationId: null, partner: null };

  const pair = await tryMatch();
  if (!pair) return { conversationId: null, partner: null };

  const conversationId = randomUUID();
  await db.insert(conversations).values({
    id: conversationId,
    userAId: pair.userA,
    userBId: pair.userB,
  });

  await dequeueUser(pair.userA);
  await dequeueUser(pair.userB);

  return { conversationId, partner: pair.userB };
}
