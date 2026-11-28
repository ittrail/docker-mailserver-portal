#!/usr/bin/env bash
# Bring the pictures of the documentation up to date from the last run of the browser tests.
#
#   bash tests/run.sh --v03 browser        # writes tests/.artifacts/screenshots/
#   bash scripts/update-screenshots.sh
#
# The browser suite writes every picture as <name>-<language>-<width>.png, and the top of a
# page in one fixed size as <name>-<language>-1280-top.png. The documentation shows some of
# them: scripts/screenshots.txt lists those, one name per line without ".png"; blank lines
# and lines that start with "#" are skipped.
#
# This script copies exactly the listed pictures to docs/assets/screenshots/ and removes every
# picture there that the list does not name. When a listed picture is not among the
# artifacts, it names each one that is missing, changes nothing and ends with exit 1.
# Exit 2: the list cannot be used (missing, empty, or a line that is no picture name).
set -euo pipefail
cd "$(dirname "$0")/.."

LIST=scripts/screenshots.txt
FROM=tests/.artifacts/screenshots
TO=docs/assets/screenshots

[ -f "$LIST" ] || { echo "update-screenshots: $LIST is missing" >&2; exit 2; }

names=()
bad=0
while IFS= read -r line || [ -n "$line" ]; do
  line="${line%$'\r'}"
  line="${line#"${line%%[![:space:]]*}"}"
  line="${line%"${line##*[![:space:]]}"}"
  case "$line" in '' | '#'*) continue ;; esac
  # a name, never a path: the script deletes and overwrites by these names
  if [[ ! "$line" =~ ^[A-Za-z0-9][A-Za-z0-9_-]*$ ]]; then
    echo "update-screenshots: $LIST: not a picture name (letters, digits, '-' and '_', without \".png\"): $line" >&2
    bad=1
    continue
  fi
  for n in ${names[@]+"${names[@]}"}; do [ "$n" = "$line" ] && continue 2; done
  names+=("$line")
done < "$LIST"
[ "$bad" = 0 ] || exit 2
# an empty list would remove every picture: more likely a damaged file than a wish
[ ${#names[@]} -gt 0 ] || { echo "update-screenshots: $LIST names no picture" >&2; exit 2; }

missing=()
for n in "${names[@]}"; do
  [ -f "$FROM/$n.png" ] || missing+=("$n")
done
if [ ${#missing[@]} -gt 0 ]; then
  echo "update-screenshots: missing in $FROM/ (${#missing[@]} of ${#names[@]} listed):" >&2
  for n in "${missing[@]}"; do echo "  $n.png" >&2; done
  echo "update-screenshots: nothing was changed. Run the browser tests first (bash tests/run.sh --v03 browser), or correct $LIST." >&2
  exit 1
fi

mkdir -p "$TO"
copied=0
same=0
for n in "${names[@]}"; do
  if [ -f "$TO/$n.png" ] && cmp -s "$FROM/$n.png" "$TO/$n.png"; then
    same=$((same + 1))
  else
    cp "$FROM/$n.png" "$TO/$n.png"
    copied=$((copied + 1))
  fi
done

removed=0
for f in "$TO"/*.png; do
  [ -e "$f" ] || continue
  base="$(basename "$f" .png)"
  for n in "${names[@]}"; do [ "$n" = "$base" ] && continue 2; done
  rm -- "$f"
  echo "update-screenshots: removed $f (not in $LIST)"
  removed=$((removed + 1))
done

echo "update-screenshots: $TO/ is up to date: ${#names[@]} listed, $copied copied, $same unchanged, $removed removed."
