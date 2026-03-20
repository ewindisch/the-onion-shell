#!/bin/bash
set -e

# deploy.sh — Upload Osh web assets to S3 or IPFS (Filebase)
#
# Usage:
#   ./deploy.sh s3    — deploy to AWS S3 (set S3_BUCKET)
#   ./deploy.sh ipfs  — deploy to Filebase / IPFS (set FILEBASE_BUCKET)
#
# WASM compression strategy:
#   The JS code fetches osh.wasm.gz and arti_bridge_bg.wasm.gz, decompresses
#   client-side via the native DecompressionStream('gzip') API, then pipes the
#   decompressed stream into WebAssembly.instantiateStreaming.  No Content-Encoding
#   metadata is required on the server — the files are just normal .gz files.
#   This works identically on any IPFS gateway, S3, CDN, or static server.
#
# Prerequisites:
#   - run build.sh first (produces *.wasm.gz under web/)
#   - AWS CLI configured (aws configure, or AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY)
#   - For Filebase: configure a named profile (aws configure --profile filebase)
#     or set AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY to your Filebase keys

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WEB_DIR="$SCRIPT_DIR/web"

TARGET="${1:-}"
if [ -z "$TARGET" ]; then
    echo "Usage: $0 <s3|ipfs>"
    exit 1
fi

require_file() {
    if [ ! -f "$1" ]; then
        echo "ERROR: $1 not found.  Run build.sh first."
        exit 1
    fi
}

# ── Target: S3 ───────────────────────────────────────────────────────────────

deploy_s3() {
    S3_BUCKET="${S3_BUCKET:?Set S3_BUCKET to your bucket name (e.g. my-osh-bucket)}"
    S3_PREFIX="${S3_PREFIX:-}"   # optional sub-path, e.g. "osh/"

    require_file "$WEB_DIR/osh.wasm.gz"
    require_file "$WEB_DIR/arti-pkg/arti_bridge_bg.wasm.gz"

    echo "=== Deploying to S3: s3://$S3_BUCKET/$S3_PREFIX ==="
    echo ""

    # Sync everything except uncompressed WASM and brotli artifacts.
    # The .wasm.gz files are included in the sync and served as plain files;
    # the browser decompresses them via DecompressionStream in boot.js.
    aws s3 sync "$WEB_DIR/" "s3://$S3_BUCKET/$S3_PREFIX" \
        --exclude "*.wasm" \
        --exclude "*.wasm.br" \
        --delete

    echo ""
    echo "=== S3 deploy complete ==="
    echo "    Bucket: s3://$S3_BUCKET/$S3_PREFIX"
}

# ── Target: IPFS via Filebase ─────────────────────────────────────────────────

deploy_ipfs() {
    FILEBASE_BUCKET="${FILEBASE_BUCKET:?Set FILEBASE_BUCKET to your Filebase bucket name}"
    FILEBASE_ENDPOINT="${FILEBASE_ENDPOINT:-https://s3.filebase.com}"
    FILEBASE_PROFILE="${FILEBASE_PROFILE:-}"
    PROFILE_FLAG=""
    [ -n "$FILEBASE_PROFILE" ] && PROFILE_FLAG="--profile $FILEBASE_PROFILE"

    require_file "$WEB_DIR/osh.wasm.gz"
    require_file "$WEB_DIR/arti-pkg/arti_bridge_bg.wasm.gz"

    echo "=== Deploying to Filebase IPFS: s3://$FILEBASE_BUCKET/ ==="
    echo "    Endpoint: $FILEBASE_ENDPOINT"
    echo ""

    # Sync everything except uncompressed WASM and brotli artifacts.
    # The .wasm.gz files land in IPFS as normal content-addressed files;
    # no Content-Encoding metadata is needed — JS decompresses them directly.
    aws s3 sync "$WEB_DIR/" "s3://$FILEBASE_BUCKET/" \
        --endpoint-url "$FILEBASE_ENDPOINT" \
        $PROFILE_FLAG \
        --exclude "*.wasm" \
        --exclude "*.wasm.br" \
        --delete

    echo ""
    echo "=== Filebase/IPFS deploy complete ==="
    echo "    Retrieve the new directory CID from the Filebase dashboard,"
    echo "    or: aws s3api head-object --bucket $FILEBASE_BUCKET --key index.html"
    echo "            --endpoint-url $FILEBASE_ENDPOINT $PROFILE_FLAG"
    echo "        (look for x-amz-meta-cid in the response headers)"
}

# ── Dispatch ──────────────────────────────────────────────────────────────────

case "$TARGET" in
    s3)   deploy_s3   ;;
    ipfs) deploy_ipfs ;;
    *)    echo "Unknown target '$TARGET'. Use 's3' or 'ipfs'."; exit 1 ;;
esac
