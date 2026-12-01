#!/usr/bin/env bash
# Moves the node's cron jobs that link nets ("asterisk -rx 'rpt fun 123456 *32000'" ...) into
# allstarVCR's scheduler, so cron and allstarVCR never both drive the node's links.
#
#   cron-import.sh scan    print the plan (JSON): which lines become which schedules, which stay
#   cron-import.sh apply   back up the crontabs, switch the imported lines off (commented with a
#                          marker), and hand the schedules to the dashboard ($PREFIX/data/cron-import.json,
#                          picked up when it starts or when the Scheduler asked for the import)
#   cron-import.sh undo    switch those lines back on (the dashboard removes the schedules it made)
#
# Run as root: by install.sh on a new install, and by node-manage.sh for the Scheduler's
# "Import cron jobs" / "Undo" buttons. Looks at every user's crontab, /etc/crontab and /etc/cron.d.
# Only lines that ALL became schedules are switched off; the rest keep running (see backend/src/cron-import.js).
#
# Testing overrides: PREFIX, NODE_BIN, CRON_SPOOL, ETC_CRONTAB, CRON_D, RPT_CONF, CRONTAB_BIN.
set -uo pipefail
PREFIX=${PREFIX:-/opt/allstarvcr}
RUN_USER=${RUN_USER:-asterisk}
NODE_BIN=${NODE_BIN:-$PREFIX/node/bin/node}
JS=${CRON_IMPORT_JS:-$PREFIX/app/src/cron-import.js}
CRON_SPOOL=${CRON_SPOOL:-/var/spool/cron/crontabs}
ETC_CRONTAB=${ETC_CRONTAB:-/etc/crontab}
CRON_D=${CRON_D:-/etc/cron.d}
RPT_CONF=${RPT_CONF:-/etc/asterisk/rpt.conf}
CRONTAB_BIN=${CRONTAB_BIN:-crontab}
DATA="$PREFIX/data/cron-import.json"
BACKUPS="$PREFIX/backups"
cmd=${1:-scan}

die() { echo "cron-import: $*" >&2; exit 1; }
[[ -x "$NODE_BIN" ]] || NODE_BIN=$(command -v node) || die "Node.js not found"
[[ -f "$JS" ]] || die "$JS not found"

# Every crontab that mentions the node's link commands: "id<TAB>kind<TAB>user-or-path<TAB>file".
# User crontabs are read with "crontab -l" (the spool file has a header that crontab adds itself),
# into $TMPD, so line numbers match what "crontab -u USER FILE" installs back.
TMPD=$(mktemp -d)
trap 'rm -rf "$TMPD"' EXIT
sources() {
  local f u
  if [[ -d "$CRON_SPOOL" ]]; then
    for f in "$CRON_SPOOL"/*; do
      [[ -f "$f" ]] || continue
      u=$(basename "$f")
      grep -qE 'rpt[[:space:]]+(fun|cmd)' "$f" || continue
      "$CRONTAB_BIN" -u "$u" -l >"$TMPD/user-$u" 2>/dev/null || continue
      printf 'user:%s\tuser\t%s\t%s\n' "$u" "$u" "$TMPD/user-$u"
    done
  fi
  [[ -f "$ETC_CRONTAB" ]] && grep -qE 'rpt[[:space:]]+(fun|cmd)' "$ETC_CRONTAB" && printf 'file:%s\tfile\t%s\t%s\n' "$ETC_CRONTAB" "$ETC_CRONTAB" "$ETC_CRONTAB"
  if [[ -d "$CRON_D" ]]; then
    for f in "$CRON_D"/*; do
      # cron ignores names with dots (dpkg leftovers such as foo.dpkg-old) and ~backups
      [[ -f "$f" && "$(basename "$f")" =~ ^[A-Za-z0-9_-]+$ ]] || continue
      grep -qE 'rpt[[:space:]]+(fun|cmd)' "$f" && printf 'file:%s\tfile\t%s\t%s\n' "$f" "$f" "$f"
    done
  fi
}

main_node() {
  local n=""
  [[ -f "$PREFIX/.env" ]] && n=$(sed -n 's/^[[:space:]]*\(NODE_NUMBER\|LOCAL_NODE\)[[:space:]]*=[[:space:]]*["'\'']\{0,1\}\([0-9]\{3,7\}\).*/\2/p' "$PREFIX/.env" | head -n 1)
  echo "$n"
}

system_tz() {
  timedatectl show -p Timezone --value 2>/dev/null || cat /etc/timezone 2>/dev/null || echo ""
}

