#!/usr/bin/env python3
"""
Builds and signs the allstarVCR apt repository: a folder of static files to upload to
https://apt.allstarvcr.com (any static web host works).

    python packaging/make-repo.py dist/allstarvcr_1.1.0_all.deb            # add a release
    python packaging/make-repo.py                                          # just re-sign / refresh

Options: --repo DIR (default: repo/ next to this project), --gnupghome DIR (default
~/.allstarvcr-signing, made by packaging/repo-key.sh), --notes "text" (shown in the dashboard),
--suite beta (a beta build: see below).

Layout written (upload ALL of it, keeping old files in pool/ so nodes can still fetch them):
    pool/main/a/allstarvcr/allstarvcr_<ver>_all.deb
    dists/stable/{Release,InRelease,Release.gpg}
    dists/stable/main/binary-{all,amd64,arm64,armhf}/Packages{,.gz}
    allstarvcr-archive-keyring.{gpg,asc}, setup.sh, latest.json, index.html

Beta builds (--suite beta) go to their own pool and suite, which the web server only serves to beta
testers (a password per tester):
    pool/beta/a/allstarvcr/allstarvcr_<ver>_all.deb
    dists/beta/{Release,InRelease,Release.gpg} and dists/beta/main/binary-*/Packages{,.gz}
    latest-beta.json (public: version and notes only, for the dashboard's notice)
The stable suite, latest.json, the key, setup.sh and index.html are left alone then.

Pure standard library + the gpg command, so it runs on Windows (Git Bash's gpg), macOS or Linux.
"""
import argparse
import email.utils
import gzip
import hashlib
import io
import json
import os
import re
import shutil
import subprocess
import sys
import tarfile
from datetime import datetime, timezone

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
ARCHES = ["all", "amd64", "arm64", "armhf"]
SUITES = ("stable", "beta")
COMPONENT = "main"
# Where each suite's packages live (pool/beta is behind the beta testers' login on the web server).
POOL = {"stable": ("pool", COMPONENT, "a", "allstarvcr"), "beta": ("pool", "beta", "a", "allstarvcr")}
BASE_URL = "https://apt.allstarvcr.com"


# ------------------------------------------------------------------ .deb reading
def deb_control(path):
    """Returns the control file text of a .deb (an ar archive holding control.tar.*)."""
    with open(path, "rb") as f:
        if f.read(8) != b"!<arch>\n":
            raise ValueError(f"{path}: not a .deb")
        while True:
            hdr = f.read(60)
            if len(hdr) < 60:
                break
            name = hdr[:16].decode().strip().rstrip("/")
            size = int(hdr[48:58].decode().strip())
            data = f.read(size)
            if size % 2:
                f.read(1)
            if name.startswith("control.tar"):
                with tarfile.open(fileobj=io.BytesIO(data), mode="r:*") as t:
                    for m in t.getmembers():
                        if m.name in ("./control", "control"):
                            return t.extractfile(m).read().decode()
    raise ValueError(f"{path}: no control file")


def parse_control(text):
    fields, key = {}, None
    for line in text.splitlines():
        if line.startswith((" ", "\t")) and key:
            fields[key] += "\n" + line
        elif ":" in line:
            key, val = line.split(":", 1)
            fields[key] = val.strip()
    return fields


# ------------------------------------------------------------------ Debian version compare
def _order(c):
    if c == "~":
        return -1
    if c.isdigit():
        return 0
    if c.isalpha():
        return ord(c)
    return ord(c) + 256


def _cmp_part(a, b):
    while a or b:
        na = re.match(r"^[^\d]*", a).group(0)
        nb = re.match(r"^[^\d]*", b).group(0)
        for i in range(max(len(na), len(nb))):
            ca = _order(na[i]) if i < len(na) else 0
            cb = _order(nb[i]) if i < len(nb) else 0
            if ca != cb:
                return -1 if ca < cb else 1
        a, b = a[len(na):], b[len(nb):]
        da = re.match(r"^\d*", a).group(0)
        db = re.match(r"^\d*", b).group(0)
        if int(da or 0) != int(db or 0):
            return -1 if int(da or 0) < int(db or 0) else 1
        a, b = a[len(da):], b[len(db):]
    return 0


def version_key(v):
    epoch, _, rest = v.rpartition(":") if ":" in v else ("0", "", v)
    upstream, _, rev = rest.rpartition("-") if "-" in rest else (rest, "", "0")
    return (int(epoch or 0), upstream, rev)


