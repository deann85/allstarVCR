#!/usr/bin/env bash
# Builds the allstarvcr .deb: dist/allstarvcr_<version>_all.deb
#
#   ./packaging/build-deb.sh [version]       (default: version from backend/package.json)
#
# Runs on any Debian/Ubuntu/Raspberry Pi OS machine with dpkg-deb and Node.js 20+ (npm), e.g. an
# ASL3 node: PATH=/opt/allstarvcr/node/bin:$PATH ./packaging/build-deb.sh 1.1.0
#
# The package is architecture "all": the web interface is prebuilt and the backend's npm packages
# are pure JavaScript. Node.js itself is not in the package; install.sh downloads the official
# build for the machine's CPU into /opt/allstarvcr/node (and the nightly updater keeps it current).
# Package contents: /usr/share/allstarvcr (the app + install scripts), the repository's signing key
# and apt source, so installed nodes keep receiving updates. postinst runs install.sh.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$ROOT"
VERSION=${1:-$(node -p "require('./backend/package.json').version")}
[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+([~+.-][0-9A-Za-z.~+-]+)?$ ]] || { echo "Bad version: $VERSION"; exit 1; }
for c in dpkg-deb node npm curl python3 sha256sum; do command -v "$c" >/dev/null || { echo "Missing $c"; exit 1; }; done
KEYRING="$ROOT/packaging/allstarvcr-archive-keyring.gpg"
[[ -s "$KEYRING" ]] || { echo "Missing $KEYRING. Create the repository key first: ./packaging/repo-key.sh create"; exit 1; }
# Payload sanity: never package settings or data.
[[ ! -e backend/.env && ! -e .env ]] || echo "note: a local .env exists; it is NOT packaged"

stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
pkg="$stage/pkg"
share="$pkg/usr/share/allstarvcr"
mkdir -p "$share/backend" "$pkg/DEBIAN" "$pkg/usr/share/keyrings" "$pkg/etc/apt/sources.list.d" "$pkg/usr/share/doc/allstarvcr"

echo "==> Building the web interface"
(cd frontend && npm ci --no-audit --no-fund --loglevel=error && npm run build)

echo "==> Staging allstarVCR $VERSION"
cp -a backend/server.js backend/package.json backend/package-lock.json backend/src backend/public "$share/backend/"
node -e '
  const f = process.argv[1], p = require(f);
  p.version = process.argv[2];
  require("fs").writeFileSync(f, JSON.stringify(p, null, 2) + "\n");' "$share/backend/package.json" "$VERSION"
(cd "$share/backend" && npm ci --omit=dev --no-audit --no-fund --loglevel=error)
# Native add-ons would tie the package to one CPU; this package must stay architecture "all".
if find "$share/backend/node_modules" -name '*.node' | grep -q .; then echo "refusing: native .node modules found"; exit 1; fi
cp -a install.sh setup.sh .env.example "$share/"
mkdir -p "$share/deploy" "$share/bin"
cp -a deploy/allstarvcr.service.example deploy/allstarvcr-update.path.example deploy/allstarvcr-node.path.example "$share/deploy/"
cp -a bin/update-dashboard.sh bin/node-manage.sh bin/wg44.sh bin/asl-regmode.sh bin/allstarvcr-check.sh bin/cron-import.sh bin/support-session.sh bin/hamvcr-addon.sh bin/term-pty.py bin/clock-guard.sh bin/support-keys.pub "$share/bin/"
chmod 755 "$share/install.sh" "$share/setup.sh" "$share/bin/update-dashboard.sh" "$share/bin/node-manage.sh" "$share/bin/wg44.sh" "$share/bin/asl-regmode.sh" "$share/bin/allstarvcr-check.sh" "$share/bin/cron-import.sh" "$share/bin/support-session.sh" "$share/bin/hamvcr-addon.sh" "$share/bin/term-pty.py" "$share/bin/clock-guard.sh"
echo "$VERSION" >"$share/VERSION"

