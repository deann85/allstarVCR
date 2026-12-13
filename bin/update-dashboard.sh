#!/usr/bin/env bash
# Nightly, non-breaking self-update for allstarVCR.
# Run as root by <service>-update.timer (installed by install.sh, which sets PREFIX/SERVICE/RUN_USER),
# or by <service>-update.path when the operator clicks "Update now" in the dashboard.
#
#  - allstarVCR releases: if the allstarVCR apt repository is configured
#    (/etc/apt/sources.list.d/allstarvcr.sources), installs a newer allstarvcr package. This also
#    adopts installs made with install.sh. Packaged installs get their npm packages from releases,
#    so the npm step below is skipped for them.
#  - Node.js: newest release of the SAME major line (e.g. 22.x), SHA-256 verified.
#  - npm packages: minor/patch releases within the same major version (package.json uses ^ ranges;
#    under semver those must not break anything) and `npm audit fix` WITHOUT --force, which only
#    applies semver-compatible fixes. New major versions are never installed automatically.
#  - Restarts the dashboard only if something changed, then health-checks it and rolls back if
#    it doesn't come up.
#  - Does nothing while a recording is in progress (tries again the next night).
#
# Writes a summary to $PREFIX/data/update-status.json, which the dashboard shows.
set -uo pipefail

PREFIX=${PREFIX:-/opt/allstarvcr}
SERVICE=${SERVICE:-allstarvcr}
RUN_USER=${RUN_USER:-asterisk}
NODE_DIR="$PREFIX/node"
APP="$PREFIX/app"
STATUS="$PREFIX/data/update-status.json"
export PATH="$NODE_DIR/bin:$PATH"
PORT=$(grep -E '^(APP_PORT|PORT)=' "$PREFIX/.env" 2>/dev/null | head -1 | cut -d= -f2 | tr -d "'\" ")
PORT=${PORT:-8080}

log() { echo "[update] $*"; }
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

