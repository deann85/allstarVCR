#!/bin/sh
# Builds the Node Builder installer on Linux: windows/dist/allstarVCR-NodeBuilder-Setup-<version>.exe
# The same installer as windows\build-installer.ps1 makes on Windows (Inno Setup, Raspberry Pi
# Imager bundled), compiled with Inno Setup 6 under Wine, and signed with jsign + Azure Artifact
# Signing.
#
#   sh windows/build-installer.sh 1.1.4            # signed (app key in ~/.config/azure-signing.env, or az login)
#   AVCR_NOSIGN=1 sh windows/build-installer.sh 1.1.4
#   sh windows/build-installer.sh 1.1.4 /path/to/imager_2.0.x.exe   # use this Imager installer
#
# Needs: git, curl, Wine, Java (jsign), openssl, and Inno Setup 6 installed in the Wine prefix
# $AVCR_WINBUILD/prefix (default ~/.cache/allstarvcr-winbuild/prefix), once:
#   WINEPREFIX=~/.cache/allstarvcr-winbuild/prefix xvfb-run -a wine innosetup-6.7.4.exe /VERYSILENT /SUPPRESSMSGBOXES /NORESTART /SP- /CURRENTUSER
# (from https://github.com/jrsoftware/issrc/releases/tag/is-6_7_4; xvfb-run because Setup needs a
# window handle even when silent, and a server has no display)
#
# The app payload is `git archive HEAD` (committed files only), as in build-package.sh.
# Signing settings (defaults are this project's account):
#   AVCR_SIGN_ENDPOINT  eus.codesigning.azure.net
#   AVCR_SIGN_ALIAS     <account>/<certificate profile>, default jasonwills/ftr4-public
#   AVCR_PUBLISHER      name on the certificate, default "Jason Wills"
# The uninstaller inside the setup is not signed (Inno signs it through a Windows command, which
# doesn't exist under Wine); the setup .exe and NodeBuilder.ps1 are.
set -eu
VER=${1:?usage: sh windows/build-installer.sh VERSION [imager.exe]}
IMAGER_IN=${2:-}
cd "$(dirname "$0")/.."
ROOT=$(pwd)
W=${AVCR_WINBUILD:-$HOME/.cache/allstarvcr-winbuild}
export WINEPREFIX="$W/prefix" WINEDEBUG=-all
ENDPOINT=${AVCR_SIGN_ENDPOINT:-eus.codesigning.azure.net}
ALIAS=${AVCR_SIGN_ALIAS:-jasonwills/ftr4-public}
PUBLISHER=${AVCR_PUBLISHER:-Jason Wills}
JSIGN_VER=7.6
JSIGN_SHA=6cf58aa080e7ff82656f320cff8d4a3bff30408df8766806dcba3740dd839fa5
JSIGN="$W/dl/jsign-$JSIGN_VER.jar"
mkdir -p "$W/dl"

die() { echo "build-installer: $*" >&2; exit 1; }

# ---------------------------------------------------------------- tools
ISCC=$(find "$WINEPREFIX/drive_c" -iname 'ISCC.exe' 2>/dev/null | head -n 1)
[ -n "$ISCC" ] || die "Inno Setup 6 is not installed in $WINEPREFIX. Install it once (see the top of this script)."
command -v java >/dev/null || die "java not found (jsign needs it)"
if [ ! -f "$JSIGN" ]; then
  curl -fsSL -o "$JSIGN.part" "https://repo1.maven.org/maven2/net/jsign/jsign/$JSIGN_VER/jsign-$JSIGN_VER.jar"
  mv "$JSIGN.part" "$JSIGN"
fi
echo "$JSIGN_SHA  $JSIGN" | sha256sum -c - >/dev/null || die "jsign checksum mismatch"

# Names on an Authenticode signature (subject CNs/Os). Reads the embedded certificates only; it
# does not verify the signature itself (Windows does that again when the installer runs Imager).
signers() {
  d=$(mktemp -d)
  cp "$1" "$d/f.exe"
  (cd "$d" && java -jar "$JSIGN" extract --format DER f.exe >/dev/null 2>&1) || true
  [ -f "$d/f.exe.sig" ] && openssl pkcs7 -inform DER -in "$d/f.exe.sig" -print_certs -noout 2>/dev/null | sed -n 's/^subject=//p'
  rm -rf "$d"
}

