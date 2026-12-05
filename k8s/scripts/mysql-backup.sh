#!/usr/bin/env bash
# MySQL 备份（#105 + #116）。同一个脚本被 CronJob 的两个容器调用：
#   dump   —— 跑在 mysql:8.4 镜像里：先采 counts 清单 → mysqldump --single-transaction → gzip
#   ship   —— 跑在 amazon/aws-cli 镜像里：先上传、校验和轮转本机 S3，再同步已配置的异地 S3
#   prune-names —— 纯计算：从 stdin 读对象 key 列表，输出应删除的那些（供 CI 直接验证「保留 7 份」）
#
# 约定（重要）：
#   * 不打印任何密码。密码只从环境变量 MYSQL_PASSWORD / AWS_SECRET_ACCESS_KEY 读，
#     由 k8s Secret 的 secretKeyRef 注入（见 k8s/15-mysql-backup.yaml）。
#   * 不用 --databases：不加它，dump 里就没有 CREATE DATABASE / USE，
#     才能把同一份备份恢复到**任意**库名（恢复演练靠这个，见 mysql-restore.sh）。
#   * 只用应用用户 fcloud（不是 root）：--no-tablespaces 让它不需要 PROCESS 权限。
#
# issue #116：dump 前先采一份**每表精确行数**清单（`<备份名>.counts.tsv`），和 dump 成对上传。
#   恢复演练改和这份清单比，不再和线上库比 —— 线上每天都有新写入，跟线上比必然失败
#   （线上实测：拿 04:08 的备份演练，`schema_migrations 源=6 恢复=5`，备份本身是好的）。
#
#   采集时机：**在 mysqldump 之前**用独立连接采（维护者确认的方案）。
#   为什么这样可以：drill 的判据是「恢复库行数 ≥ 清单」（见 mysql-restore.sh），
#   备份期间 / 备份之后的写入只会让 dump 里的行数更多，所以「备份后线上又写了几行」
#   不会让演练失败；而少表、少行、迁移版本落后这些真问题仍然会被抓到。
#   （issue 正文写的是「同一个 --single-transaction 快照里」，与维护者最新指示不同，
#    这里按最新指示实现，差异在 PR 里单独说明。）
#
# 用法：
#   mysql-backup.sh dump                     # 备份到 $BACKUP_DIR（写 <name>.sql.gz + <name>.counts.tsv）
#   mysql-backup.sh ship                     # 上传最新的一对（dump + counts）+ 清理旧的
#   printf 'a\nb\n' | mysql-backup.sh prune-names   # 输出应删的 key（KEEP 从环境读，默认 7）
set -euo pipefail
# 保留 shell 变量，异地访问密钥只传给 offsite_aws 发起的调用。
export -n OFFSITE_S3_ACCESS_KEY OFFSITE_S3_SECRET_KEY

