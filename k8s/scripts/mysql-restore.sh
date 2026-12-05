#!/usr/bin/env bash
# MySQL 恢复 / 恢复演练（#105 + #116）。
#
# 备份用 mysqldump **不加 --databases**，所以 dump 里没有 CREATE DATABASE / USE，
# 可以恢复到任意库名 —— 演练（drill）就是靠这一点把备份灌进临时库、再比对、删掉。
#
# 子命令：
#   drill <dump.sql.gz> [<counts.tsv>]  恢复到临时库，与**同一次备份的 counts 清单**比对
#   drill <dump.sql.gz> --live          没有 counts 的旧备份：退回「和当前线上库比」（风险见下）
#   restore <dump.sql.gz> --into <db>    恢复到指定库（覆盖已有库要显式 ALLOW_OVERWRITE=1）
#   download <object-key> [dir]          从对象存储下载（<base>.sql.gz 会自动带上 <base>.counts.tsv）
#   counts <db>                          打印某库每张表的精确行数（table<TAB>N）
#
# 为什么不再和线上库比（#116）：线上每天都在写新对象，备份之后多一行就必然对不上。
# 线上实测：拿 04:08 的备份演练，`schema_migrations 源=6 恢复=5` 直接失败，而备份本身是好的。
#
# drill 的判据（维护者确认的方案 A）：
#   1. 表集合一致：counts 里的每张表在恢复库都存在，恢复库也不能多出 counts 之外的表；
#   2. 恢复库每表行数 **≥** counts 里的行数（备份期间的写入只会更多，不算失败）；
#   3. 恢复库 schema_migrations 的最大版本 **≥** counts 里记的版本；
#   4. 某个表恢复出来的行数**远超** counts（> 2 倍且多出 > 100 行）只打 warning、不判失败。
#      （多出来的是备份之后线上新写的；`+100` 的下限避免 0→1 行这种小表刷 warning。）
#
# 凭据：MYSQL_HOST / MYSQL_PORT / MYSQL_USER / MYSQL_PASSWORD（恢复要用能 CREATE DATABASE 的账号，
# 线上是 Secret mysql-credentials 的 root-password）。**密码只从环境变量读，不打印、不进命令行。**
set -euo pipefail

