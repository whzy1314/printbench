#!/usr/bin/env bash
# Run from the repository root. This only builds local files.
set -euo pipefail
if [[ $# != 2 ]]; then
  echo "Usage: $0 vMAJOR.MINOR.PATCH NEW_OUTPUT_DIRECTORY" >&2
  exit 2
fi
tag=$1
out=$2
version=$(python3 -B -c 'from printbench import __version__; print(__version__)')
if [[ ! "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ || "$tag" != "v$version" ]]; then
  echo "Tag must match PrintBench v$version" >&2
  exit 1
fi
if ! grep -Fxq "version: $version" charts/printbench/Chart.yaml ||
   ! grep -Fxq "appVersion: \"$version\"" charts/printbench/Chart.yaml ||
   [[ ! -s "releases/$tag.md" ]]; then
  echo "Check the chart version, appVersion and releases/$tag.md before packaging." >&2
  exit 1
fi
mkdir -- "$out"
python3 -B tools/sync_skill.py --check --zip "$out/printbench-skill-$version.zip"
helm package charts/printbench --destination "$out"
(
  cd "$out"
  shasum -a 256 "printbench-$version.tgz" "printbench-skill-$version.zip" > SHA256SUMS
)
