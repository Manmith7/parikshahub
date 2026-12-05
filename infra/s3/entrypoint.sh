#!/bin/sh
# SeaweedFS as the local S3-compatible object store (MinIO stopped publishing images in 2025).
# Credentials come from the environment; no key material is committed.
set -eu
: "${S3_ACCESS_KEY:?}"
: "${S3_SECRET_KEY:?}"
mkdir -p /etc/seaweedfs
cat > /etc/seaweedfs/s3.json <<JSON
{"identities":[{"name":"parikshahub","credentials":[{"accessKey":"${S3_ACCESS_KEY}","secretKey":"${S3_SECRET_KEY}"}],"actions":["Admin","Read","Write","List","Tagging"]}]}
JSON
exec weed server -dir=/data -s3 -s3.port=8333 -s3.config=/etc/seaweedfs/s3.json \
  -master.volumeSizeLimitMB=256 -volume.max=200 -ip.bind=0.0.0.0
