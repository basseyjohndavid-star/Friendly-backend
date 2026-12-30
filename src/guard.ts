import { eq } from 'drizzle-orm';
import * as jwt from 'jsonwebtoken';
import { z } from 'zod';

import { db } from './db';
import { conversations, users } from './db/schema';
import { HttpError } from './errors';

/** Returns the user id from a login token, or throws 401. */
export function verifyToken(token: unknown): string {
  try {
    const payload = jwt.verify(String(token), process.env.JWT_SECRET as string, { algorithms: ['HS256'] });
    if (typeof payload !== 'string' && payload.sub) return payload.sub;
  } catch {
    // fall through
  }
  throw new HttpError(401, 'Please log in');
}

export function requireUser(authorization: string | undefined): string {
  return verifyToken(authorization?.replace(/^Bearer /, ''));
}

export function isUuid(value: unknown): value is string {
  return z.string().uuid().safeParse(value).success;
}

/** The conversation, only if this user is one of its two members. */
export async function requireMember(conversationId: unknown, userId: string) {
  const [conversation] = isUuid(conversationId)
    ? await db.select().from(conversations).where(eq(conversations.id, conversationId)).limit(1)
    : [];
  if (!conversation || (conversation.userAId !== userId && conversation.userBId !== userId)) {
    throw new HttpError(404, 'Conversation not found');
  }
  return conversation;
}

/** Teenagers (13-17) and adults must never be put in a conversation or call together. */
export async function requireSameAgeGroup(userAId: string, userBId: string): Promise<void> {
  const groups = await Promise.all(
    [userAId, userBId].map(async (id) => {
      const [row] = await db.select({ ageGroup: users.ageGroup }).from(users).where(eq(users.id, id)).limit(1);
      return row?.ageGroup;
    })
  );
  if (!groups[0] || groups[0] !== groups[1]) {
    throw new HttpError(403, 'You cannot talk with this user');
  }
}

/** Voice calls and stories stay off for 13-17 until they are formally approved. */
export async function requireAdult(userId: string): Promise<void> {
  const [row] = await db.select({ ageGroup: users.ageGroup }).from(users).where(eq(users.id, userId)).limit(1);
  if (row?.ageGroup !== '18+') throw new HttpError(403, 'This is not available on your account yet');
}
