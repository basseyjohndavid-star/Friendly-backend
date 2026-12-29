#!/usr/bin/env bash
set -e

# Check that the LiveKit URL env var is set
if [ -z "${EXPO_PUBLIC_LIVEKIT_URL}" ]; then
  echo "⚠️  WARNING: EXPO_PUBLIC_LIVEKIT_URL is not set. Voice calls may not work."
  exit 1
else
  echo "✅ EXPO_PUBLIC_LIVEKIT_URL is set to: ${EXPO_PUBLIC_LIVEKIT_URL}"
fi

# Optional: verify the URL looks like a valid LiveKit server address
if [[ "${EXPO_PUBLIC_LIVEKIT_URL}" != https://* ]]; then
  echo "⚠️  EXPO_PUBLIC_LIVEKIT_URL should start with https://"
  exit 1
fi

echo "LiveKit environment check passed."
