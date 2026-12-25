#!/usr/bin/env bash
# Nightly backup (run by afar-backup.timer as root): a consistent copy of the hub database
# (14 kept) and Hermes's state, memories and config (7 kept), under <data>/backups.
# Restore the hub: stop afar-hub, copy a hub-*.db over hub.db (delete hub.db-wal/-shm), start it.
set -euo pipefail
DATA=${1:?usage: backup.sh <data dir>}
OUT=$DATA/backups
DAY=$(date +%F)
mkdir -p "$OUT"

# .backup copies through SQLite, so it's consistent while the hub keeps writing.
sqlite3 "$DATA/hub.db" ".backup '$OUT/hub-$DAY.db'"

# Hermes keeps state in SQLite in WAL mode too; copy those through SQLite, tar the rest.
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
for db in state.db kanban.db; do
  [[ -f $DATA/hermes/$db ]] && sqlite3 "$DATA/hermes/$db" ".backup '$tmp/$db'"
done
tar -czf "$OUT/hermes-$DAY.tgz" -C "$DATA/hermes" \
  --exclude='*.db' --exclude='*.db-wal' --exclude='*.db-shm' --exclude='*.lock' --exclude='*.sock' --exclude='*.pid' \
  --exclude=cache --exclude=image_cache --exclude=audio_cache --exclude=logs --exclude=installs \
  . -C "$tmp" .

find "$OUT" -name 'hub-*.db' -mtime +14 -delete
find "$OUT" -name 'hermes-*.tgz' -mtime +7 -delete
ls -lh "$OUT" | tail -n +2 | tail -4
