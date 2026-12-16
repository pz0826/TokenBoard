#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
MACOS_DIR="$ROOT_DIR/macos"
DIST_APP_DIR="$ROOT_DIR/dist-app"
APP_BUNDLE="$DIST_APP_DIR/TokenBoard.app"
BUILD_TMP="$MACOS_DIR/.build"

VERSION="${TOKEN_BOARD_VERSION:-1.5.0}"
BUILD_NUM="${TOKEN_BOARD_BUILD_NUM:-150}"
TARGET_ARCH="${TOKEN_BOARD_ARCH:-$(uname -m)}"
BUILD_DMG=0
BUNDLE_NODE=1

for arg in "$@"; do
  case "$arg" in
    --dmg) BUILD_DMG=1 ;;
    --no-bundle-node) BUNDLE_NODE=0 ;;
    *) echo "Unknown option: $arg" >&2; exit 1 ;;
  esac
done

case "$TARGET_ARCH" in
  arm64|aarch64) TARGET_ARCH="arm64"; SWIFT_TARGET="arm64-apple-macosx14.0" ;;
  x86_64|amd64)  TARGET_ARCH="x86_64"; SWIFT_TARGET="x86_64-apple-macosx14.0" ;;
  *) echo "Unsupported TARGET_ARCH: $TARGET_ARCH" >&2; exit 1 ;;
esac

mkdir -p "$BUILD_TMP" "$DIST_APP_DIR"

echo "==> 1/6 Building web UI..."
npm --prefix "$ROOT_DIR" run build

echo "==> 2/6 Generating macOS AppIcon.icns..."
swift "$MACOS_DIR/make-icon.swift" "$BUILD_TMP/AppIcon.icns"

echo "==> 3/6 Compiling native Swift TokenBoard binary ($TARGET_ARCH)..."
rm -rf "$APP_BUNDLE"
mkdir -p \
  "$APP_BUNDLE/Contents/MacOS" \
  "$APP_BUNDLE/Contents/Resources/app/server/parsers" \
  "$APP_BUNDLE/Contents/Resources/app/dist-web" \
  "$APP_BUNDLE/Contents/Resources/runtime"

swiftc -O \
  -target "$SWIFT_TARGET" \
  -framework AppKit \
  -framework WebKit \
  -framework SwiftUI \
  -framework ServiceManagement \
  -lsqlite3 \
  -o "$APP_BUNDLE/Contents/MacOS/TokenBoard" \
  "$MACOS_DIR/Sources/Models.swift" \
  "$MACOS_DIR/Sources/SQLiteMenubarReader.swift" \
  "$MACOS_DIR/Sources/ServerManager.swift" \
  "$MACOS_DIR/Sources/MenuBarPopoverView.swift" \
  "$MACOS_DIR/Sources/DashboardWindowController.swift" \
  "$MACOS_DIR/Sources/AppDelegate.swift" \
  "$MACOS_DIR/Sources/main.swift"

cp "$BUILD_TMP/AppIcon.icns" "$APP_BUNDLE/Contents/Resources/AppIcon.icns"

