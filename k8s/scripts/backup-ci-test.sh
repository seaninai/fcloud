#!/usr/bin/env bash
# MySQL 备份 / 恢复的集成测试（issue #105 第 6 条）。CI 和本机都能跑：
#
#   bash k8s/scripts/backup-ci-test.sh
#
# 全部用真的 docker 容器，不用假货：
#   1. 起 mysql:8.4，应用 db/migrations，塞几行数据
#   2. 在 mysql:8.4 里以应用用户跑 mysql-backup.sh dump  → 文件落地到本机目录
#      → 断言 dump 里没有 CREATE DATABASE / USE（否则无法恢复到别的库名）、里面有 INSERT
#   3. mysql-restore.sh drill：恢复到临时库、逐表比对精确行数、自动删临时库
#   4. 反向验证：把备份里的 users 插入删掉再 drill → **必须失败**（防「永远绿灯」的假测试）
#   5. prune-names 的「保留 7 份」
#   6. 两个 MinIO 容器：真实上传、7/30 份轮转、异地下载并恢复，以及异地失败后本地可读
#
# 本次创建的容器、网络与临时文件在退出时清理。
set -euo pipefail
export MSYS_NO_PATHCONV=1          # Git Bash 下别把容器内路径 /scripts 改写成 D:/scripts

test_name="fcloud-backup-ci-$$"
name_mysql="$test_name-mysql"
name_net="$test_name-net"
name_local="$test_name-local"
name_offsite="$test_name-offsite"
name_aws="$test_name-aws"
aws_volume="$test_name-aws-cli"
image=mysql:8.4
minio_image=ghcr.io/coollabsio/minio:RELEASE.2025-04-22T22-12-26Z@sha256:a4938f37f1be1841b8e7b627ad0207b265345fd0d063e42d7410c78af0e63e68
aws_image=amazon/aws-cli:2.22.35
# 只在这个临时容器里用，不是任何线上凭据
root_pw=root-local-test
app_pw=app-local-test

dir=$(cd "$(dirname "$0")/../.." && pwd)
# 容器用和调用方（CI 的 runner / 本机开发者）一样的 uid:gid 跑：
# mysql:8.4 的默认用户是 mysql(999)，dump 脚本又用 umask 077 建文件，
# 容器写出来的备份在宿主机上就是 0600、runner 读不了（CI 上表现为 gzip: Permission denied）。
# 线上不受影响：CronJob 的两个容器都显式 runAsUser 1000，且写的是 Pod 内的 emptyDir。
run_user="$(id -u):$(id -g)"
log() { printf '[backup-ci] %s\n' "$*"; }
fail() { printf '[backup-ci] 失败：%s\n' "$*" >&2; exit 1; }

# 临时目录放在仓库内的 .tmp/（已进 .gitignore）：在 Windows 的 Git Bash 里
# `mktemp -d` 给出的是 /tmp/...（不是 Docker 能挂的 Windows 绝对路径），
# 放仓库里则两边都能挂。CI（Linux）同样适用。
mkdir -p "$dir/.tmp"
dump_dir=''
bad_dir=''
no_counts_dir=''
s3_dir=''
cleanup() {
  docker rm -fv "$name_mysql" "$name_local" "$name_offsite" "$name_aws" >/dev/null 2>&1 || true
  docker network rm "$name_net" >/dev/null 2>&1 || true
  docker volume rm "$aws_volume" >/dev/null 2>&1 || true
  [ -n "$dump_dir" ] && rm -rf "$dump_dir"
  [ -n "$bad_dir" ] && rm -rf "$bad_dir"
  [ -n "$no_counts_dir" ] && rm -rf "$no_counts_dir"
  [ -n "$s3_dir" ] && rm -rf "$s3_dir"
  return 0
}
trap cleanup EXIT

mysql_root() {
  docker exec -i -e MYSQL_PWD="$root_pw" "$name_mysql" \
    mysql -h 127.0.0.1 -u root --default-character-set=utf8mb4 "$@"
}

log "起 MySQL（$image）"
docker network create "$name_net" >/dev/null
docker run -d --name "$name_mysql" --network "$name_net" \
  -e MYSQL_ROOT_PASSWORD="$root_pw" -e MYSQL_DATABASE=fcloud \
  -v "$dir/db/migrations:/docker-entrypoint-initdb.d:ro" \
  "$image" >/dev/null

log "等 MySQL 就绪、迁移跑完"
tables=0
for _ in $(seq 1 90); do
  tables=$(mysql_root --batch --skip-column-names -e \
    "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = 'fcloud'" 2>/dev/null || echo 0)
  [ "$tables" -ge 8 ] && break
  sleep 2
done
[ "$tables" -ge 8 ] || fail "迁移没跑起来（fcloud 库里只有 $tables 张表）"
log "迁移完成：$tables 张表"

