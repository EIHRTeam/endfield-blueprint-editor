#!/usr/bin/env bash
# Build the portable Windows desktop ZIP on Linux.
#
# The page and the prebaked sprites are produced natively (Node + Pillow). PyInstaller cannot
# cross-compile, so the freezing step runs a **Windows** build of CPython under a portable Wine —
# Wine 10+ is required, because numpy 2.5 crashes on Wine 9 (`ucrtbase.dll.crealf`).
#
# Everything is cached under build/desktop/, so a second run only redoes the changed steps.
#
# Requirements:
#   - Node.js 22.12+ with pnpm (same as desktop/build_windows.ps1)
#   - python3 with Pillow 12.2.0 (scripts/prebake_desktop.py) — scripts/../.venv-linux or system
#   - network access for the first run (Wine ~100 MB, CPython ~11 MB, wheels ~80 MB)
#     set HTTPS_PROXY/HTTP_PROXY when the machine needs a proxy
#
# Usage:
#   desktop/build_windows_on_linux.sh            # full build into release/
#   desktop/build_windows_on_linux.sh --check    # verify the toolchain only
#   desktop/build_windows_on_linux.sh --skip-web # reuse the existing dist-desktop/
#
# What it cannot do: verify the window. Wine has no WebView2, so the packaged program is checked
# through `--serve` and `--self-test`; the GUI still needs a real Windows 10/11 machine.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

WINE_VERSION="${WINE_VERSION:-11.23}"
PY_VERSION="${WINDOWS_PYTHON_VERSION:-3.12.10}"
WORK="build/desktop"
WINE_DIR="$WORK/wine-$WINE_VERSION"
PY_DIR="$WORK/python-$PY_VERSION-embed"
OUT="$WORK/pyinstaller"
APP_DIR="$OUT/dist/EndfieldBlueprintEditor"
RELEASE="release"
PYTHON="${PYTHON:-python3}"
CHECK_ONLY=""
SKIP_WEB=""
for argument in "$@"; do
  case "$argument" in
    --check) CHECK_ONLY=1 ;;
    --skip-web) SKIP_WEB=1 ;;
    *) echo "未知参数：$argument" >&2; exit 2 ;;
  esac
done

step() { printf '\n==> %s\n' "$1"; }
fail() { printf '\n打包失败：%s\n' "$1" >&2; exit 1; }

step "检查工具"
command -v node >/dev/null || fail "找不到 Node.js 22.12+"
command -v pnpm >/dev/null || fail "找不到 pnpm"
command -v curl >/dev/null || fail "找不到 curl"
command -v unzip >/dev/null || fail "找不到 unzip"
[ -x ".venv-linux/bin/python" ] && PYTHON=".venv-linux/bin/python"
"$PYTHON" -c 'import PIL' 2>/dev/null || fail "$PYTHON 缺少 Pillow"
echo "Node.js $(node --version) · $("$PYTHON" --version) · $("$PYTHON" -c 'import PIL; print("Pillow", PIL.__version__)')"
if [ -n "$CHECK_ONLY" ]; then
  echo "工具链完整（未构建）。"
  exit 0
fi

VERSION="$("$PYTHON" -c 'import re,pathlib; print(re.search(r"^VERSION = \"([0-9.]+)\"", pathlib.Path("desktop/app.py").read_text("utf-8"), re.M).group(1))')"
echo "终末地蓝图编辑器 桌面版 $VERSION"
mkdir -p "$WORK" "$RELEASE"

if [ -z "$SKIP_WEB" ]; then
  step "安装前端依赖"
  pnpm install --frozen-lockfile

  step "构建桌面版页面（dist-desktop）"
  pnpm exec vite build --mode desktop

  step "预先合成编辑器素材（约 1–2 分钟）"
  "$PYTHON" scripts/prebake_desktop.py dist-desktop
fi
[ -f dist-desktop/baked/prebaked.json ] || fail "dist-desktop/baked/prebaked.json 不存在"

step "准备便携 Wine $WINE_VERSION"
if [ ! -x "$WINE_DIR/bin/wine" ]; then
  tarball="$WORK/wine-$WINE_VERSION.tar.xz"
  [ -f "$tarball" ] || curl -fL --retry 3 -o "$tarball" \
    "https://github.com/Kron4ek/Wine-Builds/releases/download/$WINE_VERSION/wine-$WINE_VERSION-amd64.tar.xz"
  mkdir -p "$WINE_DIR"
  # --no-same-owner: the archive carries the builder's uid, which user namespaces reject.
  tar --no-same-owner -xf "$tarball" -C "$WINE_DIR" --strip-components=1
