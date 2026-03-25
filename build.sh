#!/bin/bash
set -e

# Build script for Osh web shell
# This builds the Wanix kernel with Tor capabilities and sets up the web directory
#
# Usage:
#   ./build.sh                        # Build everything (shell + browser)
#   ./build.sh --no-browser           # Shell only — skip Ladybird WASM (much faster)
#   ./build.sh --no-sponsor           # Hide sponsor link (tamper detection stays active)
#   ./build.sh --no-browser --no-sponsor  # Minimal: shell only, no sponsor link

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WEB_DIR="$SCRIPT_DIR/web"
TORTERM_DIR="$SCRIPT_DIR/../torterm"
WANIX_DIR="$SCRIPT_DIR/../wanix"

# ── Parse flags ──────────────────────────────────────────────────────────────
BUILD_BROWSER=true
SHOW_SPONSOR=true
while [[ $# -gt 0 ]]; do
    case "$1" in
        --no-browser) BUILD_BROWSER=false; shift ;;
        --no-sponsor) SHOW_SPONSOR=false; shift ;;
        *) echo "Unknown arg: $1" >&2; exit 1 ;;
    esac
done

echo "=== Building Osh Web Shell ==="
if [[ "$BUILD_BROWSER" == false ]]; then
    echo "    (--no-browser: Ladybird WASM build disabled)"
fi
if [[ "$SHOW_SPONSOR" == false ]]; then
    echo "    (--no-sponsor: sponsor link hidden, tamper detection active)"
fi

# Create output directories
mkdir -p "$WEB_DIR/js" "$WEB_DIR/css" "$WEB_DIR/arti-pkg"

# 1. Build the Wanix kernel with Tor capabilities
echo ""
echo ">>> Building osh.wasm (Go WASM kernel)..."
cd "$SCRIPT_DIR"
GO_LDFLAGS="-s -w"
if [[ "$SHOW_SPONSOR" == false ]]; then
    GO_LDFLAGS="$GO_LDFLAGS -X main.hideSponsorLink=1"
fi
GOOS=js GOARCH=wasm /usr/lib/go-1.23/bin/go build \
    -ldflags="$GO_LDFLAGS" \
    -trimpath \
    -o "$WEB_DIR/osh.wasm" \
    ./cmd/wanix-shell
echo "    Built: $WEB_DIR/osh.wasm ($(du -h "$WEB_DIR/osh.wasm" | cut -f1))"

# 2. Copy Go WASM runtime
echo ""
echo ">>> Copying wasm_exec.js..."
if [ -f "$WANIX_DIR/web/wasm_exec.js" ]; then
    cp "$WANIX_DIR/web/wasm_exec.js" "$WEB_DIR/"
elif [ -f "/usr/lib/go-1.23/misc/wasm/wasm_exec.js" ]; then
    cp "/usr/lib/go-1.23/misc/wasm/wasm_exec.js" "$WEB_DIR/"
else
    echo "    Warning: wasm_exec.js not found, using Go's default"
    cp "$(go env GOROOT)/misc/wasm/wasm_exec.js" "$WEB_DIR/" 2>/dev/null || echo "    Failed to copy wasm_exec.js"
fi
echo "    Copied: $WEB_DIR/wasm_exec.js"

# 3. Build + copy Arti WASM package (Rust → WASM via wasm-pack)
echo ""
ARTI_BRIDGE_DIR="$TORTERM_DIR/arti-bridge"
if [ -d "$ARTI_BRIDGE_DIR" ] && command -v wasm-pack >/dev/null 2>&1; then
    echo ">>> Building Arti Bridge WASM..."
    (cd "$ARTI_BRIDGE_DIR" && wasm-pack build --target web --out-dir ../web/arti-pkg)
    echo "    Built: arti_bridge.js, arti_bridge_bg.wasm"
elif [ -d "$TORTERM_DIR/web/arti-pkg" ]; then
    echo ">>> Copying pre-built Arti WASM package..."
    echo "    (wasm-pack not found or arti-bridge dir missing — using cached build)"
