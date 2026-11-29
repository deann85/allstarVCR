#!/usr/bin/env bash
# Builds the Windows Node Builder zip: windows/dist/allstarVCR-NodeBuilder-<version>.zip
#
#   ./windows/build-package.sh
#
# The app payload is `git archive HEAD`: committed files only, so a local .env (passwords) or
# data/ can never end up in it. Commit your changes first.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$ROOT"
[[ -z "$(git status --porcelain -- backend frontend deploy install.sh setup.sh .env.example)" ]] \
  || echo "warning: uncommitted changes are NOT included (payload = last commit)" >&2
ver=$(git describe --tags --always --dirty 2>/dev/null || git rev-parse --short HEAD)
out="$ROOT/windows/dist"
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
pkg="$stage/allstarVCR-NodeBuilder"
mkdir -p "$pkg" "$out"
git -c core.autocrlf=false -c core.eol=lf archive --format=tar.gz -o "$pkg/allstarvcr-app.tar.gz" HEAD
# Payload sanity: never ship settings files.
if tar -tzf "$pkg/allstarvcr-app.tar.gz" | grep -E '(^|/)\.env$|(^|/)\.env\.(bak|before)|^data/'; then
  echo "refusing: secret or data files in the payload" >&2; exit 1
fi
cp windows/NodeBuilder.ps1 windows/Start-NodeBuilder.cmd windows/Start-NodeBuilder.js windows/firstrun.sh.template windows/allstarvcr.ico "$pkg/"
cp windows/README.md "$pkg/README.md"
echo "$ver" >"$pkg/VERSION.txt"
zip="$out/allstarVCR-NodeBuilder-$ver.zip"
rm -f "$zip"
python3 - "$stage" "$zip" <<'PY'
import os, sys, zipfile
stage, dest = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(dest, 'w', zipfile.ZIP_DEFLATED) as z:
    for base, _, files in os.walk(stage):
        for f in sorted(files):
            p = os.path.join(base, f)
            z.write(p, os.path.relpath(p, stage))
PY
echo "Built $zip ($(du -h "$zip" | cut -f1)), payload $(du -h "$pkg/allstarvcr-app.tar.gz" | cut -f1)"
