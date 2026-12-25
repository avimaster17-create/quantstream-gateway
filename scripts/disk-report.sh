#!/usr/bin/env bash
set -euo pipefail

echo "=== Repo footprint (excluding node_modules, brain/.venv, .git) ==="
du -sh --exclude=node_modules --exclude=.venv --exclude=.git . 2>/dev/null || \
  du -sk . | awk '{print $1 "K total (BSD du; see separate dependency sizes below)"}'

echo "=== Dependency directories (reported separately) ==="
[ -d node_modules ] && du -sh node_modules || echo "node_modules: absent"
[ -d brain/.venv ] && du -sh brain/.venv || echo "brain/.venv: absent"
[ -d .git ] && du -sh .git || echo ".git: absent"

echo "=== Docker footprint (this project) ==="
if command -v docker >/dev/null 2>&1; then
  docker system df -v
else
  echo "docker: not installed on this host"
fi