else
    echo "    Warning: Arti WASM package not available"
    echo "    Install wasm-pack: cargo install wasm-pack"
fi

echo ">>> Copying Arti WASM package..."
if [ -d "$TORTERM_DIR/web/arti-pkg" ]; then
    cp -r "$TORTERM_DIR/web/arti-pkg/"* "$WEB_DIR/arti-pkg/"
    echo "    Copied: arti_bridge.js, arti_bridge_bg.wasm"
else
    echo "    Warning: Arti WASM package not found at $TORTERM_DIR/web/arti-pkg"
fi

# 4. JavaScript bridge files live in web/js/ — no copy needed

# 4b. Build Ladybird WASM (optional — skip with --no-browser or if
#     the Ladybird worktree / Skia prebuilt is absent).
echo ""
LADYBIRD_WASM_DIR="$SCRIPT_DIR/../ladybird/.worktrees/wasm"
LADYBIRD_BUILD_SCRIPT="$LADYBIRD_WASM_DIR/Meta/scripts/build-ladybird-wasm.sh"
LADYBIRD_SKIA_DIR="$LADYBIRD_WASM_DIR/third_party/skia/out/wasm-cpu"
LADYBIRD_WEB_OUT="$WEB_DIR/ladybird"

if [[ "$BUILD_BROWSER" == false ]]; then
    echo ">>> Skipping Ladybird WASM browser (--no-browser)"
elif [[ ! -d "$LADYBIRD_WASM_DIR" ]]; then
    echo ">>> Skipping Ladybird WASM: worktree not found at $LADYBIRD_WASM_DIR"
elif [[ ! -f "$LADYBIRD_SKIA_DIR/libskia.a" ]]; then
    echo ">>> Skipping Ladybird WASM: Skia not prebuilt. Build it first with:"
    echo "      $LADYBIRD_WASM_DIR/Meta/scripts/build-skia-wasm.sh"
else
    echo ">>> Building Ladybird WASM browser ..."
    # Source emsdk if emcc isn't already in PATH
    if ! command -v emcc &>/dev/null && [[ -f "/home/birdetta/emsdk/emsdk_env.sh" ]]; then
        # shellcheck source=/dev/null
        source /home/birdetta/emsdk/emsdk_env.sh --build=Release 2>/dev/null
    fi

    if ! command -v emcc &>/dev/null; then
        echo "    skip: emcc not found. Source emsdk_env.sh or set EMSDK."
    else
        bash "$LADYBIRD_BUILD_SCRIPT" \
            --skia "$LADYBIRD_SKIA_DIR" \
            --dest "$LADYBIRD_WEB_OUT" \
            --jobs "$(nproc)"
    fi
fi

# 5. Check for Wanix runtime support files
echo ""
echo ">>> Checking for Wanix runtime files..."
if [ -d "$WANIX_DIR/web/runtime" ]; then
    echo "    Wanix runtime directory found"
fi

# 6. Post-compile WASM optimisation with wasm-opt (Binaryen)
#    -Oz = maximum size reduction (DCE, function merging, inlining, etc.)
#    Applied to the Rust arti bridge ONLY.
#    NOTE: wasm-opt must NOT be applied to osh.wasm (Go WASM). Go's goroutine
#    scheduler and memory model rely on conventions that wasm-opt's DCE and
#    function-merging passes do not preserve, causing a runtime panic (exit 2).
#    wasm-opt v116 cuts arti from ~21 MB → ~10 MB.
echo ""
echo ">>> Optimising WASM with wasm-opt -Oz (Rust only)..."
if command -v wasm-opt >/dev/null 2>&1; then
    for WASM_FILE in "$WEB_DIR/arti-pkg/arti_bridge_bg.wasm"; do
        if [ -f "$WASM_FILE" ]; then
            BEFORE=$(du -h "$WASM_FILE" | cut -f1)
            wasm-opt -Oz --enable-bulk-memory "$WASM_FILE" -o "$WASM_FILE"
            AFTER=$(du -h "$WASM_FILE" | cut -f1)
            echo "    $(basename "$WASM_FILE"): $BEFORE → $AFTER"
        fi
    done
