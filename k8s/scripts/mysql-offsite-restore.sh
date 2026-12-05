#!/usr/bin/env bash
# 下载最新一组异地备份并演练。
set -euo pipefail
umask 077
export -n OFFSITE_S3_ACCESS_KEY OFFSITE_S3_SECRET_KEY

die() { printf '[offsite-restore] 失败：%s\n' "$*" >&2; exit 1; }

if [ "$#" -ne 0 ]; then
  printf '用法：bash %s\n' "$0" >&2
  exit 2
fi

scripts_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
source "$scripts_dir/mysql-offsite.sh"
offsite_configured || die "缺少异地 S3 配置：需要 OFFSITE_S3_ENDPOINT、OFFSITE_S3_BUCKET、OFFSITE_S3_ACCESS_KEY 和 OFFSITE_S3_SECRET_KEY"

work_dir=$(mktemp -d)
trap 'rm -rf -- "$work_dir"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

base=$(download_latest_backup '异地' offsite_aws "$OFFSITE_S3_BUCKET" "$OFFSITE_PREFIX" "$work_dir") \
  || die "下载最新完整异地备份失败"
printf '[offsite-restore] 已下载完整异地备份 %s\n' "$base" >&2

TMPDIR="$work_dir" bash "$scripts_dir/mysql-restore.sh" drill "$work_dir/$base.sql.gz" "$work_dir/$base.counts.tsv"
