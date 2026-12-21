#!/usr/bin/env bash
set -euo pipefail
# Exporta un respaldo verificado de Cloudflare D1 (sell-db)
BACKUP_DIR="${1:-./backups}"
mkdir -p "$BACKUP_DIR"
STAMP=$(date +%Y%m%d_%H%M%S)
OUT="$BACKUP_DIR/sell-db_${STAMP}.sql"

echo "Exportando sell-db (remote) -> $OUT"
npx -y wrangler d1 export sell-db --remote --output "$OUT"

if [ ! -s "$OUT" ]; then
  echo "ERROR: El archivo de respaldo quedó vacío."
  exit 1
fi

LINES=$(wc -l < "$OUT" | tr -d ' ')
echo "✅ Respaldo verificado: $OUT ($LINES líneas SQL)"