MYSQL_HOST=${MYSQL_HOST:-mysql}
MYSQL_PORT=${MYSQL_PORT:-3306}
MYSQL_USER=${MYSQL_USER:-fcloud}
MYSQL_DATABASE=${MYSQL_DATABASE:-fcloud}
BACKUP_DIR=${BACKUP_DIR:-/backup}
S3_ENDPOINT=${S3_ENDPOINT:-http://s3:9000}
S3_BUCKET=${S3_BUCKET:-src}
# 复用现有的 src 桶：它是私有的（只有 worker 用 SDK 读），不会被 nginx 公开，
# 与 src/<会话ID>.tar.gz 也不冲突。
S3_PREFIX=${S3_PREFIX:-backups/mysql}
KEEP=${KEEP:-7}

log() { printf '[backup] %s\n' "$*"; }
die() { printf '[backup] 失败：%s\n' "$*" >&2; exit 1; }

aws_cmd() {
  aws --endpoint-url "$S3_ENDPOINT" --region "${AWS_DEFAULT_REGION:-us-east-1}" "$@"
}

mysql_cmd() {
  MYSQL_PWD="$MYSQL_PASSWORD" mysql \
    --host="$MYSQL_HOST" --port="$MYSQL_PORT" --user="$MYSQL_USER" \
    --default-character-set=utf8mb4 --protocol=TCP "$@"
}

# 从 stdin 的对象 key 清单里挑出应删除的。
#
# #116 起一份备份是**成对**的两个对象（`<base>.sql.gz` + `<base>.counts.tsv`），
# 所以计数必须按「备份基名」而不是按文件数：9 份备份 = 9 个基名（哪怕有 18 个对象），
# 排序按基名（名字带 UTC 时间戳，字典序 = 时间序），基名序号 > KEEP 的**两个文件一起删**。
# 非备份对象（例如误放进 backups/mysql/ 的 README.txt）不计数、也不删。
prune_names() {
  local keep=${KEEP:-7}
  case "$keep" in '' | *[!0-9]*) die "KEEP 必须是正整数，收到：$keep" ;; esac
  [ "$keep" -ge 1 ] || die "KEEP 至少为 1（否则会删掉最新的一份）"
  # 规范化成「基名<TAB>对象 key」→ 按基名倒序 → 分组计数，第 keep+1 组起的所有 key 都是待删
  LC_ALL=C awk '
    {
      key = $0
      base = key
      if (sub(/\.sql\.gz$/, "", base) == 0 && sub(/\.counts\.tsv$/, "", base) == 0) next
      print base "\t" key
    }' | LC_ALL=C sort -r | LC_ALL=C awk -F '\t' -v keep="$keep" '
    { if ($1 != last) { n += 1; last = $1 } if (n > keep) print $2 }'
}

