#!/usr/bin/env bash
#
# Next.js security floor (SEV-55): which live code-theme stores serve a
# Next.js release (or the sharp image library under it) below the floor, and
# moving them onto it.
#
#   bash ops/next-floor.sh                                   report only, changes nothing
#   bash ops/next-floor.sh --apply --by you@northrays.com    rebuild every store below the floor
#   bash ops/next-floor.sh --apply --by you@northrays.com store-a store-b    just these
#
# A store is rebuilt from what it serves now, as a new version, with `next`
# raised to its line's floor and sharp to its own (NEXT_FLOORS and
# SHARP_FLOOR in push-service.mjs). It switches
# only once the rebuild has built and answers; otherwise it stays on its old
# build. One store at a time: a rebuild takes a few minutes. Every switch is
# recorded as a publish in the store's theme history with the --by person,
# and in `docker logs kurumera-push` as "next floor: <store> ...".
#
# Runs on the theme host. The service key is read from the running container
# (as run-push-service.sh does) and passed to curl in a private temp file, so
# it is never typed, stored or shown on a command line.
set -euo pipefail

NAME=kurumera-push
URL=${KURUMERA_PUSH_URL:-http://127.0.0.1:9200}/_push/admin/next-floor
APPLY=0
BY=""
STORES=()
while [ $# -gt 0 ]; do
  case "$1" in
    --apply) APPLY=1 ;;
    --by) BY="${2:-}"; shift ;;
    -h|--help) sed -n '2,19p' "$0"; exit 0 ;;
    -*) echo "unknown option: $1 (see --help)" >&2; exit 2 ;;
    *) STORES+=("$1") ;;
  esac
  shift
done
if [ "$APPLY" = 1 ] && [[ "$BY" != *@* ]]; then
  echo "--apply needs --by <your email>: it goes into each store's theme history" >&2
  exit 2
fi

KEY=$(docker inspect "$NAME" --format '{{range .Config.Env}}{{println .}}{{end}}' | sed -n 's/^KURUMERA_SERVICE_KEY=//p' | head -1)
[ -n "$KEY" ] || { echo "no KURUMERA_SERVICE_KEY on the $NAME container" >&2; exit 1; }
HDR=$(umask 077; mktemp)
trap 'rm -f "$HDR"' EXIT
printf 'x-kurumera-service: %s\n' "$KEY" > "$HDR"

REPORT=$(curl -fsS --max-time 60 -H @"$HDR" "$URL") \
  || { echo "the push service did not answer $URL (is it running the code with the floor? ops/run-push-service.sh)" >&2; exit 1; }

# The report.
printf '%s' "$REPORT" | python3 -c '
import json, sys
r = json.load(sys.stdin)
out = sys.stdout
print("Floors: next " + ", ".join("%s.x -> %s" % (k, v) for k, v in sorted(r["floors"].items()))
      + "; sharp " + r.get("sharp_floor", "-"), file=out)
names = {
    "below_floor": "BELOW THE FLOOR",
    "ok": "ok",
    "no_patched_line": "no patched line (Next 14 or older: the theme must move to 15)",
    "unknown": "unknown (no node_modules/next in the live build: look by hand)",
}
stores = sorted(r["stores"], key=lambda s: (s["status"] != "below_floor", s["store"]))
print("", file=out)
print("%-34s %-14s %-10s %s" % ("store", "next", "sharp", "status"), file=out)
for s in stores:
    status = names.get(s["status"], s["status"])
    if s.get("gaps"):
        status += ": " + "; ".join(s["gaps"])
    print("%-34s %-14s %-10s %s" % (s["store"], s["next"] or "-", s.get("sharp") or "-", status), file=out)
counts = {}
for s in stores:
    counts[s["status"]] = counts.get(s["status"], 0) + 1
print("\n%d live code-theme stores: %s" % (len(stores), ", ".join("%d %s" % (n, k) for k, n in sorted(counts.items()))), file=out)
pending = [s for s in stores if s["pending"] and s["pending"].get("gaps")]
if pending:
    print("\nUnpublished newer builds below the floor (a rebuild leaves them alone; publishing one as it is brings its old packages back, so the developer should push again):", file=out)
    for s in pending:
        print("  %s: %s, %s" % (s["store"], s["pending"]["id"], "; ".join(s["pending"]["gaps"])), file=out)
market = [m for m in r["market"] if m.get("gaps")]
if market:
    print("\nMarketplace themes below the floor (new installs and the marketplace preview use these; the creator must publish a new version):", file=out)
    for m in market:
        print("  %s %s: %s" % (m["theme"], m["version"], "; ".join(m["gaps"])), file=out)
'
# The stores to rebuild when none are named: every one below the floor.
BELOW=$(printf '%s' "$REPORT" | python3 -c '
import json, sys
for s in json.load(sys.stdin)["stores"]:
    if s["status"] == "below_floor":
        print(s["store"])
')

if [ ${#STORES[@]} -eq 0 ]; then
  mapfile -t STORES <<< "$BELOW"
  [ -n "${STORES[0]:-}" ] || STORES=()
fi
echo
if [ "$APPLY" != 1 ]; then
  echo "Report only, nothing changed. To rebuild the ${#STORES[@]} store(s) above:"
  echo "  bash ops/next-floor.sh --apply --by <your email> ${STORES[*]:-}"
  exit 0
fi
[ ${#STORES[@]} -gt 0 ] || { echo "No store below the floor. Nothing to do."; exit 0; }

OK=0; FAILED=()
for s in "${STORES[@]}"; do
  echo "== $s: rebuilding (a few minutes)"
  BODY=$(python3 -c 'import json, sys; print(json.dumps({"store": sys.argv[1], "actor_email": sys.argv[2]}))' "$s" "$BY")
  RES=$(curl -sS --max-time 1500 -H @"$HDR" -H 'Content-Type: application/json' -d "$BODY" "$URL" || echo '{"ok": false, "error": "no answer from the push service"}')
  if printf '%s' "$RES" | python3 -c '
import json, sys
r = json.load(sys.stdin)
if r.get("unchanged"):
    print("   unchanged: next %s, %s" % (r.get("next"), r.get("detail")))
elif r.get("ok"):
    print("   switched %s -> %s, next %s -> %s, sharp %s -> %s%s" % (r["from"], r["version"], r["next_before"], r["next"],
          r.get("sharp_before") or "-", r.get("sharp") or "-", ", preview moved too" if r.get("preview_moved") else ""))
    if r.get("gaps_left"):
        print("   still below: %s" % "; ".join(r["gaps_left"]))
else:
    print("   NOT switched: %s" % r.get("error"))
    if r.get("log"):
        print("   last build lines:\n" + "\n".join("     " + l for l in r["log"].splitlines()[-12:]))
    sys.exit(1)
'; then OK=$((OK + 1)); else FAILED+=("$s"); fi
done
echo
echo "$OK of ${#STORES[@]} done.${FAILED:+ Not switched: ${FAILED[*]} (still on their old build).}"
echo "Run bash ops/next-floor.sh again to see where every store stands now."
[ ${#FAILED[@]} -eq 0 ]
