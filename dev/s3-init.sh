#!/bin/sh
set -e
E="--endpoint-url http://s3:9000"
for i in $(seq 1 30); do aws $E s3 ls >/dev/null 2>&1 && break; sleep 2; done
for b in sites src uploads; do aws $E s3 mb s3://$b 2>/dev/null || true; done
cat > /tmp/p.json <<J
{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"AWS":["*"]},"Action":["s3:GetObject"],"Resource":["arn:aws:s3:::sites/*"]}]}
J
aws $E s3api put-bucket-policy --bucket sites --policy file:///tmp/p.json
echo "s3-init done"
