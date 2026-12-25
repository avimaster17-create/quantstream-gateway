#!/usr/bin/env bash
set -euo pipefail

# Cleans up ONLY Docker resources belonging to this compose project.
# Never runs `docker system prune -a` or `docker volume prune`.
if ! command -v docker >/dev/null 2>&1; then
  echo "docker is not installed; nothing to clean up."
  exit 0
fi

docker compose down -v --rmi local
docker builder prune -f
docker system df
