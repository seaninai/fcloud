#!/bin/sh
set -e
E="--endpoint-url http://s3:9000"
for i in $(seq 1 30); do aws $E s3 ls >/dev/null 2>&1 && break; sleep 2; done
for b in sites src uploads; do aws $E s3 mb s3://$b 2>/dev/null || true; done
cat > /tmp/p.json <<J
{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"AWS":["*"]},"Action":["s3:GetObject"],"Resource":["arn:aws:s3:::sites/*"]}]}
J
aws $E s3api put-bucket-policy --bucket sites --policy file:///tmp/p.json

# 2026-12 上传：浏览器拿预签名 URL 直传 uploads 桶，跨域 PUT 要先过 CORS 预检（OPTIONS）。
# 不配这条时本地 / e2e 的浏览器上传会被 CORS 拦下（fetch 直接报 Failed to fetch）。
# 桶本身是私有的，只有持有签名的人能读写，所以 AllowedOrigins 用 * 即可；
# 线上同样要给 uploads 桶配 CORS（或把 S3_PUBLIC_ENDPOINT 放在与 web 同源的 nginx 路径下）。
cat > /tmp/cors.json <<J
{"CORSRules":[{"AllowedOrigins":["*"],"AllowedMethods":["PUT","GET","HEAD"],"AllowedHeaders":["*"],"ExposeHeaders":["ETag"],"MaxAgeSeconds":3600}]}
J
aws $E s3api put-bucket-cors --bucket uploads --cors-configuration file:///tmp/cors.json
echo "s3-init done"
