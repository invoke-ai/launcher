#!/usr/bin/env bash
# Fail if any packaged native module needs a newer glibc than MAX_GLIBC (#184).
# Usage: scripts/checkGlibcVersion.sh [dist-dir]   (MAX_GLIBC defaults to 2.35, Ubuntu 22.04)
set -euo pipefail

dist="${1:-dist}"
max="${MAX_GLIBC:-2.35}"
found=0
fail=0

while IFS= read -r -d '' f; do
  found=1
  need=$(objdump -T "$f" | grep -o 'GLIBC_[0-9.]*' | sed 's/^GLIBC_//' | sort -uV | tail -n1 || true)
  echo "${f}: needs glibc ${need:-none}"
  if [ -n "$need" ] && [ "$(printf '%s\n%s\n' "$need" "$max" | sort -V | tail -n1)" != "$max" ]; then
    echo "::error file=${f}::needs glibc ${need}, above the supported ${max}"
    fail=1
  fi
done < <(find "$dist" -path '*-unpacked/*' -name '*.node' -print0)

if [ "$found" -eq 0 ]; then
  echo "::error::no native modules found under ${dist}/*-unpacked"
  exit 1
fi
exit "$fail"