log "塞数据（让行数比对有意义）"
mysql_root fcloud <<'SQL'
INSERT INTO users (email, password_hash) VALUES ('a@example.test', 'x'), ('b@example.test', 'y');
INSERT INTO invite_codes (code, max_uses, used_count) VALUES ('INV-1', 5, 2), ('INV-2', 1, 1);
INSERT INTO conversations (id, user_id, title, incognito) VALUES ('conv-0001', 1, '第一个会话', 0), ('conv-0002', 2, '无痕会话', 1);
INSERT INTO tasks (id, conversation_id, user_id, type, prompt, status) VALUES ('task-0001', 'conv-0001', 1, 'site', '做一个网站', 'done'), ('task-0002', 'conv-0001', 1, 'docx', '写个文档', 'queued');
INSERT INTO messages (conversation_id, role, content) VALUES ('conv-0001', 'user', JSON_OBJECT('type', 'text', 'text', '你好')), ('conv-0001', 'assistant', JSON_OBJECT('type', 'text', 'text', '你好呀'));
INSERT INTO artifacts (task_id, kind, bucket, object_key, size) VALUES ('task-0001', 'site', 'sites', 'task-0001/index.html', 100);
INSERT INTO schema_migrations (name) VALUES ('001_init.sql'), ('002_tasks_attempt_default.sql');
SQL

