#!/usr/bin/env bash
# gen-icons.sh — Generate the apple-touch-icon PNG from the SVG source.
# Run during build (build.sh) to produce web/icons/icon-192.png.
# SVG icons are used natively everywhere else (manifest, favicon).
# Requires: rsvg-convert (librsvg) OR inkscape
set -e
cd "$(dirname "$0")"

SVGDIR="../../web/icons"
OUTDIR="../../web/icons"

if command -v rsvg-convert &>/dev/null; then
    rsvg-convert -w 192 -h 192 "$SVGDIR/icon.svg" -o "$OUTDIR/icon-192.png"
elif command -v inkscape &>/dev/null; then
    inkscape --export-width=192 --export-height=192 \
             --export-filename="$OUTDIR/icon-192.png" "$SVGDIR/icon.svg"
else
    echo "Error: rsvg-convert (librsvg) or inkscape is required." >&2
    echo "  Debian/Ubuntu: sudo apt install librsvg2-bin" >&2
    echo "  macOS:         brew install librsvg" >&2
    exit 1
fi

echo "Generated: $OUTDIR/icon-192.png (apple-touch-icon)"