def vcmp(a, b):
    ea, ua, ra = version_key(a)
    eb, ub, rb = version_key(b)
    if ea != eb:
        return -1 if ea < eb else 1
    return _cmp_part(ua, ub) or _cmp_part(ra, rb)


# ------------------------------------------------------------------ helpers
def hashes(data):
    return {"MD5Sum": hashlib.md5(data).hexdigest(), "SHA256": hashlib.sha256(data).hexdigest()}


def write(path, data):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb") as f:
        f.write(data if isinstance(data, bytes) else data.encode())


_MSYS = None


def gpg_path(p):
    """Git for Windows' gpg (MSYS) only understands /c/Users/...; native gpg (Gpg4win, Linux) takes the path as is."""
    global _MSYS
    p = os.path.abspath(p)
    if os.name != "nt":
        return p
    if _MSYS is None:
        out = subprocess.run(["gpg", "--version"], capture_output=True, text=True).stdout
        _MSYS = bool(re.search(r"^Home: /", out, re.M))
    if _MSYS and re.match(r"^[A-Za-z]:", p):
        return "/" + p[0].lower() + p[2:].replace("\\", "/")
    return p


def gpg(home, *args, inp=None):
    home = gpg_path(home)
    cmd = ["gpg", "--homedir", home, "--batch", "--yes", "--pinentry-mode", "loopback", "--passphrase", "", *args]
    r = subprocess.run(cmd, input=inp, capture_output=True)
    if r.returncode:
        sys.exit(f"gpg failed: {' '.join(args[:2])}\n{r.stderr.decode(errors='replace')}")
    return r.stdout


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("debs", nargs="*", help=".deb files to add")
    ap.add_argument("--repo", default=os.path.join(ROOT, "repo"))
    ap.add_argument("--gnupghome", default=os.environ.get("ALLSTARVCR_GNUPGHOME", os.path.expanduser("~/.allstarvcr-signing")))
    ap.add_argument("--notes", default="", help="release notes shown in the dashboard")
    ap.add_argument("--suite", default="stable", choices=SUITES, help="stable (everyone) or beta (beta testers)")
    a = ap.parse_args()
    SUITE = a.suite

    out = os.path.abspath(a.repo)
    pool = os.path.join(out, *POOL[SUITE])
    os.makedirs(pool, exist_ok=True)

    listing = gpg(a.gnupghome, "--list-secret-keys", "--with-colons").decode()
    fpr = next((l.split(":")[9] for l in listing.splitlines() if l.startswith("fpr:")), None)
    if not fpr:
        sys.exit(f"No signing key in {a.gnupghome}. Run: ./packaging/repo-key.sh create")

    for deb in a.debs:
        fields = parse_control(deb_control(deb))
        if fields.get("Package") != "allstarvcr":
            sys.exit(f"{deb}: package is {fields.get('Package')!r}, expected 'allstarvcr'")
        dest = os.path.join(pool, os.path.basename(deb))
        if os.path.exists(dest):
            with open(dest, "rb") as x, open(deb, "rb") as y:
                if x.read() != y.read():
                    sys.exit(f"{os.path.basename(deb)} is already published with different contents. Bump the version instead.")
        shutil.copyfile(deb, dest)
        print(f"added {os.path.basename(deb)} ({fields['Version']})")

    # Packages: every .deb in the pool (apt picks the highest version; older ones stay for rollbacks).
    entries, versions = [], []
    for name in sorted(os.listdir(pool)):
        if not name.endswith(".deb"):
            continue
        p = os.path.join(pool, name)
        with open(p, "rb") as f:
            data = f.read()
        ctl = deb_control(p).strip("\n")
        versions.append(parse_control(ctl)["Version"])
        h = hashes(data)
        rel = os.path.relpath(p, out).replace(os.sep, "/")
        entries.append(f"{ctl}\nFilename: {rel}\nSize: {len(data)}\nMD5sum: {h['MD5Sum']}\nSHA256: {h['SHA256']}\n")
    if not entries and SUITE != "beta":
        sys.exit("No packages in the pool yet. Pass a .deb built by packaging/build-deb.sh")
    # An empty beta suite is fine (and signed like any other): testers' nodes can join before the
    # first beta build without apt reporting a missing repository.
    packages = "\n".join(entries).encode()

    dist = os.path.join(out, "dists", SUITE)
    files = {}
    for arch in ARCHES:
        rel = f"{COMPONENT}/binary-{arch}"
        write(os.path.join(dist, rel, "Packages"), packages)
        gz = gzip.compress(packages, mtime=0)
        write(os.path.join(dist, rel, "Packages.gz"), gz)
        files[f"{rel}/Packages"] = packages
        files[f"{rel}/Packages.gz"] = gz

    now = email.utils.format_datetime(datetime.now(timezone.utc), usegmt=True)
    release = [
        "Origin: allstarVCR",
        "Label: allstarVCR",
        f"Suite: {SUITE}",
        f"Codename: {SUITE}",
        f"Date: {now}",
        f"Architectures: {' '.join(ARCHES)}",
        f"Components: {COMPONENT}",
        "Description: allstarVCR dashboard for AllStarLink 3" + (" (beta builds, for testers)" if SUITE == "beta" else ""),
    ]
    for algo in ("MD5Sum", "SHA256"):
        release.append(f"{algo}:")
        for rel, data in sorted(files.items()):
            release.append(f" {hashes(data)[algo]} {len(data):>8} {rel}")
    release_text = ("\n".join(release) + "\n").encode()
    write(os.path.join(dist, "Release"), release_text)
    write(os.path.join(dist, "InRelease"), gpg(a.gnupghome, "--local-user", fpr, "--digest-algo", "SHA512", "--clearsign", inp=release_text))
    write(os.path.join(dist, "Release.gpg"), gpg(a.gnupghome, "--local-user", fpr, "--digest-algo", "SHA512", "--armor", "--detach-sign", inp=release_text))

    latest = max(versions, key=__import__("functools").cmp_to_key(vcmp)) if versions else None
    if SUITE == "beta":
        if not latest:
            print(f"Signed with {fpr}")
            print(f"Empty beta suite ready in {out}.")
            return
        # Only the beta files: the dashboard's notice for testers. Stable stays exactly as it was.
        prev = {}
        try:
            with open(os.path.join(out, "latest-beta.json")) as f:
                prev = json.load(f)
        except (OSError, ValueError):
            pass
        notes = a.notes or (prev.get("notes", "") if prev.get("version") == latest else "")
        write(os.path.join(out, "latest-beta.json"), json.dumps({"version": latest, "published": now, "notes": notes, "beta": True}, indent=2) + "\n")
        print(f"Signed with {fpr}")
        print(f"Beta suite ready in {out} (latest beta allstarvcr {latest}).")
        return

    # Public key, one-line setup script, version file for the dashboard's "Update available" notice.
    write(os.path.join(out, "allstarvcr-archive-keyring.gpg"), gpg(a.gnupghome, "--export", fpr))
    write(os.path.join(out, "allstarvcr-archive-keyring.asc"), gpg(a.gnupghome, "--armor", "--export", fpr))
    prev = {}
    try:
        with open(os.path.join(out, "latest.json")) as f:
            prev = json.load(f)
    except (OSError, ValueError):
        pass
    notes = a.notes or (prev.get("notes", "") if prev.get("version") == latest else "")
    write(os.path.join(out, "latest.json"), json.dumps({"version": latest, "published": now, "notes": notes}, indent=2) + "\n")
    shutil.copyfile(os.path.join(HERE, "repo-setup.sh"), os.path.join(out, "setup.sh"))
    write(os.path.join(out, "index.html"), INDEX.replace("{version}", latest).replace("{fpr}", fpr).replace("{base}", BASE_URL))

    print(f"Signed with {fpr}")
    print(f"Repository ready in {out} (latest allstarvcr {latest}). Upload the whole folder to {BASE_URL}/")