fi
"$WINE_DIR/bin/wine" --version | grep -q 'wine-' || fail "便携 Wine 无法运行"
export WINEPREFIX="$ROOT/$WORK/wine-prefix"
export WINEDEBUG=-all
# wineserver wants a writable /run/user/<uid>; containers and sandboxes often mount it read-only,
# and a private mount namespace is enough to give it one.
if ! "$WINE_DIR/bin/wine" cmd /c ver >/dev/null 2>&1; then
  if [ -z "${BPE_WINE_NS:-}" ] && command -v unshare >/dev/null 2>&1; then
    echo "wineserver 需要可写的 /run/user/$(id -u)，改用用户命名空间重跑"
    export BPE_WINE_NS=1
    exec unshare -rm bash -c 'mount -t tmpfs tmpfs "/run/user/$(id -u)" 2>/dev/null || true; exec "$@"' _ \
      bash "$0" "$@"
  fi
  fail "Wine 无法启动（wineserver 需要可写的 /run/user/$(id -u)）"
fi
mkdir -p "$WINEPREFIX"
"$WINE_DIR/bin/wine" wineboot -i >/dev/null 2>&1 || true

step "准备 Windows CPython $PY_VERSION（embeddable）"
if [ ! -x "$PY_DIR/python.exe" ]; then
  arch="$WORK/python-$PY_VERSION-embed-amd64.zip"
  [ -f "$arch" ] || curl -fL --retry 3 -o "$arch" \
    "https://www.python.org/ftp/python/$PY_VERSION/python-$PY_VERSION-embed-amd64.zip"
  rm -rf "$PY_DIR"
  unzip -q "$arch" -d "$PY_DIR"
  # Without this line the embeddable interpreter ignores site-packages, i.e. every pip install.
  # The file ships with CRLF line endings, so the pattern must not anchor on `$`.
  sed -i 's/#import site/import site/' "$PY_DIR"/python*._pth
  if [ ! -f "$PY_DIR/get-pip.py" ]; then
    curl -fL --retry 3 -o "$PY_DIR/get-pip.py" https://bootstrap.pypa.io/get-pip.py
  fi
  "$WINE_DIR/bin/wine" "$PY_DIR/python.exe" "$PY_DIR/get-pip.py" --no-warn-script-location
  "$WINE_DIR/bin/wine" "$PY_DIR/python.exe" -m pip install --disable-pip-version-check -q setuptools wheel
fi
"$WINE_DIR/bin/wine" "$PY_DIR/python.exe" -V || fail "Wine 中的 CPython 无法运行"

step "安装 Windows 依赖（首次较慢）"
# --no-build-isolation: the embeddable interpreter has no venv, so build backends must come from
# the packages installed above rather than from a fresh isolated environment.
"$WINE_DIR/bin/wine" "$PY_DIR/python.exe" -m pip install --disable-pip-version-check -q \
  --no-build-isolation -r desktop/requirements.txt

step "PyInstaller（onedir，与 Windows 脚本相同的 spec）"
# The spec writes build/desktop/version_info.txt, so the tree must be writable.
"$WINE_DIR/bin/wine" "$PY_DIR/python.exe" -m PyInstaller --noconfirm --clean --log-level WARN \
  --distpath "$OUT/dist" --workpath "$OUT/work" desktop/app.spec
[ -f "$APP_DIR/EndfieldBlueprintEditor.exe" ] || fail "PyInstaller 没有生成 $APP_DIR/EndfieldBlueprintEditor.exe"

step "自检：--serve 与 --self-test"
bash desktop/wine_selfcheck.sh "$WINE_DIR/bin/wine" "$APP_DIR" "$WORK/selfcheck"

step "生成免安装 ZIP"
ZIP="$RELEASE/EndfieldBlueprintEditor-$VERSION-portable.zip"
rm -f "$ZIP"
"$PYTHON" - "$APP_DIR" "$ZIP" <<'PY'
import pathlib, sys, zipfile
app, out = pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2])
with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as archive:
    for path in sorted(app.rglob("*")):
        if path.is_file():
            archive.write(path, path.relative_to(app.parent).as_posix())
size = sum(p.stat().st_size for p in app.rglob("*") if p.is_file())
print(f"{out}  {out.stat().st_size / 2**20:.0f} MB（解压后 {size / 2**20:.0f} MB）")
PY

step "完成"
echo "产物：$ZIP"
