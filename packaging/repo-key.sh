#!/usr/bin/env bash
# The allstarVCR apt repository signing key (OpenPGP, Ed25519). apt on every node only accepts
# packages from a repository signed with this key, so keep it off the nodes and back it up.
#
#   ./packaging/repo-key.sh create    make the key (once) and export the public half into packaging/
#   ./packaging/repo-key.sh show      print its fingerprint
#   ./packaging/repo-key.sh backup F  write the PRIVATE key to file F (store it offline!)
#
# The key lives in its own GnuPG home, $ALLSTARVCR_GNUPGHOME (default ~/.allstarvcr-signing), apart from
# any personal keys. Works in Git Bash on Windows, macOS and Linux (needs gpg).
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
export GNUPGHOME=${ALLSTARVCR_GNUPGHOME:-$HOME/.allstarvcr-signing}
UID_STR='allstarVCR APT Repository <apt@allstarvcr.com>'
mkdir -p "$GNUPGHOME" && chmod 700 "$GNUPGHOME"

fpr() { gpg --batch --list-secret-keys --with-colons 2>/dev/null | awk -F: '/^fpr:/ { print $10; exit }'; }

case "${1:-}" in
  create)
    if [[ -n "$(fpr)" ]]; then
      echo "A signing key already exists: $(fpr)"
    else
      # No passphrase, so publishing can run unattended. Protect the GnuPG home instead (and the backup).
      gpg --batch --pinentry-mode loopback --passphrase '' --quick-gen-key "$UID_STR" ed25519 sign never
      echo "Created signing key $(fpr)"
    fi
    gpg --batch --yes --export "$(fpr)" >"$ROOT/packaging/allstarvcr-archive-keyring.gpg"
    gpg --batch --yes --armor --export "$(fpr)" >"$ROOT/packaging/allstarvcr-archive-keyring.asc"
    echo "Public key: packaging/allstarvcr-archive-keyring.gpg (shipped in the package and on the repository)"
    echo "Back up the private key now:  ./packaging/repo-key.sh backup /path/on/a/usb/drive/allstarvcr-signing-key.asc"
    ;;
  show)
    [[ -n "$(fpr)" ]] || { echo "No signing key yet: ./packaging/repo-key.sh create"; exit 1; }
    gpg --batch --list-secret-keys --keyid-format long
    ;;
  backup)
    [[ -n "${2:-}" ]] || { echo "usage: $0 backup FILE"; exit 1; }
    [[ -n "$(fpr)" ]] || { echo "No signing key yet: ./packaging/repo-key.sh create"; exit 1; }
    [[ ! -e "$2" ]] || { echo "refusing: $2 already exists (pick a new file name)"; exit 1; }
    # Owner-only from the start: the file is created under umask 077 and noclobber, so it is never
    # readable by other users, even for a moment, and an existing file is never overwritten.
    ( umask 077; set -o noclobber
      gpg --batch --pinentry-mode loopback --passphrase '' --armor --export-secret-keys "$(fpr)" >"$2" )
    chmod 600 "$2" 2>/dev/null || true
    echo "Private key written to $2. Anyone with this file can publish updates to every node: keep it offline."
    ;;
  *)
    sed -n '2,10p' "$0"
    exit 1
    ;;
esac