INDEX = """<!doctype html><meta charset=utf-8><title>allstarVCR apt repository</title>
<style>body{font:15px/1.5 system-ui,sans-serif;max-width:46rem;margin:3rem auto;padding:0 1rem;color:#222}code,pre{background:#f3f3f3;padding:.1em .3em;border-radius:4px}pre{padding:.8em;overflow:auto}</style>
<h1>allstarVCR apt repository</h1>
<p>Packages for the <a href="https://allstarvcr.com">allstarVCR</a> dashboard for AllStarLink 3 nodes. Latest version: <b>{version}</b>.</p>
<p>On an ASL3 node (Debian 12/13, Raspberry Pi OS):</p>
<pre>curl -fsSL {base}/setup.sh | sudo bash</pre>
<p>That adds this repository and its signing key, then installs <code>allstarvcr</code>. Updates then arrive with
<code>sudo apt upgrade</code>, nightly (if automatic updates are on), or the dashboard's <i>Update now</i> button.</p>
<p>Signing key fingerprint: <code>{fpr}</code></p>
<p style="margin-top:2.5rem;color:#666;font-size:13px">Website by <a href="https://soulstudiocreations.com" target="_blank" rel="noopener">Soul Studios Creations</a></p>
"""

if __name__ == "__main__":
    main()
