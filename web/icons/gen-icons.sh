#!/usr/bin/env bash
# gen-icons.sh — Generate PNG icons from SVG sources.
# Run locally when icon SVGs change, then commit the generated PNGs.
# Requires: rsvg-convert (librsvg) OR inkscape
set -e
cd "$(dirname "$0")"

if command -v rsvg-convert &>/dev/null; then
    echo "Using rsvg-convert"
    rsvg-convert -w 192 -h 192 icon.svg -o icon-192.png
    rsvg-convert -w 512 -h 512 icon.svg -o icon-512.png
    rsvg-convert -w 512 -h 512 icon-maskable.svg -o icon-maskable-512.png
elif command -v inkscape &>/dev/null; then
    echo "Using inkscape"
    inkscape --export-width=192 --export-height=192 \
             --export-filename=icon-192.png icon.svg
    inkscape --export-width=512 --export-height=512 \
             --export-filename=icon-512.png icon.svg
    inkscape --export-width=512 --export-height=512 \
             --export-filename=icon-maskable-512.png icon-maskable.svg
else
    echo "Error: rsvg-convert (librsvg) or inkscape is required." >&2
    echo "  Debian/Ubuntu: sudo apt install librsvg2-bin" >&2
    echo "  macOS:         brew install librsvg" >&2
    exit 1
fi

echo "Generated: icon-192.png  icon-512.png  icon-maskable-512.png"
