import { AccessToken, TrackSource } from 'livekit-server-sdk';
import { HttpError } from '../errors';

/** A short-lived pass into the LiveKit room for one conversation, audio only. */
export async function createCallToken(conversationId: string, userId: string) {
  const { LIVEKIT_URL: url, LIVEKIT_API_KEY: key, LIVEKIT_API_SECRET: secret } = process.env;
  if (!url || !key || !secret) throw new HttpError(503, 'Voice calls are not set up yet');

  const accessToken = new AccessToken(key, secret, { identity: userId, ttl: '10m' });
  accessToken.addGrant({
    roomJoin: true,
    room: `conversation:${conversationId}`,
    canPublishSources: [TrackSource.MICROPHONE],
    canSubscribe: true,
    canPublishData: false,
  });
  return { url, token: await accessToken.toJwt() };
}