log "1/6 dump（mysql:8.4，应用用户 fcloud —— 线上就是这个用户）"
mysql_root -e "CREATE USER IF NOT EXISTS 'fcloud'@'%' IDENTIFIED BY '$app_pw';
               GRANT ALL PRIVILEGES ON \`fcloud\`.* TO 'fcloud'@'%';
               FLUSH PRIVILEGES;"
dump_dir=$(mktemp -d "$dir/.tmp/dump.XXXXXX")
backup_out=$(docker run --rm --network "$name_net" --user "$run_user" \
  -v "$dir/k8s/scripts:/scripts:ro" -v "$dump_dir:/out" \
  -e HOME=/tmp \
  -e MYSQL_HOST="$name_mysql" -e MYSQL_PORT=3306 -e MYSQL_USER=fcloud -e MYSQL_DATABASE=fcloud \
  -e MYSQL_PASSWORD="$app_pw" -e BACKUP_DIR=/out \
  --entrypoint bash "$image" -c 'bash /scripts/mysql-backup.sh dump')
printf '%s\n' "$backup_out"
printf '%s\n' "$backup_out" | grep -q '^BACKUP_FILE=' || fail "备份没有输出 BACKUP_FILE"
# #116：dump 必须同时产出 counts 清单
printf '%s\n' "$backup_out" | grep -q '^COUNTS_FILE=' || fail "备份没有输出 COUNTS_FILE（#116 的清单没生成）"
# 断言没有把密码打进日志
if printf '%s\n' "$backup_out" | grep -q "$app_pw"; then fail "日志里出现了密码"; fi
local_dump=$(find "$dump_dir" -maxdepth 1 -name '*.sql.gz' | head -1)
[ -n "$local_dump" ] || fail "没有生成备份文件"
local_counts="${local_dump%.sql.gz}.counts.tsv"
[ -f "$local_counts" ] || fail "没有生成行数清单（$local_counts）"
printf '%s\n' '--- 行数清单 ---'
cat "$local_counts"
grep -q $'^users\t2' "$local_counts" || fail "清单里 users 的计数不是 2：$(grep '^users' "$local_counts")"
grep -q $'^schema_migrations_max\t002_tasks_attempt_default.sql' "$local_counts" \
  || fail "清单里 schema_migrations_max 不对：$(grep '^schema_migrations_max' "$local_counts")"

log "2/6 检查 dump 可移植（能恢复到任意库名）"
gzip -t "$local_dump" || fail "备份文件 gzip 校验失败"
if gzip -dc "$local_dump" | grep -q '^CREATE DATABASE'; then
  fail "dump 里含 CREATE DATABASE —— 无法恢复到别的库名（不能用 --databases）"
fi
if gzip -dc "$local_dump" | grep -q '^USE '; then
  fail "dump 里含 USE 语句 —— 无法恢复到别的库名"
fi
gzip -dc "$local_dump" | grep -q 'INSERT INTO `users`' || fail "dump 里没有数据（只有表结构）"
log "可移植，大小 $(wc -c <"$local_dump" | tr -d ' ') 字节"

log "3/6 恢复演练：恢复到临时库 + 与备份时的行数清单比对（#116）"
set +e
drill_out=$(docker run --rm --network "$name_net" --user "$run_user" \
  -v "$dir/k8s/scripts:/scripts:ro" -v "$dump_dir:/dump:ro" \
  -e HOME=/tmp \
  -e MYSQL_HOST="$name_mysql" -e MYSQL_PORT=3306 -e MYSQL_USER=root -e MYSQL_PASSWORD="$root_pw" \
  --entrypoint bash "$image" -c "bash /scripts/mysql-restore.sh drill /dump/$(basename "$local_dump")" 2>&1)
drill_rc=$?
set -e
printf '%s\n' "$drill_out"
[ "$drill_rc" = 0 ] || fail "演练失败（退出码 $drill_rc）"
printf '%s\n' "$drill_out" | grep -q '行数一致' || fail "演练没有比对行数"
printf '%s\n' "$drill_out" | grep -q '演练通过' || fail "演练没有报通过"
leftover=$(mysql_root --batch --skip-column-names -e \
  "SELECT COUNT(*) FROM information_schema.schemata WHERE schema_name LIKE 'fcloud\\_restore%'")
[ "$leftover" = 0 ] || fail "演练结束后临时库没删掉（剩 $leftover 个）"
log "演练通过，临时库已清理"

log "4/6 #116 的关键用例：备份之后线上再写入，演练仍然必须通过"
# 这一步就是线上真实踩到的场景（04:08 的备份、之后又写了数据）。
# 先往源库插新行（users / messages / schema_migrations 各加一条），再拿同一份备份演练。
# 按 #116 的判据（恢复库行数 >= 清单）应当通过；旧口径（和线上库比）会在这里失败。
mysql_root fcloud <<'SQL'
INSERT INTO users (email, password_hash) VALUES ('c@example.test', 'z');
INSERT INTO messages (conversation_id, role, content) VALUES ('conv-0001', 'user', JSON_OBJECT('type', 'text', 'text', '备份之后新写的一条'));
SQL
now_users=$(mysql_root --batch --skip-column-names -e 'SELECT COUNT(*) FROM fcloud.users')
[ "$now_users" -gt 2 ] || fail "源库写入没生效（users=$now_users）" || true
log "源库已写入新行（users=$now_users），现在用同一份备份演练"
set +e
after_write_out=$(docker run --rm --network "$name_net" --user "$run_user" \
  -v "$dir/k8s/scripts:/scripts:ro" -v "$dump_dir:/dump:ro" \
  -e HOME=/tmp \
  -e MYSQL_HOST="$name_mysql" -e MYSQL_PORT=3306 -e MYSQL_USER=root -e MYSQL_PASSWORD="$root_pw" \
  --entrypoint bash "$image" -c "bash /scripts/mysql-restore.sh drill /dump/$(basename "$local_dump")" 2>&1)
after_rc=$?
set -e
printf '%s\n' "$after_write_out"
[ "$after_rc" = 0 ] || fail "备份后有写入时演练失败了（退出码 $after_rc）—— #116 的判据没生效"
printf '%s\n' "$after_write_out" | grep -q '演练通过' || fail "备份后有写入时演练没有报通过"
# 反向对照：用 --live（旧口径）跑一次，必须失败 —— 证明"旧口径在这个场景下确实是坏的"
set +e
live_out=$(docker run --rm --network "$name_net" --user "$run_user" \
  -v "$dir/k8s/scripts:/scripts:ro" -v "$dump_dir:/dump:ro" \
  -e HOME=/tmp \
  -e MYSQL_HOST="$name_mysql" -e MYSQL_PORT=3306 -e MYSQL_USER=root -e MYSQL_PASSWORD="$root_pw" \
  -e SOURCE_DATABASE=fcloud \
  --entrypoint bash "$image" -c "bash /scripts/mysql-restore.sh drill /dump/$(basename "$local_dump") --live" 2>&1)
live_rc=$?
set -e
printf '%s\n' "$live_out" | tail -4
[ "$live_rc" != 0 ] || fail "--live 在「备份后有写入」时居然通过了（说明这个对照失效）"
printf '%s\n' "$live_out" | grep -q '备份之后线上有任何写入都会导致失败' || fail "--live 没有打出风险提示"
log "#116 用例通过：备份后写入 → 清单口径通过 / --live 口径失败"

log "4b/6 旧备份（没有 counts 清单）必须直接失败并提示 --live"
no_counts_dir=$(mktemp -d "$dir/.tmp/nocounts.XXXXXX")
cp "$local_dump" "$no_counts_dir/old.sql.gz"   # 只放 dump，不放 counts
set +e
docker run --rm --network "$name_net" --user "$run_user" \
  -v "$dir/k8s/scripts:/scripts:ro" -v "$no_counts_dir:/dump:ro" \
  -e HOME=/tmp \
  -e MYSQL_HOST="$name_mysql" -e MYSQL_PORT=3306 -e MYSQL_USER=root -e MYSQL_PASSWORD="$root_pw" \
  --entrypoint bash "$image" -c 'bash /scripts/mysql-restore.sh drill /dump/old.sql.gz' \
  >"$no_counts_dir/out.txt" 2>&1
no_counts_rc=$?
set -e
cat "$no_counts_dir/out.txt"
[ "$no_counts_rc" != 0 ] || fail "没有 counts 的旧备份居然演练通过了（应该直接失败并要求 --live）"
grep -q '没有行数清单' "$no_counts_dir/out.txt" || fail "失败信息没说是缺清单"
grep -q -- '--live' "$no_counts_dir/out.txt" || fail "失败信息没有提示加 --live"
# 失败时也不能留下临时库
leftover=$(mysql_root --batch --skip-column-names -e \
  "SELECT COUNT(*) FROM information_schema.schemata WHERE schema_name LIKE 'fcloud\\_restore%'")
[ "$leftover" = 0 ] || fail "旧备份失败后临时库没删掉（剩 $leftover 个）"
log "旧备份用例通过：直接失败 + 提示 --live + 临时库已清理"

log "5/6 反向验证：数据对不上时演练必须失败"
bad_dir=$(mktemp -d "$dir/.tmp/bad.XXXXXX")
gzip -dc "$local_dump" >"$bad_dir/bad.sql"
# 删掉一行 users：恢复库的 users 会比源库少，演练必须报失败
awk '/^INSERT INTO `users`/ { skipped = 1; next } { print } END { exit !skipped }' \
  "$bad_dir/bad.sql" >"$bad_dir/bad-reduced.sql" || fail "备份里找不到 users 的 INSERT，反向测试做不了"
gzip -c "$bad_dir/bad-reduced.sql" >"$bad_dir/bad.sql.gz"
# 反向用例要带上**原样的** counts（备份时的清单没变，是恢复出来的数据少了 → 必须失败）
cp "$local_counts" "$bad_dir/bad.counts.tsv"
set +e
docker run --rm --network "$name_net" --user "$run_user" \
  -v "$dir/k8s/scripts:/scripts:ro" -v "$bad_dir:/dump:ro" \
  -e HOME=/tmp \
  -e MYSQL_HOST="$name_mysql" -e MYSQL_PORT=3306 -e MYSQL_USER=root -e MYSQL_PASSWORD="$root_pw" \
  --entrypoint bash "$image" -c 'bash /scripts/mysql-restore.sh drill /dump/bad.sql.gz' \
  >"$bad_dir/out.txt" 2>&1
bad_rc=$?
set -e
tail -5 "$bad_dir/out.txt"
[ "$bad_rc" != 0 ] || fail "行数不一致时演练居然通过了（测试无效）"
grep -q '演练失败' "$bad_dir/out.txt" || fail "失败信息里没有「演练失败」"
grep -q '差异' "$bad_dir/out.txt" || fail "没有列出差异的表"
log "反向验证通过（退出码 $bad_rc，列出了差异表）"

log "6/6 保留 7 份：prune-names（#116 起按基名成对，dump + counts 一起删）"
keys=$(for i in $(seq 1 9); do printf 'backups/mysql/mysql-2026010%sT190000Z.sql.gz\n' "$i"; done)
deleted=$(printf '%s\n' "$keys" | KEEP=7 bash "$dir/k8s/scripts/mysql-backup.sh" prune-names)
count=$(printf '%s\n' "$deleted" | grep -c 'sql.gz' || true)
[ "$count" = 2 ] || fail "9 份应删 2 份，实际 $count 份：$deleted"
printf '%s\n' "$deleted" | grep -q '20260101T' || fail "应删最旧的第一份"
printf '%s\n' "$deleted" | grep -q '20260102T' || fail "应删最旧的第二份"
if printf '%s\n' "$deleted" | grep -q '20260109T'; then fail "最新的那份被删了"; fi

# #116 的关键：成对的 dump + counts 必须一起删，而且不能被算成 2 份备份
paired=$(for i in $(seq 1 9); do
  printf 'backups/mysql/mysql-2026010%sT190000Z.sql.gz\n' "$i"
  printf 'backups/mysql/mysql-2026010%sT190000Z.counts.tsv\n' "$i"
done)
paired_deleted=$(printf '%s\n' "$paired" | KEEP=7 bash "$dir/k8s/scripts/mysql-backup.sh" prune-names)
paired_count=$(printf '%s\n' "$paired_deleted" | grep -c '' || true)
[ "$paired_count" = 4 ] || fail "9 份成对备份（18 个对象）应删 4 个对象（2 份 × 2），实际删了 $paired_count 个：$paired_deleted"
printf '%s\n' "$paired_deleted" | grep -q '20260101T.*sql\.gz' || fail "最旧那份的 dump 没被删"
printf '%s\n' "$paired_deleted" | grep -q '20260101T.*counts\.tsv' || fail "最旧那份的 counts 没被删（会留下孤儿清单）"
printf '%s\n' "$paired_deleted" | grep -q '20260102T.*counts\.tsv' || fail "第二旧那份的 counts 没被删"
if printf '%s\n' "$paired_deleted" | grep -q '20260109T'; then fail "最新那份被删了"; fi
if printf '%s\n' "$paired_deleted" | grep -q '20260108T'; then fail "第 8 份不该被删（只留 7 份，删 2 份）"; fi

# 混进非备份对象：不能被算进备份数、更不能被删
mixed=$(printf '%s\n' "$paired"; printf 'backups/mysql/README.txt\n')
mixed_deleted=$(printf '%s\n' "$mixed" | KEEP=7 bash "$dir/k8s/scripts/mysql-backup.sh" prune-names)
mixed_count=$(printf '%s\n' "$mixed_deleted" | grep -c '' || true)
[ "$mixed_count" = 4 ] || fail "混入非备份对象后统计错了（删了 $mixed_count 个对象）"
if printf '%s\n' "$mixed_deleted" | grep -q 'README.txt'; then fail "非备份对象被删了"; fi
# KEEP 非法值要拒绝
if printf '%s\n' "$keys" | KEEP=0 bash "$dir/k8s/scripts/mysql-backup.sh" prune-names >/dev/null 2>&1; then
  fail "KEEP=0 没有被拒绝（会把最新一份删掉）"
fi
log "prune-names 正确（成对删除、基名计数）"

log "启动两个 MinIO 实例（本机与异地独立凭据）"
s3_dir=$(mktemp -d "$dir/.tmp/backup-s3.XXXXXX")
local_endpoint="http://$name_local:9000"
offsite_endpoint="http://$name_offsite:9000"
local_bucket=src
offsite_bucket=offsite
offsite_region=eu-west-1
prefix=backups/mysql
local_key=backup-ci-local
offsite_key=backup-ci-offsite
local_secret=backup-ci-local-only
offsite_secret=backup-ci-offsite-only

start_minio() {
  docker run -d --name "$1" --network "$name_net" \
    -e MINIO_ROOT_USER="$2" -e MINIO_ROOT_PASSWORD="$3" -e MINIO_SITE_REGION="$4" \
    "$minio_image" server /data >/dev/null
}
start_minio "$name_local" "$local_key" "$local_secret" us-east-1
start_minio "$name_offsite" "$offsite_key" "$offsite_secret" "$offsite_region"
# Docker 用 CLI 镜像中的目录初始化卷。演练容器只读挂载它，同时拥有 aws 和 mysql。
docker run -d --name "$name_aws" --network "$name_net" --user "$run_user" \
  -v "$dir/k8s/scripts:/scripts:ro" -v "$dump_dir:/dump:ro" -v "$s3_dir:/fixtures" \
  -v "$aws_volume:/usr/local/aws-cli" \
  -e HOME=/tmp -e AWS_MAX_ATTEMPTS=1 -e AWS_EC2_METADATA_DISABLED=true \
  --entrypoint sleep "$aws_image" infinity >/dev/null

test_s3() {
  local endpoint=$1 access_key=$2 secret_key=$3 region=$4
  shift 4
  docker exec -e AWS_ACCESS_KEY_ID="$access_key" -e AWS_SECRET_ACCESS_KEY="$secret_key" \
    "$name_aws" aws --endpoint-url "$endpoint" --region "$region" "$@"
}
local_s3() { test_s3 "$local_endpoint" "$local_key" "$local_secret" us-east-1 "$@"; }
offsite_s3() { test_s3 "$offsite_endpoint" "$offsite_key" "$offsite_secret" "$offsite_region" "$@"; }
wait_bucket() {
  local client=$1 bucket=$2
  for _ in $(seq 1 30); do
    if "$client" s3 mb "s3://$bucket" >/dev/null 2>&1; then return; fi
    sleep 1
  done
  fail "MinIO 启动或建桶失败（$bucket）"
}
wait_bucket local_s3 "$local_bucket"
wait_bucket offsite_s3 "$offsite_bucket"

ship_backup() {
  local backup_dir=$1
  shift
  docker exec -e BACKUP_DIR="$backup_dir" \
    -e S3_ENDPOINT="$local_endpoint" -e S3_BUCKET="$local_bucket" \
    -e AWS_ACCESS_KEY_ID="$local_key" -e AWS_SECRET_ACCESS_KEY="$local_secret" \
    "$@" "$name_aws" bash /scripts/mysql-backup.sh ship
}
offsite_env=(
  -e OFFSITE_S3_ENDPOINT="$offsite_endpoint"
  -e OFFSITE_S3_REGION="$offsite_region"
  -e OFFSITE_S3_ACCESS_KEY="$offsite_key"
  -e OFFSITE_S3_SECRET_KEY="$offsite_secret"
)
dump_name=$(basename "$local_dump")

log "缺失或不完整的异地配置跳过上传，本机备份成功"
skip_out=$(ship_backup /dump)
printf '%s\n' "$skip_out" | grep -q '跳过' || fail "缺少异地配置时没有说明跳过"
skip_out=$(ship_backup /dump -e OFFSITE_S3_BUCKET="$offsite_bucket" \
  -e OFFSITE_S3_ENDPOINT="$offsite_endpoint" -e OFFSITE_S3_ACCESS_KEY="$offsite_key" \
  -e OFFSITE_S3_SECRET_KEY=)
printf '%s\n' "$skip_out" | grep -q '跳过' || fail "异地密钥为空时没有说明跳过"
offsite_objects=$(offsite_s3 s3api list-objects-v2 --bucket "$offsite_bucket" \
  --max-keys 1 --no-paginate --query 'length(Contents || `[]`)' --output text)
[ "$offsite_objects" = 0 ] || fail "配置缺失时异地桶中出现对象"

log "上传同一份备份并执行真实 7/30 份轮转"
mkdir -p "$s3_dir/seed" "$s3_dir/drill-tmp" "$s3_dir/new-backup"
for i in $(seq 0 30); do
  printf -v base 'mysql-20200101T1900%02dZ' "$i"
  printf 'fixture\n' >"$s3_dir/seed/$base.sql.gz"
  printf 'fixture\n' >"$s3_dir/seed/$base.counts.tsv"
done
printf 'unrelated\n' >"$s3_dir/seed/note.sql.gz"
local_s3 s3 cp /fixtures/seed/ "s3://$local_bucket/$prefix/" --recursive --only-show-errors \
  --exclude 'note.sql.gz'
offsite_s3 s3 cp /fixtures/seed/ "s3://$offsite_bucket/$prefix/" --recursive --only-show-errors
# 较新的孤立 dump 和清单都不是可恢复的备份，也不能挤掉一对完整备份。
printf 'incomplete\n' >"$s3_dir/mysql-20980101T190000Z.sql.gz"
offsite_s3 s3 cp /fixtures/mysql-20980101T190000Z.sql.gz \
  "s3://$offsite_bucket/$prefix/mysql-20980101T190000Z.sql.gz" --only-show-errors
offsite_s3 s3 cp /fixtures/mysql-20980101T190000Z.sql.gz \
  "s3://$offsite_bucket/$prefix/mysql-20980102T190000Z.counts.tsv" --only-show-errors
ship_backup /dump "${offsite_env[@]}" -e OFFSITE_S3_BUCKET="$offsite_bucket"

assert_rotation() {
  local client=$1 bucket=$2 retained=$3 oldest_fixture=$4 suffix expected names
  # 核对两个对象集合，不只核对总数。无关或孤立对象可以单独断言。
  for suffix in sql.gz counts.tsv; do
    expected=$(
      for i in $(seq "$oldest_fixture" 30); do printf 'mysql-20200101T1900%02dZ.%s\n' "$i" "$suffix"; done
      printf '%s.%s\n' "${dump_name%.sql.gz}" "$suffix"
    )
    names=$("$client" s3 ls "s3://$bucket/$prefix/" | awk -v suffix="$suffix" '
      $4 ~ /^mysql-[0-9]+T[0-9]+Z[.]/ && $4 !~ /^mysql-2098/ &&
      substr($4, length($4) - length(suffix) + 1) == suffix { print $4 }
    ' | LC_ALL=C sort)
    [ "$names" = "$expected" ] || fail "$bucket 未保留最近 $retained 份的全部 $suffix"
  done
}
assert_rotation local_s3 "$local_bucket" 7 25
assert_rotation offsite_s3 "$offsite_bucket" 30 2
offsite_s3 s3api head-object --bucket "$offsite_bucket" --key "$prefix/note.sql.gz" >/dev/null

log "从异地下载最新完整备份并逐表核对"
for file in "$local_dump" "$local_counts"; do
  name=$(basename "$file")
  offsite_s3 s3 cp "s3://$offsite_bucket/$prefix/$name" "/fixtures/$name" --only-show-errors
  cmp "$file" "$s3_dir/$name" || fail "异地 $name 与本地生成的文件不同"
done
offsite_drill=$(docker run --rm --network "$name_net" --user "$run_user" \
  -v "$dir/k8s/scripts:/scripts:ro" -v "$s3_dir/drill-tmp:/drill-tmp" \
  -v "$aws_volume:/usr/local/aws-cli:ro" -e TMPDIR=/drill-tmp \
  "${offsite_env[@]}" -e OFFSITE_S3_BUCKET="$offsite_bucket" \
  -e HOME=/tmp -e MYSQL_HOST="$name_mysql" -e MYSQL_USER=root -e MYSQL_PASSWORD="$root_pw" \
  --entrypoint bash "$image" -c \
  'PATH="/usr/local/aws-cli/v2/current/bin:$PATH" bash /scripts/mysql-offsite-restore.sh' 2>&1) \
  || fail "异地恢复失败：$offsite_drill"
printf '%s\n' "$offsite_drill"
printf '%s\n' "$offsite_drill" | grep -Fq "已下载完整异地备份 ${dump_name%.sql.gz}" \
  || fail "没有选中最新完整的 dump 与 counts"
printf '%s\n' "$offsite_drill" | grep -Fq "行数一致：$tables 张表" || fail "异地演练未核对全部表"
printf '%s\n' "$offsite_drill" | grep -q '演练通过' || fail "异地演练没有通过"
leftover=$(mysql_root --batch --skip-column-names -e \
  "SELECT COUNT(*) FROM information_schema.schemata WHERE schema_name LIKE 'fcloud\\_restore%'")
[ "$leftover" = 0 ] || fail "异地演练结束后临时库没删掉（剩 $leftover 个）"
[ -z "$(ls -A "$s3_dir/drill-tmp")" ] || fail "异地演练结束后临时文件没删掉"

log "异地上传失败必须返回非零，且本机新备份仍可下载"
failed_base=mysql-20990101T190000Z
cp "$local_dump" "$s3_dir/new-backup/$failed_base.sql.gz"
cp "$local_counts" "$s3_dir/new-backup/$failed_base.counts.tsv"
if ship_backup /fixtures/new-backup "${offsite_env[@]}" -e OFFSITE_S3_BUCKET=missing-offsite \
  >"$s3_dir/failed-ship.log" 2>&1; then
  fail "配置完整但异地桶不存在时 ship 居然成功"
fi
grep -q '本机' "$s3_dir/failed-ship.log" || fail "异地失败日志未说明本机副本状态"
grep -q 'NoSuchBucket' "$s3_dir/failed-ship.log" || fail "异地失败日志缺少服务端错误摘要"
for suffix in sql.gz counts.tsv; do
  local_s3 s3 cp "s3://$local_bucket/$prefix/$failed_base.$suffix" \
    "/fixtures/$failed_base.$suffix" --only-show-errors
  cmp "$s3_dir/new-backup/$failed_base.$suffix" "$s3_dir/$failed_base.$suffix" \
    || fail "异地失败后本机对象内容不一致（$suffix）"
done
log "异地上传、轮转、恢复与失败保护均通过"

log "验证异地错误摘要不会回显凭据"
mkdir -p "$s3_dir/mock-bin"
cat >"$s3_dir/mock-bin/aws" <<'SH'
#!/usr/bin/env bash
printf 'An error occurred (AccessDenied) when calling the PutObject operation: %s %s\n' \
  "$AWS_ACCESS_KEY_ID" "$AWS_SECRET_ACCESS_KEY" >&2
exit 42
SH
chmod +x "$s3_dir/mock-bin/aws"
sanitize_rc=0
sanitize_out=$(docker exec "${offsite_env[@]}" -e OFFSITE_S3_BUCKET="$offsite_bucket" \
  "$name_aws" bash -c 'PATH="/fixtures/mock-bin:$PATH"; source /scripts/mysql-offsite.sh; offsite_aws s3api put-object' 2>&1) \
  || sanitize_rc=$?
[ "$sanitize_rc" = 42 ] || fail "AWS 包装没有保留失败退出码"
printf '%s\n' "$sanitize_out" | grep -q 'AccessDenied' || fail "缺少 AccessDenied 错误摘要"
if printf '%s\n' "$sanitize_out" | grep -Fq -e "$offsite_key" -e "$offsite_secret"; then
  fail "AWS 错误摘要泄露凭据"
fi

weekly_download() {
  docker exec -e BACKUP_DIR=/fixtures/weekly -e S3_ENDPOINT="$local_endpoint" -e S3_BUCKET="$local_bucket" \
    -e AWS_ACCESS_KEY_ID="$local_key" -e AWS_SECRET_ACCESS_KEY="$local_secret" \
    "$@" "$name_aws" bash /scripts/mysql-backup-drill.sh download
}
weekly_drill() {
  docker run --rm --network "$name_net" --user "$run_user" \
    -v "$dir/k8s/scripts:/scripts:ro" -v "$s3_dir/weekly:/backup" \
    -e BACKUP_DIR=/backup -e HOME=/tmp -e MYSQL_HOST="$name_mysql" -e MYSQL_USER=root -e MYSQL_PASSWORD="$root_pw" \
    --entrypoint bash "$image" /scripts/mysql-backup-drill.sh drill
}

log "验证沙箱等待条件"
(
  cd "$dir"
  node --input-type=module <<'JS'
import assert from 'node:assert/strict';
import { hasActiveSandboxPods, podListPath, waitForIdle } from './k8s/scripts/wait-for-sandbox.mjs';

const query = new URL(podListPath(), 'https://kubernetes.example');
assert.equal(query.pathname, '/api/v1/namespaces/fcloud-sandbox/pods');
assert.equal(query.searchParams.get('labelSelector'), 'fcloud.task');
for (const phase of ['Succeeded', 'Failed']) {
  assert.ok(query.searchParams.get('fieldSelector')?.includes(`status.phase!=${phase}`));
}
assert.equal(query.searchParams.get('limit'), '1');

let time = 0;
const limits = [];
const options = {
  now: () => time,
  sleep: async (ms) => { time += ms; },
  timeoutMs: 30,
  pollMs: 12,
};
assert.equal(await waitForIdle({ ...options, hasActivePods: async () => false }), 'idle');
assert.equal(time, 0);
assert.equal(await waitForIdle({ ...options, hasActivePods: async () => time === 0 }), 'idle');
assert.equal(time, 12);
time = 0;
assert.equal(await waitForIdle({
  ...options,
  hasActivePods: async ({ timeoutMs }) => { limits.push(timeoutMs); return true; },
}), 'busy-timeout');
assert.equal(time, 30);
assert.deepEqual(limits, [30, 18, 6]);
await assert.rejects(waitForIdle({
  ...options,
  hasActivePods: async () => { throw new Error('test API failure'); },
}), /test API failure/);
let pages = 0;
assert.equal(await hasActiveSandboxPods({
  now: () => 0,
  timeoutMs: 30,
  listPage: async ({ path }) => {
    pages += 1;
    if (pages === 1) return { kind: 'PodList', items: [], metadata: { continue: 'fixture-token' } };
    assert.equal(new URL(path, 'https://kubernetes.example').searchParams.get('continue'), 'fixture-token');
    return { kind: 'PodList', items: [{}], metadata: {} };
  },
}), true);
assert.equal(pages, 2);
await assert.rejects(hasActiveSandboxPods({
  now: () => 0,
  timeoutMs: 30,
  listPage: async () => ({ items: [] }),
}));
time = 0;
assert.equal(await waitForIdle({
  ...options,
  hasActivePods: async () => { time = 30; return false; },
}), 'busy-timeout');
JS
)

log "沙箱忙到期时不下载或恢复"
mkdir -p "$s3_dir/weekly"
touch "$s3_dir/weekly/skip-drill"
weekly_download
weekly_drill
[ ! -e "$s3_dir/weekly/local" ] || fail "跳过标记存在时仍下载了备份"
rm -f -- "$s3_dir/weekly/skip-drill"

log "每周演练：本机与异地备份各恢复一次"
local_s3 s3 cp "/fixtures/$failed_base.sql.gz" "s3://$local_bucket/$prefix/mysql-20991231T190000Z.sql.gz" --only-show-errors
weekly_download "${offsite_env[@]}" -e OFFSITE_S3_BUCKET="$offsite_bucket"
cmp "$s3_dir/weekly/local/$failed_base.counts.tsv" "$local_counts" || fail "每周演练未选中本机最新完整备份"
weekly_out=$(weekly_drill 2>&1) || fail "每周演练失败：$weekly_out"
printf '%s\n' "$weekly_out"
[ "$(printf '%s\n' "$weekly_out" | grep -Fc "行数一致：$tables 张表")" = 2 ] || fail "每周演练没有核对两份备份"
[ -z "$(ls -A "$s3_dir/weekly")" ] || fail "成功后没有清理演练下载目录"

log "每周演练：故意改坏异地 counts 后必须失败"
cp "$local_counts" "$s3_dir/broken.counts.tsv"
sed -i $'s/^users\t.*/users\t9999/' "$s3_dir/broken.counts.tsv"
offsite_s3 s3 cp /fixtures/broken.counts.tsv "s3://$offsite_bucket/$prefix/${dump_name%.sql.gz}.counts.tsv" --only-show-errors
weekly_download "${offsite_env[@]}" -e OFFSITE_S3_BUCKET="$offsite_bucket"
if weekly_out=$(weekly_drill 2>&1); then fail "行数错误时每周演练居然通过"; fi
printf '%s\n' "$weekly_out"
printf '%s\n' "$weekly_out" | grep -q '少行 users' || fail "每周演练未报告异地行数差异"
leftover=$(mysql_root --batch --skip-column-names -e \
  "SELECT COUNT(*) FROM information_schema.schemata WHERE schema_name LIKE 'fcloud\\_restore%'")
[ "$leftover" = 0 ] || fail "每周演练没有清理全部临时库"
[ -z "$(ls -A "$s3_dir/weekly")" ] || fail "失败后没有清理演练下载目录"

log "每周演练：非数字 counts 必须失败"
sed $'s/^users\t.*/users\tinvalid/' "$local_counts" >"$s3_dir/broken.counts.tsv"
offsite_s3 s3 cp /fixtures/broken.counts.tsv "s3://$offsite_bucket/$prefix/${dump_name%.sql.gz}.counts.tsv" --only-show-errors
weekly_download "${offsite_env[@]}" -e OFFSITE_S3_BUCKET="$offsite_bucket"
if weekly_out=$(weekly_drill 2>&1); then fail "非数字行数居然通过"; fi
printf '%s\n' "$weekly_out" | grep -q '行数清单' || fail "没有报告无效的行数清单"

log "每周演练：异地下载失败后仍核对本机，最终失败"
weekly_download "${offsite_env[@]}" -e OFFSITE_S3_BUCKET=missing-offsite
if weekly_out=$(weekly_drill 2>&1); then fail "异地下载失败时每周演练居然通过"; fi
printf '%s\n' "$weekly_out" | grep -q '本机备份演练通过' || fail "异地下载失败后跳过了本机核对"
[ -z "$(ls -A "$s3_dir/weekly")" ] || fail "下载失败后没有清理演练工作目录"

log "缺少异地配置时每周演练仍核对本机备份"
weekly_download
weekly_out=$(weekly_drill 2>&1) || fail "仅本机的每周演练失败：$weekly_out"
[ "$(printf '%s\n' "$weekly_out" | grep -Fc "行数一致：$tables 张表")" = 1 ] || fail "仅本机演练应恰好核对一份"
leftover=$(mysql_root --batch --skip-column-names -e \
  "SELECT COUNT(*) FROM information_schema.schemata WHERE schema_name LIKE 'fcloud\\_restore%'")
[ "$leftover" = 0 ] || fail "每周演练结束后仍有临时库"

log "全部通过"
