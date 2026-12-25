import { db } from '../db';
import { stories, users } from '../db/schema';
import { HttpError } from '../errors';
import { eq } from 'drizzle-orm';

export interface StoryOutput {
  id: string;
  userId: string;
  type: 'text' | 'voice';
  content: string; // URI for voice, text string for text
  createdAt: Date;
  expiresAt: Date;
}

export async function createStory(
  userId: string,
  type: 'text' | 'voice',
  content: string
): Promise<StoryOutput> {
  const [row] = await db
    .insert(stories)
    .values({
      userId,
      type,
      content,
      createdAt: new Date(),
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000), // 24h
    })
    .returning();

  if (!row) throw new HttpError(500, 'Failed to create story');
  return row as StoryOutput;
}

export async function getUserStories(userId: string): Promise<StoryOutput[]> {
  const rows = await db
    .select()
    .from(stories)
    .where(eq(stories.userId, userId))
    .orderBy(stories.createdAt);

  return rows as StoryOutput[];
}

export async function deleteStory(storyId: string, userId: string): Promise<void> {
  const [row] = await db
    .delete(stories)
    .where(
      eq(stories.id, storyId),
      eq(stories.userId, userId)
    )
    .returning();

  if (!row) throw new HttpError(404, 'Story not found or not yours');
}