# A token for Azure Artifact Signing. With $AVCR_SIGN_ENV (default ~/.config/azure-signing.env, mode
# 600: AZURE_TENANT_ID, AZURE_CLIENT_ID, AZURE_CLIENT_SECRET of an app registration that has the
# "Artifact Signing Certificate Profile Signer" role), no interactive login is needed. Otherwise the
# Azure CLI login is used. The secret goes to curl on stdin, never on a command line.
SIGN_ENV=${AVCR_SIGN_ENV:-$HOME/.config/azure-signing.env}
sign_token() {
  if [ -f "$SIGN_ENV" ]; then
    case "$(stat -c %a "$SIGN_ENV")" in 600|400) ;; *) die "$SIGN_ENV must be readable only by you: chmod 600 $SIGN_ENV" ;; esac
    (
      # Read KEY=value lines without running the file (a typo must never echo the secret).
      val() { sed -n "s/^[[:space:]]*$1[[:space:]]*=[[:space:]]*//p" "$SIGN_ENV" | head -n 1 | sed "s/^[\"']//; s/[\"'][[:space:]]*\$//; s/[[:space:]]*\$//"; }
      AZURE_TENANT_ID=$(val AZURE_TENANT_ID); AZURE_CLIENT_ID=$(val AZURE_CLIENT_ID); AZURE_CLIENT_SECRET=$(val AZURE_CLIENT_SECRET)
      [ -n "$AZURE_TENANT_ID" ] && [ -n "$AZURE_CLIENT_ID" ] && [ -n "$AZURE_CLIENT_SECRET" ] ||
        { echo "build-installer: $SIGN_ENV needs AZURE_TENANT_ID, AZURE_CLIENT_ID and AZURE_CLIENT_SECRET" >&2; exit 1; }
      for v in "$AZURE_TENANT_ID" "$AZURE_CLIENT_ID"; do
        echo "$v" | grep -Eq '^[0-9a-fA-F-]{36}$' ||
          { echo "build-installer: AZURE_TENANT_ID and AZURE_CLIENT_ID in $SIGN_ENV must be IDs like 1234abcd-... (the app's Application (client) ID)" >&2; exit 1; }
      done
      case "$AZURE_CLIENT_SECRET" in *'<'*|*'>'*) echo "build-installer: AZURE_CLIENT_SECRET in $SIGN_ENV is still the placeholder" >&2; exit 1 ;; esac
      printf '%s' "$AZURE_CLIENT_SECRET" | curl -sS -X POST "https://login.microsoftonline.com/$AZURE_TENANT_ID/oauth2/v2.0/token" \
        --data-urlencode grant_type=client_credentials --data-urlencode "client_id=$AZURE_CLIENT_ID" \
        --data-urlencode client_secret@- --data-urlencode scope=https://codesigning.azure.net/.default |
        python3 -c 'import json,sys
d=json.load(sys.stdin)
if "access_token" not in d: sys.exit("build-installer: Azure refused the app key: " + (d.get("error_description") or d.get("error") or "unknown error").splitlines()[0])
print(d["access_token"])'
    )
  else
    az account get-access-token --resource https://codesigning.azure.net --query accessToken -o tsv 2>/dev/null ||
      die "no signing login: save an app key in $SIGN_ENV, or run az login --use-device-code (or build with AVCR_NOSIGN=1)"
  fi
}

sign() {
  [ "${AVCR_NOSIGN:-}" = 1 ] && return 0
  AVCR_SIGN_TOKEN=$(sign_token) || exit 1
  [ -n "$AVCR_SIGN_TOKEN" ] || die "got no signing token"
  export AVCR_SIGN_TOKEN
  java -jar "$JSIGN" --storetype TRUSTEDSIGNING --keystore "$ENDPOINT" --storepass env:AVCR_SIGN_TOKEN \
    --alias "$ALIAS" --tsaurl http://timestamp.acs.microsoft.com --tsmode RFC3161 --replace "$@"
}

# ---------------------------------------------------------------- Raspberry Pi Imager installer
if [ -n "$IMAGER_IN" ]; then
  IMAGER="$IMAGER_IN"
  IMAGER_VER=$(basename "$IMAGER" | sed -n 's/^imager_\([0-9][0-9.]*[0-9]\).*\.exe$/\1/p')
