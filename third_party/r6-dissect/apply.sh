#!/usr/bin/env bash
# Clone r6-dissect at the pinned commit into .cache/r6-dissect, apply the patch
# series, then build the CLI and the shared library and run the tests.
#
#   bash third_party/r6-dissect/apply.sh
#
# Needs git and Go 1.23+ (`go` on PATH, $GO, or .cache/tools/go). The shared
# library needs cgo: a C compiler for the host, or on Windows a MinGW-w64
# compiler ($CC, x86_64-w64-mingw32-gcc/-clang on PATH, or
# .cache/tools/llvm-mingw-*/bin); without one it is skipped.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="$(cd "$here/../.." && pwd)"
pin="$(tr -d '[:space:]' < "$here/UPSTREAM")"
url="https://github.com/redraskal/r6-dissect.git"
dest="${R6_DISSECT_DIR:-$root/.cache/r6-dissect}"

# Go: $GO, then PATH, then the repo-local toolchain.
if [ -z "${GO:-}" ]; then
  if command -v go > /dev/null 2>&1; then
    GO=go
  elif [ -x "$root/.cache/tools/go/bin/go" ] || [ -x "$root/.cache/tools/go/bin/go.exe" ]; then
    export GOROOT="$root/.cache/tools/go"
    export PATH="$GOROOT/bin:$PATH"
    GO=go
  else
    echo "Go not found: put it on PATH, set GO, or unpack it to .cache/tools/go" >&2
    exit 1
  fi
fi
export GOTOOLCHAIN=local

# Only replace a clone this script made and nobody has worked in since: the
# marker holds the commit it left (empty while it was still applying).
# R6_DISSECT_FORCE=1 replaces anything.
marker="$dest/.apply-sh"
if [ -e "$dest" ] && [ "${R6_DISSECT_FORCE:-}" != 1 ] && ! { [ -d "$dest" ] && [ -z "$(ls -A "$dest")" ]; }; then
  if [ ! -f "$marker" ]; then
    echo "$dest was not made by apply.sh: move it away or set R6_DISSECT_FORCE=1" >&2
    exit 1
  fi
  made="$(cat "$marker")"
  if [ -n "$made" ] && {
    [ "$(git -C "$dest" rev-parse HEAD 2> /dev/null)" != "$made" ] ||
      [ -n "$(git -C "$dest" status --porcelain 2> /dev/null)" ]
  }; then
    echo "$dest has commits or changes of its own: export them first (README.md, Updating the series)," >&2
    echo "or set R6_DISSECT_FORCE=1 to drop them" >&2
    exit 1
  fi
fi

echo "== r6-dissect $pin -> $dest"
rm -rf "$dest"
mkdir -p "$dest"
: > "$marker"
git -C "$dest" init -q
git -C "$dest" config core.autocrlf false
printf '%s\n' /.apply-sh /r6-dissect /r6-dissect.exe '/libr6dissect.*' >> "$dest/.git/info/exclude"
git -C "$dest" fetch -q --depth 1 "$url" "$pin"
git -C "$dest" checkout -q -b patched FETCH_HEAD

echo "== applying $(ls "$here"/patches/*.patch | wc -l | tr -d ' ') patches"
git -C "$dest" -c user.name="r6-dissect patches" -c user.email="patches@example.invalid" \
  am -q --committer-date-is-author-date "$here"/patches/*.patch
git -C "$dest" log --oneline "$pin"..HEAD
git -C "$dest" rev-parse HEAD > "$marker"

cd "$dest"
exe=""
case "$("$GO" env GOOS)" in windows) exe=".exe" ;; esac

echo "== go build"
"$GO" build ./...
"$GO" build -o "r6-dissect$exe" .

echo "== shared library"
goos="$("$GO" env GOOS)"
cc="${CC:-}"
if [ "$goos" = windows ] && [ -z "$cc" ]; then
  for c in x86_64-w64-mingw32-gcc x86_64-w64-mingw32-clang; do
    if command -v "$c" > /dev/null 2>&1; then cc="$c"; break; fi
  done
  if [ -z "$cc" ]; then
    for d in "$root"/.cache/tools/llvm-mingw-*/bin; do
      if [ -x "$d/x86_64-w64-mingw32-clang.exe" ] || [ -x "$d/x86_64-w64-mingw32-clang" ]; then
        export PATH="$d:$PATH"
        cc=x86_64-w64-mingw32-clang
        break
      fi
    done
  fi
fi
case "$goos" in windows) lib=libr6dissect.dll ;; darwin) lib=libr6dissect.dylib ;; *) lib=libr6dissect.so ;; esac
if [ -n "$cc" ]; then export CC="$cc"; fi
if [ "$goos" = windows ] && [ -z "$cc" ]; then
  echo "skipped: no MinGW-w64 C compiler (set CC)"
elif CGO_ENABLED=1 "$GO" build -trimpath -buildmode=c-shared -o "$lib" ./exports; then
  echo "built $dest/$lib"
else
  echo "shared library build failed" >&2
  exit 1
fi

echo "== go test"
"$GO" test ./...
