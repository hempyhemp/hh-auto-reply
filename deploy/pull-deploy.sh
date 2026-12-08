#!/usr/bin/env bash
# Pull the latest GHCR image and restart the bot container if it changed.
# Installed on the server as a systemd timer; works behind NAT (outbound only).
set -euo pipefail

BASE_DIR="${BASE_DIR:-/home/hexxcore/hh-auto-reply}"
IMAGE="${IMAGE:-ghcr.io/hempyhemp/hh-auto-reply:latest}"
CONTAINER="${CONTAINER:-hh-auto-reply}"
ENV_FILE="${ENV_FILE:-$BASE_DIR/.env}"
DATA_DIR="${DATA_DIR:-$BASE_DIR/data}"

if [ ! -s "$ENV_FILE" ] || ! grep -q '^TG_BOT_TOKEN=.' "$ENV_FILE"; then
  echo "TG_BOT_TOKEN is not set in $ENV_FILE; skipping deploy" >&2
  exit 0
fi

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
  --network host \
  --restart unless-stopped \
  --log-opt max-size=10m \
  --log-opt max-file=3 \
  -v "$DATA_DIR:/data" \
  --env-file "$ENV_FILE" \
  "$IMAGE" >/dev/null
