#!/bin/bash
set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WEB_DIR="$SCRIPT_DIR/web"
PORT="${1:-8080}"

echo "=== Osh Development Server ==="
echo ""
echo "Web directory: $WEB_DIR"
echo "Server URL: http://localhost:$PORT"
echo ""

# Check if web directory exists
if [ ! -d "$WEB_DIR" ]; then
    echo "Error: Web directory not found. Run ./build.sh first."
    exit 1
fi

# Check for required files
if [ ! -f "$WEB_DIR/osh.wasm" ]; then
    echo "Warning: osh.wasm not found. Run ./build.sh first."
fi

if [ ! -f "$WEB_DIR/arti-pkg/arti_bridge_bg.wasm" ]; then
    echo "Warning: Arti WASM not found. Tor features will not work."
fi

echo "Starting server..."
echo "Press Ctrl+C to stop"
echo ""

cd "$WEB_DIR"

# Try python3, then python
if command -v python3 &> /dev/null; then
    python3 -m http.server "$PORT"
elif command -v python &> /dev/null; then
    python -m http.server "$PORT"
else
    echo "Error: Python not found. Install Python 3 or use another HTTP server."
    exit 1
fi
