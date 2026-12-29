import { db } from '../db';
import { conversations, users } from '../db/schema';
import { eq, sql } from 'drizzle-orm';
import { HttpError } from '../errors';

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
      sql`((userAId = ${a} AND userBId = ${b}) OR (userAId = ${b} AND userBId = ${a}))`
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

/** Report a message (stub – can be expanded with a reports table later) */
export async function reportMessage(messageId: string, reporterId: string, reason: string): Promise<void> {
  // For now we just validate inputs; later a reports table can be created.
  // You could insert into a `reports` table here.
  if (!messageId || !reporterId || !reason) {
    throw new HttpError(400, 'Missing required fields');
  }
  // Placeholder: persisting the report is deferred to a future stage.
}
