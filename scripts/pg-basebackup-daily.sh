#!/usr/bin/env bash
# scripts/pg-basebackup-daily.sh — Y7：每日 plain 基础备份（-Fp -X stream，先 .partial 后转正）。
set -euo pipefail
BACKUP_DIR=${BACKUP_DIR:-$HOME/backups}
WATERMARK_PCT=${WATERMARK_PCT:-85}
KEEP_BASE=2
export PGHOST=${PGHOST:-127.0.0.1} PGPORT=${PGPORT:-5432} PGDATABASE=${PGDATABASE:-flowweb} PGUSER=${PGUSER:-flowweb_backup}
log() { echo "[$(date '+%F %T')] $*"; }
die() { log "ERROR $*"; exit 1; }

mkdir -p "$BACKUP_DIR"
# 先删上次的 .partial 再探水位（顺序是判据）：失败的 plain 目录有一整份数据目录那么大，
# 自己就能把盘顶过 85%——先探测后删除会让下一次运行永远删不掉它。此时 .partial 已清空，
# die 不会遗留新的。
rm -rf "$BACKUP_DIR"/.base-*.partial
# 磁盘探测失败即退出（与 pg-dump-daily.sh:54-55、deploy.sh --bits-only 同一句）：used 不是整数或超水位就 die，
# 不删 WAL、不删已完成的 base、不开始备份。|| true 是为了让 die 的消息可见（df 失败经 pipefail 会静默退出）。
used=$(df --output=pcent "$BACKUP_DIR" 2>/dev/null | tail -1 | tr -dc '0-9' || true)
[[ $used =~ ^[0-9]+$ ]] || die "磁盘水位探测失败（used='${used}'）——fail-closed：不删 WAL、不删已完成 base、不开始备份"
(( used <= WATERMARK_PCT )) || die "磁盘 ${used}%>${WATERMARK_PCT}%——不删 WAL、不删已完成 base"
# pg_archivecleanup 的二进制缺失即 die、不开始备份：cron 的 PATH=/usr/bin:/bin 上没有它（Debian 装在
# /usr/lib/postgresql/16/bin），裸调用失败会让每天的 base 仍报成功、WAL 按约 4.6GB/天无声涨到盘满。
ARCHIVECLEANUP=$(command -v pg_archivecleanup || true)
[[ -n "$ARCHIVECLEANUP" && -x "$ARCHIVECLEANUP" ]] || ARCHIVECLEANUP=/usr/lib/postgresql/16/bin/pg_archivecleanup
[[ -x "$ARCHIVECLEANUP" ]] || die "pg_archivecleanup 不在 PATH，也不在 /usr/lib/postgresql/16/bin——不开始备份"
TS=$(date +%Y%m%d%H%M%S)
PARTIAL=$BACKUP_DIR/.base-$TS.partial
FINAL=$BACKUP_DIR/base-$TS
pg_basebackup -D "$PARTIAL" -Fp -X stream || die "pg_basebackup 失败（保留 $PARTIAL 排障）"
label=$PARTIAL/backup_label
[[ -f $label ]] || die "缺 backup_label——不猜段名、不删 WAL"
seg=$(sed -n 's/.*START WAL LOCATION:.*(file \([0-9A-F]\{24\}\).*/\1/p' "$label" | head -1)
[[ $seg =~ ^[0-9A-F]{24}$ ]] || die "START WAL LOCATION 解析失败（不猜段名、不删 WAL）"
mv "$PARTIAL" "$FINAL"
log "base 发布：$FINAL（起始段 $seg）"
# 发布成功后收到 KEEP_BASE 份（.partial 不算）
mapfile -t BASES < <(find "$BACKUP_DIR" -maxdepth 1 -type d -name 'base-*' | LC_ALL=C sort)
if (( ${#BASES[@]} > KEEP_BASE )); then
  printf '%s\n' "${BASES[@]:0:${#BASES[@]}-KEEP_BASE}" | while read -r old; do rm -rf "$old"; done
fi
mapfile -t BASES < <(find "$BACKUP_DIR" -maxdepth 1 -type d -name 'base-*' | LC_ALL=C sort)
[[ ${#BASES[@]} -gt 0 ]] || die "base-* 族为空（不应发生）"
oldest=${BASES[0]}
oldest_label=$oldest/backup_label
oldest_seg=$(sed -n 's/.*START WAL LOCATION:.*(file \([0-9A-F]\{24\}\).*/\1/p' "$oldest_label" | head -1 || true)
if [[ $oldest_seg =~ ^[0-9A-F]{24}$ ]]; then
  # 命令失败（段名、权限）维持只警告、不多删。
  "$ARCHIVECLEANUP" /var/lib/postgresql/wal-archive "$oldest_seg" || log "WARNING pg_archivecleanup 失败（只多留 WAL）"
fi
log "done OK：$FINAL"
