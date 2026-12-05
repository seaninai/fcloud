#!/usr/bin/env bash
# 下载本机与已配置的异地备份，并在 MySQL 中分别演练。
set -euo pipefail
umask 077
export -n OFFSITE_S3_ACCESS_KEY OFFSITE_S3_SECRET_KEY

BACKUP_DIR=${BACKUP_DIR:-/backup}
S3_ENDPOINT=${S3_ENDPOINT:-http://s3:9000}
S3_BUCKET=${S3_BUCKET:-src}
S3_PREFIX=${S3_PREFIX:-backups/mysql}

log() { printf '[backup-drill] %s\n' "$*"; }
die() { printf '[backup-drill] 失败：%s\n' "$*" >&2; exit 1; }

if [ "$#" -ne 1 ] || { [ "$1" != download ] && [ "$1" != drill ]; }; then
  printf '用法：bash %s <download|drill>\n' "$0" >&2
  exit 2
fi

if [ -f "$BACKUP_DIR/skip-drill" ]; then
  log "任务沙盒持续繁忙，跳过本次恢复演练的 $1 阶段"
  exit 0
fi

scripts_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
source "$scripts_dir/mysql-offsite.sh"

download_dirs=()

remove_download_dir() {
  local dir=$1
  [ ! -L "$dir" ] && [ -f "$dir/.drill-download" ] || return 0
  rm -rf -- "$dir"
}

cleanup_downloads() {
  local status=$1 dir
  shift
  for dir in "$@"; do
    if ! remove_download_dir "$dir"; then
      printf '[backup-drill] 失败：无法清理演练下载目录 %s\n' "$dir" >&2
      [ "$status" -ne 0 ] || status=1
    fi
  done
  exit "$status"
}

make_download_dir() {
  local dir=$1
  mkdir -- "$dir" || return 1
  if ! : >"$dir/.drill-download"; then
    rmdir -- "$dir"
    return 1
  fi
  download_dirs+=("$dir")
}

local_aws() {
  AWS_PAGER='' aws_with_diagnostics '本机' aws \
    --endpoint-url "$S3_ENDPOINT" --region "${AWS_DEFAULT_REGION:-us-east-1}" "$@"
}

download_source() {
  local source=$1 aws_command=$2 bucket=$3 prefix=$4 dir=$5
  local base
  make_download_dir "$dir" || return 1
  if base=$(download_latest_backup "$source" "$aws_command" "$bucket" "$prefix" "$dir") &&
      printf '%s\n' "$base" >"$dir/.drill-download"; then
    log "已下载${source}备份 $base"
    return 0
  fi
  remove_download_dir "$dir" || die "无法清理${source}的部分下载"
  return 1
}

download() {
  trap 'status=$?; if [ "$status" -ne 0 ]; then cleanup_downloads "$status" "${download_dirs[@]}"; fi' EXIT
  mkdir -p -- "$BACKUP_DIR"
  if [ -z "${AWS_ACCESS_KEY_ID:-}" ] || [ -z "${AWS_SECRET_ACCESS_KEY:-}" ]; then
    printf '[backup-drill] 失败：缺少本机 S3 凭据\n' >&2
    : >"$BACKUP_DIR/local-download-failed"
  elif ! download_source '本机' local_aws "$S3_BUCKET" "$S3_PREFIX" "$BACKUP_DIR/local"; then
    printf '[backup-drill] 失败：下载本机备份失败\n' >&2
    : >"$BACKUP_DIR/local-download-failed"
  fi

  if ! offsite_configured; then
    log "异地 S3 配置缺失或为空，跳过异地演练"
    return
  fi
  if ! download_source '异地' offsite_aws "$OFFSITE_S3_BUCKET" "$OFFSITE_PREFIX" "$BACKUP_DIR/offsite"; then
    printf '[backup-drill] 失败：下载异地备份失败\n' >&2
    : >"$BACKUP_DIR/offsite-download-failed"
  fi
}

drill_source() {
  local source=$1 dir=$2 base dump counts
  if [ ! -s "$dir/.drill-download" ] || ! read -r base <"$dir/.drill-download" ||
      [[ ! "$base" =~ ^mysql-[0-9]{8}T[0-9]{6}Z$ ]]; then
    printf '[backup-drill] 失败：%s缺少最新完整备份的下载记录\n' "$source" >&2
    return 1
  fi
  dump="$dir/$base.sql.gz"
  counts="$dir/$base.counts.tsv"
  if [ ! -s "$dump" ] || [ ! -s "$counts" ]; then
    printf '[backup-drill] 失败：%s缺少成对的非空 dump 与行数清单\n' "$source" >&2
    return 1
  fi
  log "开始演练${source}备份 $base"
  TMPDIR="$dir" bash "$scripts_dir/mysql-restore.sh" drill "$dump" "$counts" || return 1
  log "${source}备份演练通过"
}

cleanup_after_drill() {
  local status=$1
  if ! rm -f -- "$BACKUP_DIR/local-download-failed" "$BACKUP_DIR/offsite-download-failed"; then
    printf '[backup-drill] 失败：无法清理下载失败标记\n' >&2
    [ "$status" -ne 0 ] || status=1
  fi
  cleanup_downloads "$status" "$BACKUP_DIR/local" "$BACKUP_DIR/offsite"
}

drill() {
  local failed=0
  trap 'cleanup_after_drill "$?"' EXIT
  if [ -f "$BACKUP_DIR/local-download-failed" ]; then
    printf '[backup-drill] 失败：本机备份下载失败，无法演练本机备份\n' >&2
    failed=1
  else
    drill_source '本机' "$BACKUP_DIR/local" || failed=1
  fi
  if [ -f "$BACKUP_DIR/offsite-download-failed" ]; then
    printf '[backup-drill] 失败：异地备份下载失败，无法演练异地备份\n' >&2
    failed=1
  elif [ -d "$BACKUP_DIR/offsite" ]; then
    drill_source '异地' "$BACKUP_DIR/offsite" || failed=1
  fi
  [ "$failed" -eq 0 ] || die "恢复演练失败，见上方各来源的核对结果"
}

trap 'exit 130' INT
trap 'exit 143' TERM

case "$1" in
  download) download ;;
  drill) drill ;;
esac
