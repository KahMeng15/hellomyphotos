#!/usr/bin/env bash
set -euo pipefail

# Directory of this script
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

echo "=== Hellomyphotos Manual Database Backup ==="
cd "${ROOT_DIR}"

# Trigger immediate backup through the backend's admin API if reachable,
# otherwise fall back to running pg_dump inside the backend container.
BACKEND_URL="${BACKEND_URL:-http://localhost:3000}"

echo "Triggering backup via backend API (${BACKEND_URL})..."
# Note: authentication cookie required. Fall back below if API call fails.
if curl -sf -X POST "${BACKEND_URL}/api/admin/backups/run" --cookie-jar /dev/null -o /dev/null 2>/dev/null; then
  echo "Backup triggered via API."
else
  echo "API unreachable or unauthorized — running pg_dump directly in the backend container..."
  source .env
  POSTGRES_USER="${POSTGRES_USER:-hellomyphotos}"
  POSTGRES_DB="${POSTGRES_DB:-hellomyphotos}"
  STAMP="$(date +%Y-%m-%dT%H%M%S)"
  docker compose exec -T backend sh -c "pg_dump -h postgres -U ${POSTGRES_USER} -d ${POSTGRES_DB} --clean --if-exists --no-owner --no-privileges | gzip > /app/backups/daily/hellomyphotos_${STAMP}.sql.gz"
  echo "Backup written to volumes/backups/daily/hellomyphotos_${STAMP}.sql.gz"
fi

echo ""
echo "Current backups:"
ls -lh "${ROOT_DIR}/volumes/backups/daily" 2>/dev/null || true
echo "============================================="
