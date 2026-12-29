import type { S3Client, PutObjectCommandInput } from '@aws-sdk/client-s3';
import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3';

// If you are using Supabase Storage, replace the implementation below with
// the Supabase storage signed URL helper.
// This stub returns a placeholder URL; replace with real implementation.

const s3 = new S3Client({ region: process.env.AWS_REGION ?? 'us-east-1' });

export interface PresignedUrlResult {
  url: string;
  // The key under which the file will be stored in the bucket
  key: string;
}

/**
 * Generate a presigned URL for uploading an avatar image.
 * @param userId - the user's unique identifier (used as part of the key)
 * @param expiryMinutes - how long the URL should be valid (default 15)
 * @returns an object with the URL and the key
 */
export async function getPresignedUrl(userId: string, expiryMinutes = 15): Promise<PresignedUrlResult> {
  const key = `avatars/${userId}/${Date.now()}.png`; // you can use .jpg/.webp etc.
  const command = new PutObjectCommand({
    Bucket: process.env.AVATAR_BUCKET ?? 'freendly-avatars',
    Key: key,
    ContentType: 'image/*',
    // ACL: 'public-read' // optional if bucket is private and you want to serve via signed URL
  });

  // Presign the command for the specified expiry
  const presignedUrl = s3.getSignedUrl('putObject', {
    ...command.input,
    Expires: expiryMinutes,
  });

  return { url: presignedUrl, key };
}

// Export a simple helper for the frontend to call
export async function handler(request: any, reply: any) {
  const { userId } = request.body as { userId: string };
  if (!userId) {
    reply.code(400).send({ success: false, error: 'userId required' });
    return;
  }
  const result = await getPresignedUrl(userId);
  reply.send({ success: true, url: result.url, key: result.key });
}