else
  url=$(curl -fsSLI -o /dev/null -w '%{url_effective}' https://downloads.raspberrypi.com/imager/imager_latest.exe)
  IMAGER_VER=$(basename "$url" | sed -n 's/^imager_\([0-9][0-9.]*[0-9]\).*\.exe$/\1/p')
  IMAGER="$W/dl/$(basename "$url")"
  if [ ! -f "$IMAGER" ]; then
    echo "Downloading $(basename "$url")..."
    curl -fsSL -o "$IMAGER.part" "$url" && mv "$IMAGER.part" "$IMAGER"
  fi
fi
[ -f "$IMAGER" ] || die "Imager installer not found: $IMAGER"
[ -n "$IMAGER_VER" ] || die "can't tell the Imager version from the file name $(basename "$IMAGER") (expected imager_X.Y.Z.exe)"
[ "${IMAGER_VER%%.*}" -ge 2 ] || die "$(basename "$IMAGER") is Imager $IMAGER_VER; the Node Builder needs 2.0 or newer"
signers "$IMAGER" | grep -q 'Raspberry Pi' || die "$(basename "$IMAGER") is not signed by Raspberry Pi; download a fresh copy"
echo "Imager installer: $(basename "$IMAGER") (v$IMAGER_VER, signed by Raspberry Pi)"

# ---------------------------------------------------------------- stage files (from the last commit)
[ -z "$(git status --porcelain -- backend frontend deploy install.sh setup.sh .env.example windows)" ] ||
  echo "warning: uncommitted changes are NOT included (the installer is built from the last commit)" >&2
B="$W/build"
rm -rf "$B" && mkdir -p "$B/stage" "$ROOT/windows/dist"
STAGE="$B/stage"
git -c core.autocrlf=false -c core.eol=lf archive --format=tar.gz -o "$STAGE/allstarvcr-app.tar.gz" HEAD
if tar -tzf "$STAGE/allstarvcr-app.tar.gz" | grep -E '(^|/)\.env(\..*)?$' | grep -vE '\.env\.example$' ||
   tar -tzf "$STAGE/allstarvcr-app.tar.gz" | grep -E '^(backend/)?data/|\.(pem|key|p12|pfx)$|(^|/)id_(rsa|ed25519|ecdsa)|^(windows/dist|windows/installer/build|repo|dist)/'; then
  die "refusing: secret, data or build files are committed and would be shipped"
fi
for f in NodeBuilder.ps1 Start-NodeBuilder.cmd Start-NodeBuilder.js firstrun.sh.template README.md; do
  git show "HEAD:windows/$f" >"$STAGE/$f"
done
printf '%s\r\n' "$VER" >"$STAGE/VERSION.txt"
git show HEAD:windows/allstarvcr.ico >"$STAGE/allstarvcr.ico"
cp "$IMAGER" "$B/rpi-imager-setup-$IMAGER_VER.exe"

if [ "${AVCR_NOSIGN:-}" != 1 ]; then
  echo "Signing NodeBuilder.ps1 and Start-NodeBuilder.js..."
  sign "$STAGE/NodeBuilder.ps1"
  sign "$STAGE/Start-NodeBuilder.js"
fi

# ---------------------------------------------------------------- compile with Inno Setup (Wine)
wp() { winepath -w "$1" 2>/dev/null; }
echo "Compiling the installer with Inno Setup..."
# Inno Setup needs a window handle even when it shows nothing; a server has no display.
XRUN=; [ -z "${DISPLAY:-}" ] && command -v xvfb-run >/dev/null && XRUN="xvfb-run -a"
$XRUN wine "$ISCC" /Q \
  "/DStageDir=$(wp "$STAGE")" "/DImagerSetup=$(wp "$B/rpi-imager-setup-$IMAGER_VER.exe")" \
  "/DAppVersion=$VER" "/DAppPublisher=$PUBLISHER" "/DOutputDir=$(wp "$ROOT/windows/dist")" \
  "$(wp "$ROOT/windows/installer/NodeBuilder.iss")"
OUT="$ROOT/windows/dist/allstarVCR-NodeBuilder-Setup-$VER.exe"
[ -f "$OUT" ] || die "Inno Setup did not produce $OUT"

if [ "${AVCR_NOSIGN:-}" != 1 ]; then
  echo "Signing the installer..."
  sign "$OUT"
  signers "$OUT" | grep -q "$PUBLISHER" || die "the installer has no signature from $PUBLISHER"
fi
rm -rf "$B"
echo "Built $OUT ($(du -h "$OUT" | cut -f1))$([ "${AVCR_NOSIGN:-}" = 1 ] && echo ', NOT signed')"