else
    echo "    wasm-opt not found — skipping (install binaryen for smaller output)"
fi

# 7. Compress WASM assets for deployment
#    Creates .br (Brotli q11) and .gz (gzip -9) alongside each .wasm file.
#    deploy.sh uploads the compressed version as the canonical filename with
#    Content-Encoding metadata so the browser decompresses transparently.
echo ""
echo ">>> Compressing WASM assets..."
WEB_DIR="$WEB_DIR" node - <<'COMPRESS_EOF'
const fs   = require('fs');
const zlib = require('zlib');
const path = require('path');

const webDir = process.env.WEB_DIR;
const targets = [
    path.join(webDir, 'osh.wasm'),
    path.join(webDir, 'arti-pkg', 'arti_bridge_bg.wasm'),
];

const jobs = [];
for (const src of targets) {
    if (!fs.existsSync(src)) { console.warn('    skip (not found):', src); continue; }
    const raw = fs.statSync(src).size;

    jobs.push(
        new Promise((res, rej) => {
            const out = fs.createWriteStream(src + '.br');
            fs.createReadStream(src)
                .pipe(zlib.createBrotliCompress({ params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 } }))
                .pipe(out)
                .on('finish', () => {
                    const br = fs.statSync(src + '.br').size;
                    console.log(`    ${path.basename(src)}: ${(raw/1e6).toFixed(1)} MB → br ${(br/1e6).toFixed(1)} MB (${Math.round((1-br/raw)*100)}% smaller)`);
                    res();
                })
                .on('error', rej);
        }),
        new Promise((res, rej) => {
            const out = fs.createWriteStream(src + '.gz');
            fs.createReadStream(src)
                .pipe(zlib.createGzip({ level: 9 }))
                .pipe(out)
                .on('finish', () => {
                    const gz = fs.statSync(src + '.gz').size;
                    console.log(`    ${path.basename(src)}: ${(raw/1e6).toFixed(1)} MB → gz ${(gz/1e6).toFixed(1)} MB (${Math.round((1-gz/raw)*100)}% smaller)`);
                    res();
                })
                .on('error', rej);
        })
    );
}

Promise.all(jobs).catch(e => { console.error(e); process.exit(1); });
COMPRESS_EOF


# 8. Hash all web assets and bake PRECACHE_URLS + INTEGRITY_MAP into service-worker.js,
#    then inject integrity= attributes into index.html (T3 supply-chain defence).
echo ""
echo ">>> Running build-web (hash generation + SRI injection)..."
cd "$SCRIPT_DIR"
GOOS="" GOARCH="" /usr/lib/go-1.23/bin/go run ./cmd/build-web "$WEB_DIR"

# 9. Strip browser UI from index.html when --no-browser is set.
#    Removes the browser tab button, browser panel, and ladybird-tab.js script
#    so users don't see a broken browser tab when Ladybird WASM isn't built.
if [[ "$BUILD_BROWSER" == false ]]; then
    echo ""
    echo ">>> Stripping browser UI from index.html (--no-browser)..."
    python3 -c "
import re, sys
html = open(sys.argv[1]).read()
# Remove browser tab button
html = re.sub(r'^\s*<button[^>]*id=\"tab-browser\"[^>]*>.*</button>\s*\n', '', html, flags=re.M)
# Remove entire browser-panel div (including nested children)
html = re.sub(r'\s*<div id=\"browser-panel\"[^>]*>.*?</div>\s*(?=\s*<footer)', '', html, flags=re.S)
# Remove ladybird-tab.js script tag
html = re.sub(r'^\s*<script[^>]*ladybird-tab\.js[^>]*></script>\s*\n', '', html, flags=re.M)
open(sys.argv[1], 'w').write(html)
" "$WEB_DIR/index.html"
    echo "    Removed: browser tab, browser panel, ladybird-tab.js"
fi

echo ""
echo "=== Build Complete ==="
echo ""
echo "Web directory contents:"
ls -la "$WEB_DIR"
echo ""
echo "To serve locally, run: cd $WEB_DIR && python3 -m http.server 8080"
echo "Then open: http://localhost:8080"