# write_status <result> <message> [changes...]
write_status() {
  local result=$1 message=$2
  shift 2
  BETA_NOTE=${BETA_NOTE:-} "$NODE_DIR/bin/node" - "$STATUS" "$result" "$message" "$@" <<'JS'
const fs = require('fs');
const [file, result, message, ...changes] = process.argv.slice(2);
const betaNote = process.env.BETA_NOTE || '';
let prev = {};
try { prev = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
const now = new Date().toISOString();
const s = { lastRun: now, result, message, nodeVersion: process.version, changes, lastChange: prev.lastChange || null, audit: prev.audit || null, ...(betaNote ? { betaNote } : {}) };
if (result === 'updated') s.lastChange = { at: now, changes };
try { s.audit = JSON.parse(fs.readFileSync(file + '.audit', 'utf8')); fs.unlinkSync(file + '.audit'); } catch {}
fs.writeFileSync(file, JSON.stringify(s, null, 2));
JS
  chown "$RUN_USER:$RUN_USER" "$STATUS" 2>/dev/null || true
  log "$result: $message"
}

# An "Update now" request from the dashboard (consume it first, so the path unit doesn't re-trigger).
REQUEST="$PREFIX/data/update-request"
trigger=nightly
[[ -e "$REQUEST" ]] && trigger=manual
rm -f "$REQUEST"

# ---------------------------------------------------------------- skip while recording
if "$NODE_DIR/bin/node" -e "const d=require('$PREFIX/data/db.json');process.exit((d.recordings||[]).some(r=>r.status==='recording')?0:1)" 2>/dev/null; then
  if [[ $trigger == manual ]]; then write_status skipped "A recording is in progress; click Update now again when it ends"
  else write_status skipped "A recording is in progress; trying again tomorrow night"; fi
  exit 0
fi

changes=()
node_changed=0
app_changed=0
release_changed=0

# ---------------------------------------------------------------- allstarVCR release (apt)
SOURCES=/etc/apt/sources.list.d/allstarvcr.sources
# A source parked by the first boot because the repository didn't answer yet (apt doesn't read it, so
# `apt update` shows no errors). The first night the repository answers, it is turned on: hands off.
PARKED=/etc/allstarvcr/allstarvcr.sources
pkg_installed() { [[ "$(dpkg-query -W -f='${db:Status-Status}' allstarvcr 2>/dev/null)" == installed ]]; }
if [[ ! -f "$SOURCES" && -f "$PARKED" ]]; then
  if apt-get -qq -o Dir::Etc::SourceList="$PARKED" -o Dir::Etc::SourceParts=- -o APT::Get::List-Cleanup=0 update 2>/dev/null &&
     # apt-cache only reads lists of configured sources: ask with the parked one, or it never sees the package.
     apt-cache -o Dir::Etc::SourceList="$PARKED" -o Dir::Etc::SourceParts=- policy allstarvcr 2>/dev/null | grep -q 'Candidate: [0-9]'; then
    install -m 644 "$PARKED" "$SOURCES" && rm -f "$PARKED"
    log "The allstarVCR repository answers: updates now come from it"
    changes+=("allstarVCR updates: repository turned on")
  else
    log "The allstarVCR repository isn't available yet; checking again next time"
  fi
fi
# Beta testers (Updates > Beta testing): the repository's beta suite too, so betas and releases both
# count and the newest wins.
BETA_SOURCES=/etc/apt/sources.list.d/allstarvcr-beta.sources
if [[ -f "$SOURCES" ]]; then
  # Refresh only our repository's index (fast; leaves the OS's lists to unattended-upgrades).
  parts="$tmp/apt-sources"
  mkdir -p "$parts"
  ln -s "$SOURCES" "$parts/"
  [[ -f "$BETA_SOURCES" ]] && ln -s "$BETA_SOURCES" "$parts/"
  apt_ok=0
  apt_out=$(apt-get -qq -o Dir::Etc::SourceList=/dev/null -o Dir::Etc::SourceParts="$parts" -o APT::Get::List-Cleanup=0 update 2>&1)
  apt_rc=$?
  [[ -n "$apt_out" ]] && printf '%s\n' "$apt_out"
  if (( apt_rc == 0 )) && ! grep -q '/dists/beta.* 401' <<<"$apt_out"; then
    apt_ok=1
  elif [[ -f "$BETA_SOURCES" ]]; then
    # The beta suite refused us (code removed or mistyped?) or is unreachable: still get normal releases,
    # and say so on the Updates card (otherwise "Update now" looks like it did nothing).
    if grep -q '401' <<<"$apt_out"; then
      BETA_NOTE="the beta channel refused this node's beta code (wrong or removed), so only releases were checked: rejoin under Beta testing with your code"
    else
      BETA_NOTE="the beta channel could not be reached, so only releases were checked"
    fi
    log "Beta builds aren't available to this node right now: $BETA_NOTE"
    rm -f "$parts/$(basename "$BETA_SOURCES")"
    apt-get -qq -o Dir::Etc::SourceList=/dev/null -o Dir::Etc::SourceParts="$parts" -o APT::Get::List-Cleanup=0 update && apt_ok=1
  fi
  if (( apt_ok )); then
    inst=$(pkg_installed && dpkg-query -W -f='${Version}' allstarvcr || true)
    # The newest version in exactly the suites just refreshed (not an older beta list left from before).
    cand=$(apt-cache -o Dir::Etc::SourceList=/dev/null -o Dir::Etc::SourceParts="$parts" policy allstarvcr 2>/dev/null | awk '/Candidate:/ { print $2 }')
    if [[ -n "$cand" && "$cand" != "(none)" ]] && { [[ -z "$inst" ]] || dpkg --compare-versions "$cand" gt "$inst"; }; then
      log "allstarVCR ${inst:-(installed by install.sh)} -> $cand"
      rm -rf "$PREFIX/app.prev-release"
      [[ -d "$APP" ]] && cp -a "$APP" "$PREFIX/app.prev-release"
      # postinst runs install.sh, which keeps .env/data and restarts the dashboard.
      if DEBIAN_FRONTEND=noninteractive apt-get install -y -q -o Dpkg::Options::=--force-confold "allstarvcr=$cand"; then
        release_changed=1
        changes+=("allstarVCR ${inst:-(install.sh)} -> $cand")
      else
        log "Installing allstarVCR $cand failed; keeping the current version"
        changes+=("allstarVCR $cand failed to install")
      fi
    fi
  else
    log "Could not reach the allstarVCR repository"
    # Installed from the card (not the package) and the repository isn't there yet: park the source so
    # `apt update` and the nightly OS updates stop showing errors for it. It is turned on again the
    # first night the repository answers (above). A packaged install keeps it (dpkg owns that file).
    if ! pkg_installed; then
      install -d -m 755 "$(dirname "$PARKED")" && mv -f "$SOURCES" "$PARKED" &&
        log "Parked the allstarVCR apt source until the repository answers"
    fi
  fi
fi
packaged=0
pkg_installed && packaged=1

# ---------------------------------------------------------------- add-on: hamVCR (Settings -> Add-ons)
# A separate program with its own service; updating it never restarts or rolls back the dashboard.
if [[ -x "$PREFIX/bin/hamvcr-addon.sh" ]] && [[ $(dpkg-query -W -f='${Status}' hamvcr 2>/dev/null) == *'ok installed' ]]; then
  log "$(TOKEN_DEST="$PREFIX/data/hamvcr-token" TOKEN_OWNER="$RUN_USER" bash "$PREFIX/bin/hamvcr-addon.sh" upgrade 2>&1 | tail -n 1)"
fi

# ---------------------------------------------------------------- Node.js (same major only)
cur=$("$NODE_DIR/bin/node" -v)
major=${cur#v}
major=${major%%.*}
case "$(dpkg --print-architecture)" in
  amd64) narch=x64 ;; arm64) narch=arm64 ;; armhf) narch=armv7l ;; *) narch= ;;