# yt-dlp for the TV station's "Add from YouTube" (backend/src/youtube.js), so nodes never fetch it
# themselves: the platform-independent zipapp (runs on the system's python3 3.11+) plus yt-dlp-ejs,
# the YouTube challenge solver it runs on the dashboard's Node.js. Pinned versions, checked against
# these SHA-256 sums (yt-dlp's SHA2-256SUMS file, PyPI). To update: change the versions and sums.
YTDLP_VERSION=2026.12.06
YTDLP_SHA256=72dc239eb5d7706361f166198753981d5353ef2d44672d0a5034a57ce595b26d
EJS_WHEEL_URL=https://files.pythonhosted.org/packages/96/5b/283da7401a1450e3da44781dc95c6877ffb66769094e4cccf2a3f5443a66/yt_dlp_ejs-0.9.0-py3-none-any.whl
EJS_SHA256=26645e3c6ef8cf9fe1ecd99fbbc56c4e2571ee00d0e405bf042b8ceeed55659b
echo "==> Adding yt-dlp $YTDLP_VERSION"
ytd="$pkg/usr/lib/allstarvcr/yt-dlp"
mkdir -p "$ytd/python" "$pkg/usr/share/doc/allstarvcr/yt-dlp"
curl -fsSL --retry 3 -o "$stage/yt-dlp" "https://github.com/yt-dlp/yt-dlp/releases/download/$YTDLP_VERSION/yt-dlp"
echo "$YTDLP_SHA256  $stage/yt-dlp" | sha256sum -c --quiet || { echo "yt-dlp checksum mismatch"; exit 1; }
curl -fsSL --retry 3 -o "$stage/ejs.whl" "$EJS_WHEEL_URL"
echo "$EJS_SHA256  $stage/ejs.whl" | sha256sum -c --quiet || { echo "yt-dlp-ejs checksum mismatch"; exit 1; }
install -m 755 "$stage/yt-dlp" "$ytd/yt-dlp"
python3 -m zipfile -e "$stage/ejs.whl" "$ytd/python/"
[[ -f "$ytd/python/yt_dlp_ejs/yt/solver/lib.min.js" ]] || { echo "yt-dlp-ejs: solver missing"; exit 1; }
cp "$ytd"/python/yt_dlp_ejs-*.dist-info/licenses/LICENSE "$pkg/usr/share/doc/allstarvcr/yt-dlp/LICENSE.yt-dlp-ejs"
echo "yt-dlp $YTDLP_VERSION (Unlicense, https://github.com/yt-dlp/yt-dlp) and yt-dlp-ejs (see LICENSE.yt-dlp-ejs)" >"$pkg/usr/share/doc/allstarvcr/yt-dlp/README"

# apt source + key, so the node keeps getting updates (the source file is a conffile: local edits are kept).
install -m 644 "$KEYRING" "$pkg/usr/share/keyrings/allstarvcr-archive-keyring.gpg"
install -m 644 packaging/allstarvcr.sources "$pkg/etc/apt/sources.list.d/allstarvcr.sources"
cp README.md "$pkg/usr/share/doc/allstarvcr/README.md"

# ---------------------------------------------------------------- control files
installed_kb=$(du -sk "$pkg" | cut -f1)
cat >"$pkg/DEBIAN/control" <<EOF
Package: allstarvcr
Version: $VERSION
Architecture: all
Maintainer: allstarVCR <apt@allstarvcr.com>
Installed-Size: $installed_kb
Depends: bash, curl, tar, xz-utils, ca-certificates, openssl, lame, sox, systemd, systemd-timesyncd | time-daemon
Recommends: unattended-upgrades, python3 (>= 3.11)
Suggests: asl3-tts, libsox-fmt-mp3
Section: hamradio
Priority: optional
Homepage: https://allstarvcr.com
Description: allstarVCR dashboard for AllStarLink 3 nodes
 Web dashboard for an AllStarLink 3 node: live status, connect/monitor,
 favorites, a connection scheduler, a net guide with QSO1 sync, a net
 recorder, live listening in the browser and a public schedule widget.
 .
 Installs to /opt/allstarvcr and runs as the asterisk user. Settings,
 schedules and recordings are kept across upgrades.
EOF
echo "/etc/apt/sources.list.d/allstarvcr.sources" >"$pkg/DEBIAN/conffiles"
# Nothing group/world-writable, whatever the build machine's umask (files 644, dirs and scripts 755).
chmod -R u=rwX,go=rX "$pkg"
install -m 755 packaging/debian/postinst packaging/debian/prerm "$pkg/DEBIAN/"

mkdir -p dist
out="dist/allstarvcr_${VERSION}_all.deb"
dpkg-deb --root-owner-group -Zxz --build "$pkg" "$out" >/dev/null
echo "Built $out ($(du -h "$out" | cut -f1))"
