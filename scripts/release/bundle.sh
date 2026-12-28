#!/usr/bin/env bash
# Build ToolBridge bundles that need neither Node.js nor npm:
#
#   scripts/release/bundle.sh OUT_DIR PLATFORM...
#
# PLATFORM is linux-x64, macos-arm64, win-x64 or win-arm64. Any Linux or macOS
# machine builds all of them, because no dependency has platform-specific code.
set -euo pipefail

(( $# >= 2 )) || { echo "usage: $0 OUT_DIR PLATFORM..." >&2; exit 2; }
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
mkdir -p "$1"
out="$(cd "$1" && pwd)"
shift

node_dist="https://nodejs.org/dist/latest-v24.x"
version="$(node -p 'require(process.argv[1]).version' "$root/package.json")"
work="$(mktemp -d)"
trap 'rm -rf "${work:?}"' EXIT

sha256() {
  if command -v sha256sum >/dev/null; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d' ' -f1
}

# The build and the production dependencies, the same for every platform.
app="$work/app"
mkdir "$app"
cp -R "$root"/{package.json,package-lock.json,tsconfig.json,index.ts,src} "$app/"
(
  cd "$app"
  npm ci --ignore-scripts --no-audit --no-fund
  npx tsc
  npm prune --omit=dev --ignore-scripts --no-audit --no-fund
  # Only npm uses these links, and Windows' tar can't create links.
  rm -rf dist/src/test node_modules/.bin
  # Node.js doesn't load types or source maps.
  rm -rf node_modules/@types node_modules/undici-types
  find dist node_modules -type f \( -name '*.map' -o -name '*.d.ts' -o -name '*.d.cts' \
    -o -name '*.d.mts' -o -name '*.tsbuildinfo' \) -delete
  # npm prune leaves the empty folders of the scopes it removed.
  find node_modules -type d -empty -delete
)
links="$(find "$app" -type l)"
if [[ -n "$links" ]]; then
  echo "Windows can't extract these links:" >&2
  echo "$links" >&2
  exit 1
fi
native="$(find "$app/node_modules" -name '*.node')"
if [[ -n "$native" ]]; then
  echo "These dependencies are built for one platform only:" >&2
  echo "$native" >&2
  exit 1
fi

curl -fsSL --retry 3 "$node_dist/SHASUMS256.txt" -o "$work/SHASUMS256.txt"

for platform in "$@"; do
  case "$platform" in
    linux-x64) suffix=linux-x64.tar.gz ;;
    macos-arm64) suffix=darwin-arm64.tar.gz ;;
    win-x64 | win-arm64) suffix="$platform.zip" ;;
    *) echo "Unknown platform: $platform" >&2; exit 2 ;;
  esac
  read -r expected archive < <(grep -E " node-v[0-9.]+-$suffix\$" "$work/SHASUMS256.txt")
  curl -fsSL --retry 3 "$node_dist/$archive" -o "$work/$archive"
  if [[ "$(sha256 "$work/$archive")" != "$expected" ]]; then
    echo "$archive does not match its published checksum." >&2
    exit 1
  fi

  bundle="$work/$platform/toolbridge"
  mkdir -p "$bundle/node" "$bundle/docs"
  cp -R "$app"/{package.json,dist,node_modules} "$bundle/"
  cp "$root"/{config.json,.env.example,LICENSE,README.md} "$bundle/"
  cp "$root/docs/LEGACY.md" "$bundle/docs/"
  files="$root/scripts/release/files"
  node_dir="${archive%.tar.gz}"
  node_dir="${node_dir%.zip}"
  if [[ "$platform" == win-* ]]; then
    unzip -q "$work/$archive" "$node_dir/node.exe" "$node_dir/LICENSE" -d "$work"
    cp "$work/$node_dir"/{node.exe,LICENSE} "$bundle/node/"
    # Command Prompt and older Notepads want CRLF.
    sed $'s/$/\r/' "$files/toolbridge.cmd" > "$bundle/toolbridge.cmd"
    sed $'s/$/\r/' "$files/README-windows.txt" > "$bundle/README.txt"
  else
    tar -xzf "$work/$archive" -C "$work" "$node_dir/bin/node" "$node_dir/LICENSE"
    cp "$work/$node_dir"/{bin/node,LICENSE} "$bundle/node/"
    cp "$files/toolbridge.sh" "$bundle/toolbridge.sh"
    chmod +x "$bundle/toolbridge.sh"
    cp "$files/README-unix.txt" "$bundle/README.txt"
  fi

  if [[ "$(tar --version)" == *GNU* ]]; then owner=(--owner=0 --group=0); else owner=(--uid 0 --gid 0); fi
  target="$out/toolbridge-$version-$platform.tar.gz"
  COPYFILE_DISABLE=1 tar "${owner[@]}" -czf "$target" -C "$work/$platform" toolbridge
  echo "$target ($node_dir, $(du -h "$target" | cut -f1 | tr -d ' '))"
done