echo "==> 4/6 Bundling self-contained server/ and dist-web/..."
cp "$ROOT_DIR"/server/*.mjs "$APP_BUNDLE/Contents/Resources/app/server/"
cp "$ROOT_DIR"/server/parsers/*.mjs "$APP_BUNDLE/Contents/Resources/app/server/parsers/"
cp "$ROOT_DIR/server/remote_collect.py" "$APP_BUNDLE/Contents/Resources/app/server/remote_collect.py"
cp -R "$ROOT_DIR/dist-web/." "$APP_BUNDLE/Contents/Resources/app/dist-web/"

is_standalone_node() {
  local bin="$1"
  [[ -x "$bin" ]] || return 1
  # Must match target architecture (arm64 / x86_64)
  lipo -archs "$bin" 2>/dev/null | grep -qw "$TARGET_ARCH" || return 1
  # Must NOT depend on Homebrew or /usr/local dynamic libraries
  if otool -L "$bin" | tail -n +2 | awk '{print $1}' | grep -Eq '^(/opt/homebrew/|/usr/local/|@rpath/)'; then
    return 1
  fi
  # Must be Node 24+ and support built-in node:sqlite
  "$bin" -e "const maj=Number(process.versions.node.split('.')[0]); if(maj<24) process.exit(1); import('node:sqlite').then(() => process.exit(0)).catch(() => process.exit(1))" >/dev/null 2>&1 || return 1
  return 0
}

if [[ "$BUNDLE_NODE" -eq 1 ]]; then
  echo "==> 5/6 Bundling standalone Node 24 runtime ($TARGET_ARCH)..."
  NODE_SRC=""
  CANDIDATES=()
  if [[ -n "${NODE_STANDALONE_BIN:-}" ]]; then
    CANDIDATES+=("$NODE_STANDALONE_BIN")
  fi
  CANDIDATES+=(
    "$BUILD_TMP/node-standalone-$TARGET_ARCH"
    "/Applications/ChatGPT.app/Contents/Resources/cua_node/bin/node"
    "$(command -v node || true)"
  )
  for c in "${CANDIDATES[@]}"; do
    [[ -n "$c" && -e "$c" ]] || continue
    REAL_C="$(python3 -c 'import os,sys; print(os.path.realpath(sys.argv[1]))' "$c")"
    if is_standalone_node "$REAL_C"; then
      NODE_SRC="$REAL_C"
      break
    fi
  done

  if [[ -z "$NODE_SRC" ]]; then
    echo "ERROR: Could not find a standalone (non-Homebrew) Node 24 binary for $TARGET_ARCH." >&2
    echo "Set NODE_STANDALONE_BIN=/path/to/node (from https://nodejs.org/dist/v24.x.x/node-v24.x.x-darwin-$TARGET_ARCH.tar.gz) or pass --no-bundle-node." >&2
    exit 1
  fi
  echo "    Using standalone Node: $NODE_SRC ($("$NODE_SRC" -v))"
  cp "$NODE_SRC" "$APP_BUNDLE/Contents/Resources/runtime/node"
  chmod 755 "$APP_BUNDLE/Contents/Resources/runtime/node"
else
  echo "==> 5/6 Skipping bundled Node runtime (--no-bundle-node dev mode)..."
  rmdir "$APP_BUNDLE/Contents/Resources/runtime" 2>/dev/null || true
fi

cat > "$APP_BUNDLE/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleDisplayName</key>
  <string>TokenBoard</string>
  <key>CFBundleExecutable</key>
  <string>TokenBoard</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>CFBundleIdentifier</key>
  <string>com.tokenboard.desktop</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>TokenBoard</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${VERSION}</string>
  <key>CFBundleVersion</key>
  <string>${BUILD_NUM}</string>
  <key>LSMinimumSystemVersion</key>
  <string>14.0</string>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSPrincipalClass</key>
  <string>NSApplication</string>
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsLocalNetworking</key>
    <true/>
  </dict>
</dict>
</plist>
PLIST

echo "==> 6/6 Ad-hoc signing TokenBoard.app..."
if [[ -f "$APP_BUNDLE/Contents/Resources/runtime/node" ]]; then
  codesign --force --sign - "$APP_BUNDLE/Contents/Resources/runtime/node"
fi
codesign --force --deep --sign - "$APP_BUNDLE"
codesign --verify --deep --strict "$APP_BUNDLE"

SIZE=$(du -sh "$APP_BUNDLE" | awk '{print $1}')
echo "Built self-contained $APP_BUNDLE ($SIZE)"

if [[ "$BUILD_DMG" -eq 1 ]]; then
  DMG_NAME="TokenBoard-${VERSION}-macos-${TARGET_ARCH}.dmg"
  DMG_PATH="$DIST_APP_DIR/$DMG_NAME"
  DMG_STAGE="$BUILD_TMP/dmg-stage"
  rm -rf "$DMG_STAGE" "$DMG_PATH"
  mkdir -p "$DMG_STAGE"
  ditto "$APP_BUNDLE" "$DMG_STAGE/TokenBoard.app"
  ln -s /Applications "$DMG_STAGE/Applications"
  hdiutil create -volname "TokenBoard ${VERSION}" -srcfolder "$DMG_STAGE" -ov -format UDZO "$DMG_PATH" >/dev/null
  rm -rf "$DMG_STAGE"
  DMG_SIZE=$(du -sh "$DMG_PATH" | awk '{print $1}')
  echo "Built DMG installer: $DMG_PATH ($DMG_SIZE)"
fi
