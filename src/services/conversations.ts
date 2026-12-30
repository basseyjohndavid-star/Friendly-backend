import { db } from '../db';
import { conversations, messages, reports, users } from '../db/schema';
import { and, asc, eq, gt, lt, or } from 'drizzle-orm';
import { HttpError } from '../errors';
import { isUuid, requireMember, requireSameAgeGroup } from '../guard';

export interface ConversationOutput {
  id: string;
  userAId: string;
  userBId: string;
  createdAt: Date;
  endedAt: Date | null;
}

/** Get or create a conversation between two users. Returns conversation id. */
export async function getOrCreateConversation(userAId: string, userBId: string): Promise<ConversationOutput> {
  // Ensure a deterministic order to avoid duplicate conversations
  const a = userAId < userBId ? userAId : userBId;
  const b = userAId < userBId ? userBId : userAId;

  // Try to find an existing conversation where the pair matches either order
  const existing = await db
    .select()
    .from(conversations)
    .where(
      or(
        and(eq(conversations.userAId, a), eq(conversations.userBId, b)),
        and(eq(conversations.userAId, b), eq(conversations.userBId, a))
      )
    )
    .limit(1);

  if (existing.length > 0) {
    return existing[0] as ConversationOutput;
  }

  // Create a new conversation
  const [newConv] = await db
    .insert(conversations)
    .values({ userAId: a, userBId: b, createdAt: new Date() })
    .returning();

  return newConv as ConversationOutput;
}

const MAX_MESSAGE_LENGTH = 1000;
const MAX_REASON_LENGTH = 500;

/** Save a message. Both the HTTP route and the socket go through here. */
export async function sendMessage(conversationId: unknown, userId: string, text: unknown, clientKey?: string) {
  const clean = typeof text === 'string' ? text.trim() : '';
  if (!clean) throw new HttpError(400, 'Write a message first');
  if (clean.length > MAX_MESSAGE_LENGTH) throw new HttpError(400, `Messages can be up to ${MAX_MESSAGE_LENGTH} characters`);
  const conversation = await requireMember(conversationId, userId);
  if (conversation.endedAt) throw new HttpError(410, 'This conversation has ended');
  await requireSameAgeGroup(conversation.userAId, conversation.userBId);
  const [message] = await db
    .insert(messages)
    .values({
      conversationId: conversation.id,
      senderId: userId,
      text: clean,
      clientIdempotencyKey: clientKey,
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
    })
    .returning();
  return message;
}

/** What the chat screen shows. The other person is only ever their chosen name. */
export async function getChat(conversationId: unknown, userId: string) {
  const conversation = await requireMember(conversationId, userId);
  const partnerId = conversation.userAId === userId ? conversation.userBId : conversation.userAId;
  const [partner] = await db
    .select({ displayName: users.displayName, ageGroup: users.ageGroup })
    .from(users)
    .where(eq(users.id, partnerId))
    .limit(1);
  const rows = await db
    .select()
    .from(messages)
    .where(and(eq(messages.conversationId, conversation.id), gt(messages.expiresAt, new Date())))
    .orderBy(asc(messages.createdAt));
  return {
    partnerName: partner?.displayName ?? 'Someone',
    ended: Boolean(conversation.endedAt),
    canCall: partner?.ageGroup === '18+',
    messages: rows.map((m) => ({ id: m.id, text: m.text, mine: m.senderId === userId, createdAt: m.createdAt })),
  };
}

export async function endConversation(conversationId: unknown, userId: string): Promise<void> {
  const conversation = await requireMember(conversationId, userId);
  if (conversation.endedAt) return;
  await db.update(conversations).set({ endedAt: new Date() }).where(eq(conversations.id, conversation.id));
}

/** Keep a copy of the reported message for moderators. Reporting twice is a no-op. */
export async function reportMessage(messageId: string, reporterId: string, reason: unknown): Promise<void> {
  const clean = typeof reason === 'string' ? reason.trim().slice(0, MAX_REASON_LENGTH) : '';
  if (!clean) throw new HttpError(400, 'reason required');
  const [message] = isUuid(messageId)
    ? await db.select().from(messages).where(eq(messages.id, messageId)).limit(1)
    : [];
  if (!message) throw new HttpError(404, 'Message not found');
  await requireMember(message.conversationId, reporterId);
  if (message.senderId === reporterId) throw new HttpError(400, 'You cannot report your own message');
  await db
    .insert(reports)
    .values({
      reporterId,
      reportedUserId: message.senderId,
      conversationId: message.conversationId,
      messageId: message.id,
      messageText: message.text,
      reason: clean,
    })
    .onConflictDoNothing();
}

export async function deleteExpiredMessages(): Promise<void> {
  await db.delete(messages).where(lt(messages.expiresAt, new Date()));
}
