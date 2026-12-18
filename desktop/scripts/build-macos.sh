#!/usr/bin/env bash
# Build Shiel.app and a compressed .dmg without Tauri's bundle_dmg.sh, which
# drives Finder over AppleScript and hangs ~120 s in non-interactive shells
# (CI, ssh, agents). The DMG window (background, icon positions, volume icon)
# is laid out by dmgbuild, which writes .DS_Store directly: see dmg/ and
# bundle.macOS.dmg in src-tauri/tauri.conf.json. SHIEL_DMG_PYTHON picks the
# python that creates the dmgbuild venv (default python3).
#
# Output:
#   src-tauri/target/release/bundle/macos/Shiel.app
#   src-tauri/target/release/bundle/dmg/Shiel_<version>_<arch>.dmg
#
# Extra args are passed to `tauri build`. Host-arch builds only: with --target
# the bundle lands under target/<triple>/ and this script will not find it.
set -euo pipefail

DESKTOP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$DESKTOP_DIR"

CONF="src-tauri/tauri.conf.json"
PRODUCT="$(node -p "require('./$CONF').productName")"
VERSION="$(node -p "require('./$CONF').version")"
case "$(uname -m)" in
  arm64|aarch64) ARCH="aarch64" ;;
  x86_64)        ARCH="x64" ;;
  *)             ARCH="$(uname -m)" ;;
esac

BUNDLE_DIR="${CARGO_TARGET_DIR:-src-tauri/target}/release/bundle"
APP="$BUNDLE_DIR/macos/$PRODUCT.app"
DMG_DIR="$BUNDLE_DIR/dmg"
DMG="$DMG_DIR/${PRODUCT}_${VERSION}_${ARCH}.dmg"

echo "==> tauri build --bundles app ($PRODUCT $VERSION, $ARCH)"
npx tauri build --bundles app "$@"

[ -d "$APP" ] || { echo "error: $APP not found" >&2; exit 1; }

# Cargo's `strip = "symbols"` needs a working strip; if it silently did not run
# (seen when the release binary was last linked by `cargo test --release`), fall
# back to Apple's strip. A plain strip on an executable is what strip="symbols"
# does (dyld only needs the dynamic symbol table, which strip keeps); -x alone
# left ~6 MB of global symbols.
BIN="$APP/Contents/MacOS/$(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' "$APP/Contents/Info.plist")"
# Count first: with pipefail, `nm | grep -q` reports failure (nm gets SIGPIPE when grep
# exits on the first match), which silently skipped this fallback.
LOCAL_SYMS=$(nm "$BIN" 2>/dev/null | grep -c ' t ' || true)
if [ "${LOCAL_SYMS:-0}" -gt 0 ] && [ -z "${APPLE_SIGNING_IDENTITY:-}" ]; then
  echo "==> binary still has local symbols; running strip"
  before=$(stat -f%z "$BIN")
  /usr/bin/strip "$BIN"
  after=$(stat -f%z "$BIN")
  echo "    $before -> $after bytes"
fi

# Tauri signs and notarizes the app during bundling when credentials are present.
# Never alter it afterwards: even stripping symbols invalidates the signature and ticket.
if [ -n "${SHIEL_REQUIRE_NOTARIZATION:-}" ]; then
  : "${APPLE_SIGNING_IDENTITY:?Developer ID signing identity is required}"
  codesign --verify --deep --strict --verbose=2 "$APP"
  xcrun stapler validate "$APP"
  spctl --assess --type execute --verbose=2 "$APP"
fi

# Without a signing identity Tauri leaves only the linker's ad-hoc signature on
# the executable, which `codesign -v` rejects for the bundle (and Gatekeeper
# reports as "damaged" once quarantined). Give the bundle a proper ad-hoc
# signature; a real identity (APPLE_SIGNING_IDENTITY) is applied by Tauri itself.
if ! codesign -v "$APP" 2>/dev/null; then
  if [ -n "${SHIEL_REQUIRE_NOTARIZATION:-}" ]; then
    echo "error: release app has an invalid signature" >&2
    exit 1
  fi
  if [ -n "${APPLE_SIGNING_IDENTITY:-}" ]; then
    codesign --force --options runtime --sign "$APPLE_SIGNING_IDENTITY" "$APP"
  else
    echo "==> ad-hoc signing $APP"
    codesign --force --sign - "$APP"
  fi
  codesign -v "$APP"
fi

echo "==> creating $DMG"
mkdir -p "$DMG_DIR"
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT
cp -R "$APP" "$STAGE/"

DMGBUILD_VENV="${CARGO_TARGET_DIR:-src-tauri/target}/dmgbuild-venv"
DMGBUILD_PIN="$(grep -E '^dmgbuild==' dmg/requirements.txt | head -n1)"
[ -n "$DMGBUILD_PIN" ] || { echo "error: dmgbuild is not pinned in dmg/requirements.txt" >&2; exit 1; }
if [ "$("$DMGBUILD_VENV/bin/python" -m pip freeze 2>/dev/null | grep -i '^dmgbuild==' || true)" != "$DMGBUILD_PIN" ]; then
  echo "==> installing $DMGBUILD_PIN into $DMGBUILD_VENV"
  "${SHIEL_DMG_PYTHON:-python3}" -m venv --clear "$DMGBUILD_VENV"
  "$DMGBUILD_VENV/bin/python" -m pip install --quiet --disable-pip-version-check -r dmg/requirements.txt
fi

rm -f "$DMG"
"$DMGBUILD_VENV/bin/dmgbuild" -s dmg/dmgbuild-settings.py \
  -D conf="$DESKTOP_DIR/$CONF" -D app="$STAGE/$PRODUCT.app" -D icon="$DESKTOP_DIR/src-tauri/icons/icon.icns" \
  "$PRODUCT" "$DMG" >/dev/null

if [ -n "${SHIEL_REQUIRE_NOTARIZATION:-}" ]; then
  MOUNT="$STAGE/mounted"
  mkdir -p "$MOUNT"
  hdiutil attach -readonly -nobrowse -mountpoint "$MOUNT" "$DMG" >/dev/null
  # Always detach before removing the temporary staging directory.
  trap 'hdiutil detach "$MOUNT" >/dev/null 2>&1 || true; rm -rf "$STAGE"' EXIT
  codesign --verify --deep --strict --verbose=2 "$MOUNT/$PRODUCT.app"
  xcrun stapler validate "$MOUNT/$PRODUCT.app"
  spctl --assess --type execute --verbose=2 "$MOUNT/$PRODUCT.app"
  hdiutil detach "$MOUNT" >/dev/null
  trap 'rm -rf "$STAGE"' EXIT
fi

app_kb=$(du -sk "$APP" | cut -f1)
bin_b=$(stat -f%z "$BIN")
dmg_b=$(stat -f%z "$DMG")
printf '==> done\n    binary %.2f MB\n    .app   %.2f MB\n    .dmg   %.2f MB  %s\n' \
  "$(echo "$bin_b/1048576" | bc -l)" "$(echo "$app_kb/1024" | bc -l)" \
  "$(echo "$dmg_b/1048576" | bc -l)" "$DMG"