esac
base="https://nodejs.org/dist/latest-v${major}.x"
if [[ -n "$narch" ]] && curl -fsSL --max-time 60 "$base/SHASUMS256.txt" -o "$tmp/SHASUMS256.txt"; then
  file=$(grep -oE "node-v[0-9.]+-linux-$narch\.tar\.xz" "$tmp/SHASUMS256.txt" | head -1)
  latest=${file#node-}
  latest=${latest%%-linux*}
  if [[ -n "$latest" && "$latest" != "$cur" && "$(printf '%s\n%s\n' "$cur" "$latest" | sort -V | tail -1)" == "$latest" ]]; then
    log "Node.js $cur -> $latest"
    if curl -fsSL --max-time 600 "$base/$file" -o "$tmp/$file" && (cd "$tmp" && grep " $file\$" SHASUMS256.txt | sha256sum -c - >/dev/null); then
      rm -rf "$PREFIX/node.new" && mkdir -p "$PREFIX/node.new"
      if tar -xJf "$tmp/$file" -C "$PREFIX/node.new" --strip-components=1 && "$PREFIX/node.new/bin/node" -v >/dev/null; then
        rm -rf "$PREFIX/node.prev"
        mv "$NODE_DIR" "$PREFIX/node.prev" && mv "$PREFIX/node.new" "$NODE_DIR"
        chown -R root:root "$NODE_DIR"
        node_changed=1
        changes+=("Node.js ${cur#v} -> ${latest#v}")
      else
        rm -rf "$PREFIX/node.new"
        log "Node.js $latest failed to unpack; keeping $cur"
      fi
    else
      log "Node.js $latest download or checksum failed; keeping $cur"
    fi
  fi
else
  log "Could not check nodejs.org for updates"
fi

# ---------------------------------------------------------------- npm packages (non-breaking)
# Not for packaged installs: their npm packages belong to the release (dpkg owns those files).
pkg_changes=
if [[ $packaged -eq 0 ]]; then
rm -rf "$PREFIX/app.prev"
cp -a "$APP" "$PREFIX/app.prev"
(
  cd "$APP" || exit 1
  npm update --omit=dev --no-audit --no-fund --loglevel=error
  npm audit fix --omit=dev --no-fund --loglevel=error >/dev/null 2>&1 || true # non-zero when unfixable issues remain
  npm audit --omit=dev --json 2>/dev/null | "$NODE_DIR/bin/node" -e '
    let j={};try{j=JSON.parse(require("fs").readFileSync(0,"utf8"))}catch{}
    const v=(j.metadata&&j.metadata.vulnerabilities)||{};
    require("fs").writeFileSync(process.argv[1], JSON.stringify({at:new Date().toISOString(),...v}));' "$STATUS.audit"
) || log "npm step reported a problem"
pkg_changes=$("$NODE_DIR/bin/node" - "$PREFIX/app.prev/package-lock.json" "$APP/package-lock.json" <<'JS'
const fs = require('fs');
const read = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')).packages || {}; } catch { return {}; } };
const [a, b] = process.argv.slice(2).map(read);
const out = [];
for (const [k, v] of Object.entries(b)) {
  if (!k.startsWith('node_modules/')) continue;
  const name = k.slice('node_modules/'.length);
  const old = a[k]?.version;
  if (old !== v.version) out.push(`${name} ${old || '(new)'} -> ${v.version}`);
}
console.log(out.join('\n'));
JS
)
fi # packaged
if [[ -n "$pkg_changes" ]]; then
  app_changed=1
  while IFS= read -r line; do changes+=("$line"); done <<<"$pkg_changes"
  chown -R root:root "$APP"
fi

# ---------------------------------------------------------------- restart + health check / rollback
version=$(cat "$APP/VERSION" 2>/dev/null || "$NODE_DIR/bin/node" -p "require('$APP/package.json').version" 2>/dev/null || echo '?')
if [[ $node_changed -eq 0 && $app_changed -eq 0 && $release_changed -eq 0 ]]; then
  rm -rf "$PREFIX/app.prev"
  if [[ ${#changes[@]} -gt 0 ]]; then write_status error "Update failed; still on allstarVCR $version" "${changes[@]}"; exit 1; fi
  write_status ok "Already up to date (allstarVCR $version, Node.js ${cur#v})"
  exit 0
fi

healthy() {
  for _ in $(seq 1 30); do
    curl -fs --max-time 2 "http://127.0.0.1:$PORT/api/health" >/dev/null && return 0
    sleep 1
  done
  return 1
}

if ! systemctl is-active --quiet "$SERVICE"; then
  write_status updated "Updated while the dashboard was stopped; it will use the new version when started" "${changes[@]}"
  exit 0
fi

systemctl restart "$SERVICE"
if healthy; then
  rm -rf "$PREFIX/app.prev-release"
  write_status updated "Updated and restarted (allstarVCR $version)" "${changes[@]}"
  exit 0
fi

log "Dashboard did not come back after the update; rolling back"
if [[ $node_changed -eq 1 && -d "$PREFIX/node.prev" ]]; then
  rm -rf "$NODE_DIR" && mv "$PREFIX/node.prev" "$NODE_DIR"
fi
if [[ $app_changed -eq 1 && -d "$PREFIX/app.prev" ]]; then
  rm -rf "$APP" && mv "$PREFIX/app.prev" "$APP"
fi
if [[ $release_changed -eq 1 && -d "$PREFIX/app.prev-release" ]]; then
  # The previous release's files go back; dpkg still lists the new version, so the next run
  # won't retry it. Publishing a fixed release (higher version) installs normally.
  rm -rf "$APP" && mv "$PREFIX/app.prev-release" "$APP"
fi
systemctl restart "$SERVICE"
if healthy; then
  write_status rolled-back "An update stopped the dashboard from starting, so it was rolled back" "${changes[@]}"
else
  write_status error "Rolled back, but the dashboard still isn't responding; check: journalctl -u $SERVICE" "${changes[@]}"
fi
exit 1
