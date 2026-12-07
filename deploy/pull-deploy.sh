#!/usr/bin/env bash
# Pull the latest GHCR image and restart the bot container if it changed.
# Installed on the server as a systemd timer; works behind NAT (outbound only).
set -euo pipefail

IMAGE="${IMAGE:-ghcr.io/hempyhemp/hh-auto-reply:latest}"
CONTAINER="${CONTAINER:-hh-auto-reply}"
ENV_FILE="${ENV_FILE:-$HOME/hh-auto-reply/.env}"
DATA_DIR="${DATA_DIR:-$HOME/hh-auto-reply/data}"

running="$(docker inspect --format '{{.Image}}' "$CONTAINER" 2>/dev/null || true)"
running_state="$(docker inspect --format '{{.State.Running}}' "$CONTAINER" 2>/dev/null || true)"

docker pull "$IMAGE" >/dev/null
pulled="$(docker image inspect --format '{{.Id}}' "$IMAGE")"

if [ "$running" = "$pulled" ] && [ "$running_state" = "true" ]; then
  exit 0
fi

mkdir -p "$DATA_DIR"
docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
docker run -d \
  --name "$CONTAINER" \
  --restart unless-stopped \
  --log-opt max-size=10m \
  --log-opt max-file=3 \
  -v "$DATA_DIR:/data" \
  --env-file "$ENV_FILE" \
  "$IMAGE" >/dev/null
