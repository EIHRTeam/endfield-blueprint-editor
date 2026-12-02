#!/usr/bin/env bash
# Runs the packaged Windows program under Wine and checks the two things Wine can check:
# the `--serve` HTTP surface (page + prebaked sprites) and the `--self-test` recognition report.
#
#   desktop/wine_selfcheck.sh <wine-binary> <app-dir> <scratch-dir>
#
# Expects WINEPREFIX from the caller. The window/WebView2 surface cannot be verified here.
set -euo pipefail

wine="$1"
app="$2"
scratch="$3"
port="${SMOKE_PORT:-47690}"

export WINEDEBUG=-all
export BLUEPRINT_DESKTOP_DATA="$scratch/data"
rm -rf "$scratch"
mkdir -p "$BLUEPRINT_DESKTOP_DATA"

fail() { printf '自检失败：%s\n' "$1" >&2; exit 1; }

step() { printf '\n==> %s\n' "$1"; }

step "启动 --serve 并检查页面"
"$wine" "$app/EndfieldBlueprintEditor.exe" --serve --port "$port" >"$scratch/serve.log" 2>&1 &
server=$!
health="$scratch/health.json"
rm -f "$health"
for _ in $(seq 1 90); do
  sleep 1
  curl -fsS "http://127.0.0.1:$port/health" -o "$health" 2>/dev/null && break
  kill -0 "$server" 2>/dev/null || break
done
if [ ! -s "$health" ]; then
  kill "$server" 2>/dev/null || true
  tail -20 "$scratch/serve.log" >&2 || true
  tail -20 "$BLUEPRINT_DESKTOP_DATA/logs/app.log" >&2 2>/dev/null || true
  fail "打包后的程序没有在 127.0.0.1:$port 上响应"
fi
grep -Eq '"desktop"[[:space:]]*:[[:space:]]*true' "$health" || fail "健康检查没有报告 desktop：$(cat "$health")"
curl -fsS -o /dev/null "http://127.0.0.1:$port/" || fail "首页读取失败"
curl -fsS -o /dev/null "http://127.0.0.1:$port/baked/prebaked.bin" || fail "预合成素材读取失败"
echo "页面与预合成素材可读取：$(cat "$health")"
kill "$server" 2>/dev/null || true
wait "$server" 2>/dev/null || true

step "运行 --self-test"
report="$scratch/self-test.json"
rm -f "$report"
"$wine" "$app/EndfieldBlueprintEditor.exe" --self-test "$(winepath -w "$report" 2>/dev/null || printf '%s' "$report")" \
  >"$scratch/self-test.log" 2>&1 || true
if [ ! -f "$report" ]; then
  tail -30 "$scratch/self-test.log" >&2 || true
  fail "--self-test 没有生成报告"
fi
python3 - "$report" <<'PY'
import json, sys
report = json.load(open(sys.argv[1], encoding="utf-8"))
if not report.get("ok"):
    print(json.dumps(report, ensure_ascii=False)[:2000], file=sys.stderr)
    raise SystemExit("自检报告报告失败")
checks = report["checks"]
print(f"识别组件正常：{checks['sprites']['workers']} 个工作进程，视频 {checks['video']['backend']}，"
      f"用时 {report['seconds']:.1f} 秒")
PY
