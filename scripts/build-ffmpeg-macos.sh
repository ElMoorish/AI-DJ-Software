#!/bin/bash
# Builds the FFmpeg the macOS app ships and puts it in vendor/ffmpeg/darwin-<arch>/
# (electron-builder copies that folder to Contents/Resources/ffmpeg/).
#
# Why a build: the app needs the rubberband filter and the libmp3lame encoder (scripts/fetch-ffmpeg.mjs
# refuses anything else), and a Homebrew ffmpeg cannot be copied into an app: it loads about a hundred
# libraries from /opt/homebrew. This build links Rubber Band, libsamplerate, LAME and mpg123 statically, so the
# one binary depends on nothing but macOS itself. The script fails if it would depend on anything else.
#
# Needs Xcode's command line tools and:  brew install pkgconf rubberband lame mpg123
#
#   bash scripts/build-ffmpeg-macos.sh
#
# The FFmpeg source is the official release tarball, used only when its SHA-256 matches (the same
# version the Windows release pins). FFmpeg with Rubber Band is GPL: ship its licence and a source
# offer with the app (docs/LIBRARY_TAGS_EXPORT.md).
set -euo pipefail

FFMPEG_VERSION="${FFMPEG_VERSION:-7.1}"
FFMPEG_SHA256="${FFMPEG_SHA256:-40973d44970dbc83ef302b0609f2e74982be2d85916dd2ee7472d30678a7abe6}"
URL="https://ffmpeg.org/releases/ffmpeg-${FFMPEG_VERSION}.tar.xz"

[ "$(uname -s)" = "Darwin" ] || { echo "This script builds the macOS FFmpeg; on Windows use scripts/fetch-ffmpeg.mjs --url." >&2; exit 2; }

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
case "$(uname -m)" in
  arm64) NODE_ARCH=arm64 ;;
  x86_64) NODE_ARCH=x64 ;;
  *) echo "Unsupported architecture: $(uname -m)" >&2; exit 2 ;;
esac
DEST="$ROOT/vendor/ffmpeg/darwin-$NODE_ARCH"

command -v brew >/dev/null || { echo "Homebrew is required (https://brew.sh)." >&2; exit 2; }
command -v pkg-config >/dev/null || { echo "pkg-config is missing: brew install pkgconf" >&2; exit 2; }
BREW="$(brew --prefix)"

WORK="${AIDJ_FFMPEG_BUILD_DIR:-$(mktemp -d -t aidj-ffmpeg)}"
mkdir -p "$WORK"
STATIC="$WORK/static"
rm -rf "$STATIC" && mkdir -p "$STATIC"

# Only the static archives go on the linker's first search path, so it cannot pick the .dylib
# that sits next to each of them in Homebrew.
# (LAME 4 decodes with mpg123, so its archive needs libmpg123.)
for lib in rubberband:librubberband.a libsamplerate:libsamplerate.a lame:libmp3lame.a mpg123:libmpg123.a; do
  formula="${lib%%:*}"; archive="${lib##*:}"
  src="$BREW/opt/$formula/lib/$archive"
  [ -f "$src" ] || { echo "$archive not found: brew install $formula" >&2; exit 2; }
  cp "$src" "$STATIC/$archive"
done

TARBALL="$WORK/ffmpeg-${FFMPEG_VERSION}.tar.xz"
if [ ! -f "$TARBALL" ]; then
  echo "Downloading $URL"
  curl -fsSL --retry 3 -o "$TARBALL" "$URL"
fi
GOT="$(shasum -a 256 "$TARBALL" | awk '{print $1}')"
if [ "$GOT" != "$FFMPEG_SHA256" ]; then
  rm -f "$TARBALL"
  echo "SHA-256 mismatch for ffmpeg-${FFMPEG_VERSION}.tar.xz: got $GOT" >&2
  exit 1
fi

SRC="$WORK/ffmpeg-${FFMPEG_VERSION}"
rm -rf "$SRC"
tar -xf "$TARBALL" -C "$WORK"
cd "$SRC"

export PKG_CONFIG_PATH="$BREW/opt/rubberband/lib/pkgconfig:$BREW/opt/libsamplerate/lib/pkgconfig${PKG_CONFIG_PATH:+:$PKG_CONFIG_PATH}"

# --disable-autodetect: nothing from Homebrew is linked unless it is named here.
./configure \
  --prefix="$WORK/out" \
  --disable-autodetect \
  --disable-doc --disable-debug \
  --disable-ffplay --disable-ffprobe \
  --disable-network \
  --enable-gpl \
  --enable-librubberband \
  --enable-libmp3lame \
  --enable-zlib \
  --pkg-config-flags=--static \
  --extra-cflags="-I$BREW/opt/lame/include" \
  --extra-ldflags="-L$STATIC" \
  --extra-libs="-lmpg123" \
  > "$WORK/configure.log" 2>&1 || { tail -30 "$WORK/configure.log" >&2; tail -40 ffbuild/config.log >&2; exit 1; }

make -j"$(sysctl -n hw.ncpu)" ffmpeg > "$WORK/make.log" 2>&1 || { tail -40 "$WORK/make.log" >&2; exit 1; }

BIN="$SRC/ffmpeg"
strip -x "$BIN"

# The binary may only load what every Mac has.
FOREIGN="$(otool -L "$BIN" | tail -n +2 | awk '{print $1}' | grep -v -E '^(/usr/lib/|/System/Library/)' || true)"
if [ -n "$FOREIGN" ]; then
  echo "Refused: this ffmpeg would need libraries that are not part of macOS:" >&2
  echo "$FOREIGN" >&2
  exit 1
fi

# Unsigned code does not run on Apple Silicon: sign ad hoc (the linker already does; strip keeps it valid
# only if re-signed).
codesign --force --sign - "$BIN"

# Checks rubberband + libmp3lame, then copies into vendor/ffmpeg/darwin-<arch>/.
rm -rf "$DEST"
node "$ROOT/scripts/fetch-ffmpeg.mjs" --from "$BIN"
cp "$SRC/COPYING.GPLv2" "$DEST/FFMPEG-LICENSE-GPLv2.txt"
printf 'FFmpeg %s, built by scripts/build-ffmpeg-macos.sh from %s\n(SHA-256 %s), with Rubber Band, libsamplerate, LAME and mpg123 linked statically.\nLicence: GPL v2 or later (FFMPEG-LICENSE-GPLv2.txt).\n' \
  "$FFMPEG_VERSION" "$URL" "$FFMPEG_SHA256" > "$DEST/FFMPEG-BUILD.txt"
echo "Loads only:"
otool -L "$DEST/ffmpeg" | tail -n +2 | awk '{print "  " $1}'