MYSQL_HOST=${MYSQL_HOST:-mysql}
MYSQL_PORT=${MYSQL_PORT:-3306}
MYSQL_USER=${MYSQL_USER:-root}
S3_ENDPOINT=${S3_ENDPOINT:-http://s3:9000}
S3_BUCKET=${S3_BUCKET:-src}
S3_PREFIX=${S3_PREFIX:-backups/mysql}
BACKUP_DIR=${BACKUP_DIR:-/backup}
# 「远超」的判定：恢复出来的行数 > 2 倍且比清单多 100 行以上（只是 warning）
BIG_DRIFT_RATIO=${BIG_DRIFT_RATIO:-2}
BIG_DRIFT_MIN_DIFF=${BIG_DRIFT_MIN_DIFF:-100}

log() { printf '[restore] %s\n' "$*"; }
warn() { printf '[restore] 注意：%s\n' "$*"; }
die() { printf '[restore] 失败：%s\n' "$*" >&2; exit 1; }

sql_root() {
  [ -n "${MYSQL_PASSWORD:-}" ] || die "缺少 MYSQL_PASSWORD"
  MYSQL_PWD="$MYSQL_PASSWORD" mysql --host="$MYSQL_HOST" --port="$MYSQL_PORT" --user="$MYSQL_USER" \
    --default-character-set=utf8mb4 --protocol=TCP "$@"
}

# 逐行输出 table<TAB>精确行数（information_schema.table_rows 是估算值，不能用）
counts_of() {
  local db=$1 tables t num
  tables=$(sql_root --batch --skip-column-names -e \
    "SELECT table_name FROM information_schema.tables
      WHERE table_schema = '$db' AND table_type = 'BASE TABLE'
      ORDER BY table_name") || die "读取库 $db 的表清单失败"
  [ -n "$tables" ] || die "库里没有表：$db"
  while IFS= read -r t; do
    [ -n "$t" ] || continue
    num=$(sql_root --batch --skip-column-names -e "SELECT COUNT(*) FROM \`$db\`.\`$t\`") \
      || die "统计 $db.$t 的行数失败"
    [[ "$num" =~ ^[0-9]+$ ]] || die "统计 $db.$t 返回了无效行数"
    printf '%s\t%s\n' "$t" "$num"
  done <<<"$tables"
}

counts() {
  local db=${1:?用法: mysql-restore.sh counts <db>}
  counts_of "$db"
}

gunzip_to_stdin() {
  local file=$1
  [ -f "$file" ] || die "找不到备份文件：$file"
  gzip -t "$file" || die "备份文件 gzip 校验失败：$file"
  gzip -dc "$file"
}

# 恢复到某个库（不加 --databases 的 dump：先用 USE 切库，再灌 SQL）
load_into() {
  local file=$1 db=$2
  gunzip_to_stdin "$file" | sql_root --database="$db" || die "灌数据失败（上面有原始原因）"
}

# 由 dump 路径推断配套的 counts 清单路径（同目录同基名）
counts_path_for() {
  local file=$1 base
  base=$(basename "$file" .sql.gz)
  printf '%s/%s.counts.tsv\n' "$(dirname "$file")" "$base"
}

# 和 counts 清单比对（#116 的判据，见文件头）
compare_with_counts() {
  local manifest=$1 db=$2
  [ -f "$manifest" ] || die "找不到行数清单：$manifest"
  local want got
  want=$(mktemp) && got=$(mktemp)
  # 清单首行是 `#` 注释；只留 table<TAB>N 的有效行
  sed '/^#/d; /^$/d' "$manifest" >"$want"
  [ -s "$want" ] || { rm -f "$want" "$got"; die "行数清单是空的：$manifest"; }
  if ! LC_ALL=C awk -F '\t' '
    NF != 2 || $1 == "" || seen[$1]++ { exit 1 }
    $1 == "schema_migrations_max" {
      if ($2 != "" && $2 !~ /^[0-9][0-9][0-9]_[A-Za-z0-9_-]+\.sql$/) exit 1
      next
    }
    $2 !~ /^[0-9]+$/ { exit 1 }
  ' "$want"; then
    rm -f "$want" "$got"
    die "行数清单含无效格式、无效计数或重复记录"
  fi
  counts_of "$db" >"$got"

  # 迁移版本单独取出来比（它是 `>=`，与表的「表集合 + 行数」分开处理）
  local want_version got_version
  want_version=$(awk -F '\t' '$1 == "schema_migrations_max" { print $2 }' "$want")
  got_version=$(sql_root --batch --skip-column-names -e \
    "SELECT COALESCE(MAX(name), '') FROM \`$db\`.schema_migrations" 2>/dev/null || echo '')

  # 比对：awk 只输出结论行（FAIL/WARN + 表名 + 两个数字），成败由 bash 数 FAIL 的条数决定。
  # 这样 awk 的退出码不参与判断，避免 `set -e` 在命令替换里提前退出。
  local cmp_out warnings=0 failures=0
  cmp_out=$(awk -F '\t' \
    -v ratio="$BIG_DRIFT_RATIO" -v min_diff="$BIG_DRIFT_MIN_DIFF" '
      NR == FNR {
        # 清单：schema_migrations_max 单独比，其余进 want
        if ($1 == "schema_migrations_max") next
        want[$1] = $2 + 0
        next
      }
      { got[$1] = $2 + 0 }
      END {
        for (t in want) {
          if (!(t in got)) {
            printf "FAIL\t少表\t%s\t清单=%d\t恢复=缺表\n", t, want[t]
            continue
          }
          if (got[t] < want[t]) {
            printf "FAIL\t少行\t%s\t清单=%d\t恢复=%d\n", t, want[t], got[t]
            continue
          }
          # 多出来一大截：只是 warning（备份之后线上新写的）
          if (want[t] > 0 && got[t] > want[t] * ratio && got[t] - want[t] > min_diff) {
            printf "WARN\t多行\t%s\t清单=%d\t恢复=%d\n", t, want[t], got[t]
          }
        }
        for (t in got) {
          if (!(t in want)) printf "FAIL\t多表\t%s\t清单=缺表\t恢复=%d\n", t, got[t]
        }
      }' "$want" "$got")

  while IFS=$'\t' read -r level what table d1 d2; do
    [ -n "${level:-}" ] || continue
    if [ "$level" = WARN ]; then
      warn "$table $what（$d1，$d2）—— 备份之后线上新增的数据，不算失败"
      warnings=$((warnings + 1))
    else
      printf '[restore] 差异：%s %s（%s，%s）\n' "$what" "$table" "$d1" "$d2" >&2
      failures=$((failures + 1))
    fi
  done <<<"$cmp_out"

  if [ "$failures" -gt 0 ]; then
    rm -f "$want" "$got"
    die "恢复演练失败：$failures 张表与备份时的行数清单不一致（上面列了差异的表）"
  fi

  if [ -n "$want_version" ]; then
    [ -n "$got_version" ] || { rm -f "$want" "$got"; die "恢复库里没有 schema_migrations 记录，而清单里有版本 $want_version"; }
    # 字符串比较（迁移文件名形如 00N_xxx.sql，按字典序 = 版本序）
    if [ "$(printf '%s\n%s\n' "$want_version" "$got_version" | LC_ALL=C sort | tail -n 1)" != "$got_version" ]; then
      rm -f "$want" "$got"
      die "恢复演练失败：schema_migrations 版本落后（清单=$want_version 恢复=$got_version）"
    fi
  fi

  log "行数一致：$(wc -l <"$got" | tr -d ' ') 张表（恢复库行数均 ≥ 备份时）"
  [ -n "$want_version" ] && log "迁移版本：清单=$want_version 恢复=$got_version"
  [ "$warnings" = 0 ] || log "有 $warnings 张表多出较多行（备份后线上新增，不算失败）"
  [ "$failures" = 0 ] || die "恢复演练失败：$failures 张表与清单不一致"
  rm -f "$want" "$got"
  return 0
}

cleanup_drill() {
  local db=$1 status=$2
  if ! sql_root -e "DROP DATABASE IF EXISTS \`$db\`" >/dev/null 2>&1; then
    printf '[restore] 失败：无法删除临时库 %s\n' "$db" >&2
    [ "$status" -ne 0 ] || exit 1
  fi
}

drill() {
  local file=${1:?用法: mysql-restore.sh drill <dump.sql.gz> [<counts.tsv>] [--live]}
  shift
  local manifest='' live=0
  while [ $# -gt 0 ]; do
    case "$1" in
      --live) live=1; shift ;;
      *) manifest=$1; shift ;;
    esac
  done
  if [ -z "$manifest" ]; then
    manifest=$(counts_path_for "$file")
  fi

  # 老备份没有清单：按维护者要求**直接失败**并提示 --live（issue 正文说的「退回只检查灌入」
  # 被这条替代，PR 里注明了差异）
  if [ "$live" = 0 ] && [ ! -f "$manifest" ]; then
    die "这份备份没有行数清单（$manifest 不存在），无法与备份时比对。
       #116 之前的旧备份请加 --live：它会退回和**当前线上库**比行数，备份之后有任何写入就必然失败。
       更推荐的做法：用 #116 之后的新备份做演练。"
  fi

  local tmp="fcloud_restore_$(date -u +%Y%m%d_%H%M%S)_${RANDOM}_${RANDOM}"

  log "恢复到临时库 $tmp"
  sql_root -e "CREATE DATABASE \`$tmp\` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci"
  # 只清理由本次演练成功创建的库。
  trap "cleanup_drill '$tmp' \$?" EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  load_into "$file" "$tmp"

  if [ "$live" = 1 ]; then
    warn "--live（旧口径）：接下来与**当前线上库** ${SOURCE_DATABASE:-fcloud} 比行数。
           备份之后线上有任何写入都会导致失败 —— 这只能证明「备份能完整灌入」，不能证明数据对得上。"
    local before after
    before=$(mktemp) && after=$(mktemp)
    counts_of "${SOURCE_DATABASE:-fcloud}" >"$before"
    counts_of "$tmp" >"$after"
    if ! awk -F '\t' '
        NR == FNR { want[$1] = $2; next }
        { got[$1] = $2 }
        END {
          bad = 0
          for (t in want) if (!(t in got) || got[t] != want[t]) { printf "差异：%s 源=%s 恢复=%s\n", t, want[t], (t in got ? got[t] : "(缺表)") > "/dev/stderr"; bad = 1 }
          for (t in got) if (!(t in want)) { printf "差异：%s 源=(缺表) 恢复=%s\n", t, got[t] > "/dev/stderr"; bad = 1 }
          exit bad
        }' "$before" "$after"; then
      rm -f "$before" "$after"
      die "恢复演练失败（--live 口径）：与当前线上库行数不一致（上面列了差异的表）"
    fi
    log "行数一致（--live 口径）：$(wc -l <"$before" | tr -d ' ') 张表"
    rm -f "$before" "$after"
    log "演练通过（--live：仅证明备份能完整灌入；临时库 $tmp 会自动删除）"
    return 0
  fi

  compare_with_counts "$manifest" "$tmp"
  log "演练通过（与备份时的清单比对；临时库 $tmp 会自动删除）"
}

restore_into() {
  local file=$1 db=$2
  [ -n "$db" ] || die "缺少 --into <库名>"
  [ "$db" != "${SOURCE_DATABASE:-fcloud}" ] || die "拒绝直接覆盖源库 $db（先恢复到临时库演练，再手工切）"
  if [ "$(sql_root --batch --skip-column-names -e "SELECT COUNT(*) FROM information_schema.schemata WHERE schema_name = '$db'")" != 0 ]; then
    [ "${ALLOW_OVERWRITE:-0}" = "1" ] || die "库 $db 已存在；确认要覆盖请设 ALLOW_OVERWRITE=1"
  else
    sql_root -e "CREATE DATABASE \`$db\` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci"
  fi
  load_into "$file" "$db"
  log "已恢复到 $db：$(counts_of "$db" | wc -l | tr -d ' ') 张表"
}

download() {
  local key=${1:?用法: mysql-restore.sh download <object-key> [dir]}
  local dir=${2:-$BACKUP_DIR}
  mkdir -p "$dir"
  local aws_base=(aws --endpoint-url "$S3_ENDPOINT" --region "${AWS_DEFAULT_REGION:-us-east-1}")
  log "下载 s3://$S3_BUCKET/$key → $dir/"
  "${aws_base[@]}" s3 cp "s3://$S3_BUCKET/$key" "$dir/$(basename "$key")" --only-show-errors >/dev/null
  printf '%s\n' "$dir/$(basename "$key")"
  # #116：dump 与清单成对，下载 dump 时自动把同一份的清单也拉下来
  case "$key" in
    *.sql.gz)
      local base=${key%.sql.gz} counts_key="$key"
      counts_key="${base}.counts.tsv"
      if "${aws_base[@]}" s3api head-object --bucket "$S3_BUCKET" --key "$counts_key" >/dev/null 2>&1; then
        "${aws_base[@]}" s3 cp "s3://$S3_BUCKET/$counts_key" "$dir/$(basename "$counts_key")" --only-show-errors >/dev/null
        log "同时下载了行数清单 $(basename "$counts_key")"
      else
        warn "s3://$S3_BUCKET/$counts_key 不存在（#116 之前的旧备份）：drill 时需要 --live"
      fi
      ;;
  esac
}

cmd=${1:-}
shift || true
case "$cmd" in
  drill) drill "$@" ;;
  restore)
    file=${1:?用法: mysql-restore.sh restore <dump.sql.gz> --into <db>}
    shift
    into=''
    while [ $# -gt 0 ]; do
      case "$1" in
        --into) into=${2:-}; shift 2 ;;
        *) die "未知参数：$1" ;;
      esac
    done
    restore_into "$file" "$into"
    ;;
  download) download "$@" ;;
  counts) counts "${1:?用法: mysql-restore.sh counts <db>}" ;;
  *)
    printf '用法：%s <drill|restore|download|counts> ...\n' "$0" >&2
    exit 2
    ;;
esac