# The plan (JSON) for the current crontabs.
make_plan() {
  local list
  list=$(sources)
  "$NODE_BIN" -e '
    const fs = require("fs");
    const [list, rptConf, mainNode, systemTz] = process.argv.slice(1);
    const sources = list.split("\n").filter(Boolean).map((l) => {
      const [id, kind, who, file] = l.split("\t");
      return { id, kind, ...(kind === "user" ? { user: who } : { path: who }), text: fs.readFileSync(file, "utf8") };
    });
    let rpt = "";
    try { rpt = fs.readFileSync(rptConf, "utf8"); } catch {}
    const plan = require(process.env.JS).plan({ sources, rptConf: rpt, mainNode, systemTz });
    // where each source lives, for apply/undo
    plan.sources = sources.map(({ text, ...s }) => s);
    process.stdout.write(JSON.stringify(plan));
  ' "$list" "$RPT_CONF" "$(main_node)" "$(system_tz)"
}

# write_source <kind> <user-or-path> <file with the new text>
write_source() {
  local kind=$1 who=$2 file=$3
  if [[ "$kind" == user ]]; then
    "$CRONTAB_BIN" -u "$who" "$file"
  else
    cat "$file" >"$who" # in place: keeps the file's owner and mode
  fi
}

read_source() {
  local kind=$1 who=$2
  if [[ "$kind" == user ]]; then "$CRONTAB_BIN" -u "$who" -l; else cat "$who"; fi
}

export JS
case "$cmd" in
  scan)
    make_plan
    echo
    ;;

  apply)
    plan=$(make_plan) || die "could not read the crontabs"
    stamp=$(date +%Y%m%d-%H%M%S)
    mkdir -p "$BACKUPS" "$PREFIX/data"
    chmod 700 "$BACKUPS"
    # One line per source with something to switch off: kind<TAB>who<TAB>id<TAB>line numbers
    todo=$(printf '%s' "$plan" | "$NODE_BIN" -e '
      let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
        const p = JSON.parse(s);
        for (const src of p.sources) {
          const nums = p.lines.filter((l) => l.source === src.id && l.status === "imported").map((l) => l.lineNo);
          if (nums.length) console.log([src.kind, src.user || src.path, src.id, nums.join(" ")].join("\t"));
        }
      });')
    backups=()
    while IFS=$'\t' read -r kind who id nums; do
      [[ -n "$kind" ]] || continue
      safe=$(printf '%s' "$id" | tr -c 'A-Za-z0-9_.-' '_')
      bak="$BACKUPS/cron-$safe-$stamp"
      read_source "$kind" "$who" >"$bak" || die "could not read $id"
      chmod 600 "$bak"
      new=$(mktemp)
      # shellcheck disable=SC2086
      "$NODE_BIN" "$JS" comment $nums <"$bak" >"$new"
      if write_source "$kind" "$who" "$new"; then
        echo "cron-import: switched off line(s) $nums in $id (backup: $bak)"
        backups+=("$id=$bak")
      else
        echo "cron-import: could not update $id; left it as it was" >&2
      fi
      rm -f "$new"
    done <<<"$todo"
    printf '%s' "$plan" | "$NODE_BIN" -e '
      let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
        const p = JSON.parse(s);
        const [out, ...baks] = process.argv.slice(1);
        const backups = Object.fromEntries(baks.map((b) => [b.slice(0, b.indexOf("=")), b.slice(b.indexOf("=") + 1)]));
        // Only sources that were really changed count as imported.
        for (const l of p.lines) if (l.status === "imported" && !backups[l.source]) Object.assign(l, { status: "kept", reason: "its crontab could not be changed" });
        const off = new Set(p.lines.filter((l) => l.status === "imported").map((l) => `${l.source}:${l.lineNo}`));
        p.schedules = p.schedules.filter((x) => x.fromCron.some((k) => off.has(k)));
        require("fs").writeFileSync(out, JSON.stringify({ status: "pending", at: new Date().toISOString(), ...p, backups }, null, 2));
        const n = p.schedules.length, kept = p.lines.filter((l) => l.status === "kept").length;
        console.log(`cron-import: ${n} schedule${n === 1 ? "" : "s"} for allstarVCR` + (kept ? `; ${kept} cron line${kept === 1 ? "" : "s"} left running (see the Scheduler page)` : ""));
      });' "$DATA" "${backups[@]}"
    chown "$RUN_USER:$RUN_USER" "$DATA" 2>/dev/null || true
    chmod 600 "$DATA"
    ;;

  undo)
    [[ -f "$DATA" ]] || die "nothing was imported"
    srcs=$("$NODE_BIN" -e '
      const p = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
      for (const s of p.sources || []) if ((p.backups || {})[s.id]) console.log([s.kind, s.user || s.path, s.id].join("\t"));
    ' "$DATA")
    while IFS=$'\t' read -r kind who id; do
      [[ -n "$kind" ]] || continue
      new=$(mktemp)
      read_source "$kind" "$who" | "$NODE_BIN" "$JS" uncomment >"$new"
      if write_source "$kind" "$who" "$new"; then echo "cron-import: switched the imported lines back on in $id"; else echo "cron-import: could not update $id" >&2; fi
      rm -f "$new"
    done <<<"$srcs"
    ;;

  *) die "usage: cron-import.sh scan|apply|undo" ;;
esac