# 采一份每表精确行数清单（#116）。格式与 mysql-restore.sh 的 counts 输出一致，
# 便于 drill 直接按行比对；首行是注释（`#` 开头的行在比对时被忽略）。
#
# 用精确的 COUNT(*)（绝不能用 information_schema.table_rows，那是估算值）。
# 任何一张表数不出来就让整个备份失败 —— 一份没有可信清单的备份，演练就没法验证。
make_counts() {
  [ -n "${MYSQL_PASSWORD:-}" ] || die "缺少 MYSQL_PASSWORD（应由 Secret mysql-credentials 的 secretKeyRef 注入）"
  local out=$1
  local tables t n
  umask 077
  tables=$(mysql_cmd --batch --skip-column-names -e \
    "SELECT table_name FROM information_schema.tables
      WHERE table_schema = '$MYSQL_DATABASE' AND table_type = 'BASE TABLE'
      ORDER BY table_name") || die "读取表清单失败（$MYSQL_DATABASE）"
  [ -n "$tables" ] || die "库 $MYSQL_DATABASE 里没有表，拒绝生成空清单"
  {
    printf '# counts of %s at %s (before dump; drill compares rows >= these)\n' \
      "$MYSQL_DATABASE" "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    while IFS= read -r t; do
      [ -n "$t" ] || continue
      n=$(mysql_cmd --database="$MYSQL_DATABASE" --batch --skip-column-names -e "SELECT COUNT(*) FROM \`$t\`") \
        || die "统计 $t 的行数失败"
      printf '%s\t%s\n' "$t" "$n"
    done <<<"$tables"
    # schema_migrations 的最大版本也一并记下（#116 + 维护者要求）：
    # 恢复库的迁移版本必须 >= 这里记的版本，否则说明这份备份缺了之后的迁移。
    # 表不存在时记空串（drill 会跳过这一项的比对）。
    # 注意内层 SQL 用双引号包、外面再套命令替换：不能在里面写 `\'`，bash 会把引号解释掉
    # （实测会变成 `Unknown command '\''`、清单里记下半截 SQL）。空值用 COALESCE 兜成 ''。
    if printf '%s\n' "$tables" | grep -qx 'schema_migrations'; then
      printf 'schema_migrations_max\t%s\n' "$(mysql_cmd --database="$MYSQL_DATABASE" --batch --skip-column-names -e 'SELECT COALESCE(MAX(name), "") FROM schema_migrations')"
    fi
  } >"$out"
  log "行数清单：$(basename "$out")（$(grep -vc '^#' "$out" | tr -d ' ') 项）"
}

do_dump() {
  [ -n "${MYSQL_PASSWORD:-}" ] || die "缺少 MYSQL_PASSWORD（应由 Secret mysql-credentials 的 secretKeyRef 注入）"
  mkdir -p "$BACKUP_DIR"
  umask 077
  local base file counts size
  base="mysql-$(date -u +%Y%m%dT%H%M%SZ)"
  file="$BACKUP_DIR/$base.sql.gz"
  counts="$BACKUP_DIR/$base.counts.tsv"

  # 1) 先采清单（drill 的判据是 >=，见文件头）
  make_counts "$counts"

  # 2) 再 dump
  log "开始备份 $MYSQL_DATABASE（$MYSQL_HOST:$MYSQL_PORT，用户 $MYSQL_USER）→ $base.sql.gz"
  # pipefail 已打开：mysqldump 或 gzip 任一失败都会让这里失败，不会把坏文件当正常备份
  # 注意 mysqldump 不是 mysql 客户端：参数不一样，不能复用上面的 mysql_cmd()
  if ! MYSQL_PWD="$MYSQL_PASSWORD" mysqldump \
    --host="$MYSQL_HOST" --port="$MYSQL_PORT" --user="$MYSQL_USER" \
    --single-transaction --quick --triggers --no-tablespaces \
    --set-gtid-purged=OFF --default-character-set=utf8mb4 \
    -- "$MYSQL_DATABASE" | gzip >"$file"; then
    rm -f "$file" "$counts"
    die "mysqldump / gzip 失败（上面有原始原因）"
  fi
  size=$(wc -c <"$file" | tr -d ' ')
  [ "$size" -ge 1024 ] || { rm -f "$file" "$counts"; die "备份文件异常小（$size 字节），当成失败"; }
  gzip -t "$file" || { rm -f "$file" "$counts"; die "gzip 完整性校验失败"; }
  log "备份完成：$base.sql.gz（$size 字节）+ $base.counts.tsv"
  # 给调用方（CI / 人工）可直接用的路径
  printf 'BACKUP_FILE=%s\n' "$file"
  printf 'COUNTS_FILE=%s\n' "$counts"
}

offsite_put() {
  local file=$1 key=$2 size=$3 remote_size
  offsite_aws s3 cp "$file" "s3://$OFFSITE_S3_BUCKET/$key" --only-show-errors >/dev/null || return 1
  remote_size=$(offsite_aws s3api head-object --bucket "$OFFSITE_S3_BUCKET" --key "$key" \
    --query ContentLength --output text) || return 1
  [ "$remote_size" = "$size" ]
}

do_offsite_ship() {
  local file=$1 counts=$2 base=$3 size=$4 counts_size=$5
  local bases old i=0
  offsite_put "$file" "$OFFSITE_PREFIX/$base.sql.gz" "$size" \
    || die "本机备份已保存，异地上传或校验 dump 失败"
  offsite_put "$counts" "$OFFSITE_PREFIX/$base.counts.tsv" "$counts_size" \
    || die "本机备份已保存，异地上传或校验行数清单失败"

  bases=$(offsite_complete_bases) || die "本机备份已保存，异地列举备份失败"
  # 只清理排在最近 30 份完整备份之后的对；孤立对象可能来自未完成的上传，保留原状。
  while IFS= read -r old; do
    [ -n "$old" ] || continue
    i=$((i + 1))
    [ "$i" -gt 30 ] || continue
    offsite_aws s3api delete-object --bucket "$OFFSITE_S3_BUCKET" --key "$OFFSITE_PREFIX/$old.sql.gz" >/dev/null \
      || die "本机备份已保存，异地删除旧 dump 失败：$old"
    offsite_aws s3api delete-object --bucket "$OFFSITE_S3_BUCKET" --key "$OFFSITE_PREFIX/$old.counts.tsv" >/dev/null \
      || die "本机备份已保存，异地删除旧行数清单失败：$old"
    log "删除异地旧备份 $old"
  done <<<"$bases"
  log "异地备份完成：$base（保留最近 30 份完整备份）"
}

do_ship() {
  [ -n "${AWS_SECRET_ACCESS_KEY:-}" ] || die "缺少 AWS_SECRET_ACCESS_KEY（应由 Secret s3-credentials 的 secretKeyRef 注入）"
  local file base name counts counts_name size counts_size remote_size key keys todelete scripts_dir
  file=$(find "$BACKUP_DIR" -maxdepth 1 -type f -name '*.sql.gz' -print | LC_ALL=C sort | tail -n 1)
  [ -n "$file" ] || die "在 $BACKUP_DIR 里没找到待上传的 *.sql.gz"
  base=$(basename "$file" .sql.gz)
  name="$base.sql.gz"
  counts="$BACKUP_DIR/$base.counts.tsv"
  counts_name="$base.counts.tsv"
  # #116：清单是演练的判据，缺了它这份备份就不完整 —— 直接失败，别悄悄只传 dump
  [ -f "$counts" ] || die "缺少行数清单 $counts_name（#116 起 dump 会同时生成，检查 dump 是否被中断）"

  size=$(wc -c <"$file" | tr -d ' ')
  counts_size=$(wc -c <"$counts" | tr -d ' ')
  log "上传 $name（$size 字节）+ $counts_name → s3://$S3_BUCKET/$S3_PREFIX/"
  aws_cmd s3 cp "$file" "s3://$S3_BUCKET/$S3_PREFIX/$name" --only-show-errors >/dev/null
  aws_cmd s3 cp "$counts" "s3://$S3_BUCKET/$S3_PREFIX/$counts_name" --only-show-errors >/dev/null

  remote_size=$(aws_cmd s3api head-object --bucket "$S3_BUCKET" --key "$S3_PREFIX/$name" \
    --query ContentLength --output text)
  [ "$remote_size" = "$size" ] || die "上传后 dump 大小不一致：本地 $size / 远端 $remote_size"
  remote_size=$(aws_cmd s3api head-object --bucket "$S3_BUCKET" --key "$S3_PREFIX/$counts_name" \
    --query ContentLength --output text)
  [ "$remote_size" = "$counts_size" ] || die "上传后清单大小不一致：本地与远端不同"

  # 保留最近 KEEP 份：列出来 → prune_names → 逐个删（成对删 dump + counts）
  keys=$(aws_cmd s3api list-objects-v2 --bucket "$S3_BUCKET" --prefix "$S3_PREFIX/" \
    --query 'Contents[].Key' --output text | tr '\t' '\n' | sed '/^$/d') || die "列举本机备份失败"
  todelete=$(printf '%s\n' "$keys" | prune_names) || die "计算本机备份轮转清单失败"
  if [ -z "$todelete" ]; then
    log "已有备份 ≤ $KEEP 份，无需清理"
  else
    while IFS= read -r key; do
      [ -n "$key" ] || continue
      aws_cmd s3 rm "s3://$S3_BUCKET/$key" --only-show-errors >/dev/null
      log "删除旧备份 $key"
    done <<<"$todelete"
  fi

  scripts_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
  source "$scripts_dir/mysql-offsite.sh" || die "本机备份已保存，无法加载异地备份脚本"
  if ! offsite_configured; then
    log "异地 S3 配置缺失或为空，跳过异地备份"
    return 0
  fi
  do_offsite_ship "$file" "$counts" "$base" "$size" "$counts_size"
}

case "${1:-}" in
  dump) do_dump ;;
  ship) do_ship ;;
  prune-names) prune_names ;;
  *)
    printf '用法：%s <dump|ship|prune-names>\n' "$0" >&2
    exit 2
    ;;
esac
