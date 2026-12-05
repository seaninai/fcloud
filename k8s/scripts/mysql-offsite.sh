#!/usr/bin/env bash
# 异地备份的对象命名、凭据与完整备份筛选，由 ship 和恢复演练共用。

OFFSITE_PREFIX=backups/mysql

offsite_configured() {
  [ -n "${OFFSITE_S3_ENDPOINT:-}" ] && [ -n "${OFFSITE_S3_BUCKET:-}" ] &&
    [ -n "${OFFSITE_S3_ACCESS_KEY:-}" ] && [ -n "${OFFSITE_S3_SECRET_KEY:-}" ]
}

aws_with_diagnostics() {
  local source=$1 error status=0 reason
  shift
  # 仅捕获 stderr；stdout 仍传给调用方，例如 head-object 的大小或对象列表。
  { error=$("$@" 2>&1 1>&3) || status=$?; } 3>&1
  if [ "$status" -ne 0 ]; then
    case "$error" in
      *'(NoSuchBucket)'*) reason='桶不存在 (NoSuchBucket)' ;;
      *'(NoSuchKey)'* | *'(NotFound)'* | *'(404)'*) reason='对象不存在 (NotFound)' ;;
      *'(AccessDenied)'* | *'(Forbidden)'* | *'(403)'*) reason='访问被拒绝 (AccessDenied)' ;;
      *'(InvalidAccessKeyId)'* | *'(InvalidToken)'* | *'(ExpiredToken)'* | *'(SignatureDoesNotMatch)'* | *'Unable to locate credentials'*) reason='S3 凭据或签名无效' ;;
      *'SSL validation failed'* | *'CERTIFICATE_VERIFY_FAILED'*) reason='TLS 证书验证失败' ;;
      *'Could not connect to the endpoint URL'* | *'Connection was closed'* | *'timed out'* | *'EndpointConnectionError'*) reason='对象存储连接失败或超时' ;;
      *) reason='AWS CLI 请求失败' ;;
    esac
    printf '[backup] %s S3：%s（退出码 %d）\n' "$source" "$reason" "$status" >&2
  fi
  return "$status"
}

offsite_aws() {
  AWS_ACCESS_KEY_ID="$OFFSITE_S3_ACCESS_KEY" AWS_SECRET_ACCESS_KEY="$OFFSITE_S3_SECRET_KEY" \
    AWS_PAGER='' aws_with_diagnostics '异地' env -u AWS_SESSION_TOKEN -u AWS_SECURITY_TOKEN -u AWS_PROFILE -u AWS_DEFAULT_PROFILE \
    aws --endpoint-url "$OFFSITE_S3_ENDPOINT" --region "${OFFSITE_S3_REGION:-auto}" "$@"
}

# 输出有非空 dump 和 counts 的规范备份名，按 UTC 时间从新到旧。
# 让 S3 编码 key，避免其他对象名中的换行和制表符被误当作记录边界。
complete_backup_bases() {
  local bucket=$1 prefix=$2 aws_command=$3
  "$aws_command" s3api list-objects-v2 --bucket "$bucket" --prefix "$prefix/" \
    --encoding-type url --query 'Contents[].[Key,Size]' --output text |
    LC_ALL=C awk -F '\t' -v prefix="$prefix/" '
      NF == 2 && $2 ~ /^[1-9][0-9]*$/ {
        key = $1
        gsub(/%2[fF]/, "/", key)
        if (index(key, prefix) != 1) next
        name = substr(key, length(prefix) + 1)
        if (name ~ /^mysql-[0-9]{8}T[0-9]{6}Z\.sql\.gz$/) {
          sub(/\.sql\.gz$/, "", name)
          dump[name] = 1
        } else if (name ~ /^mysql-[0-9]{8}T[0-9]{6}Z\.counts\.tsv$/) {
          sub(/\.counts\.tsv$/, "", name)
          counts[name] = 1
        }
      }
      END { for (name in dump) if (name in counts) print name }
    ' | LC_ALL=C sort -r
}

offsite_complete_bases() {
  complete_backup_bases "$OFFSITE_S3_BUCKET" "$OFFSITE_PREFIX" offsite_aws
}

# 调用方提供私有目录。仅在两个文件均已下载时输出其共同基名。
download_latest_backup() {
  local source=$1 aws_command=$2 bucket=$3 prefix=$4 dir=$5 bases base suffix name
  bases=$(complete_backup_bases "$bucket" "$prefix" "$aws_command") || {
    printf '[backup] %s S3：列举备份失败\n' "$source" >&2
    return 1
  }
  base=${bases%%$'\n'*}
  if [ -z "$base" ]; then
    printf '[backup] %s S3：找不到完整的 dump 与行数清单\n' "$source" >&2
    return 1
  fi
  for suffix in sql.gz counts.tsv; do
    name="$base.$suffix"
    if ! "$aws_command" s3 cp "s3://$bucket/$prefix/$name" "$dir/$name" --only-show-errors >/dev/null; then
      printf '[backup] %s S3：下载备份文件失败：%s\n' "$source" "$name" >&2
      return 1
    fi
    if [ ! -s "$dir/$name" ]; then
      printf '[backup] %s S3：备份文件为空：%s\n' "$source" "$name" >&2
      return 1
    fi
  done
  printf '%s\n' "$base"
}
