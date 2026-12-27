#!/usr/bin/env bash
# Makes every image of the installers from the official sources, so a new logo is one command:
#   assets/evtivity-logo.svg        the logo, as the admin page shows it
#   packaging/branding/icon.png     the square app icon (assets/icon.png of the mobile app)
# The results are committed: a release build needs none of these tools.
#
# Usage: packaging/branding/generate.sh      Needs rsvg-convert (librsvg) and magick (ImageMagick).
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"
logo=../../assets/evtivity-logo.svg
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
# The background of the app icon.
dark=$(magick icon.png -format '%[hex:p{0,0}]' info: | cut -c1-6)

# Windows: the icon in every size Explorer and Installed apps ask for.
magick icon.png -define icon:auto-resize=256,128,64,48,40,32,24,20,16 -strip installer.ico
# Windows wizard pages, at twice their size for high resolution screens. NSIS reads BMP version 3.
rsvg-convert -w 200 -h 200 -o "$work/welcome.png" "$logo"
magick -size 328x628 "xc:#$dark" "$work/welcome.png" -gravity center -composite \
  -alpha off -type TrueColor -strip "BMP3:windows-welcome.bmp"
rsvg-convert -w 90 -h 90 -o "$work/header.png" "$logo"
magick -size 300x114 xc:white "$work/header.png" -gravity east -geometry +16+0 -composite \
  -alpha off -type TrueColor -strip "BMP3:windows-header.bmp"
# macOS: the logo as a vector for the window background; it has no background of its own and reads
# in the light and the dark window.
rsvg-convert -f pdf -w 110 -h 110 -o macos-background.pdf "$logo"
ls -1 installer.ico windows-welcome.bmp windows-header.bmp macos-background.pdf
