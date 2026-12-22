#!/usr/bin/env bash
# Runs `harnessed update --pr` with the libraries the workflow names. Every input arrives as an
# environment variable (see action.yml), so nothing here is built from text pasted into a script.
set -euo pipefail

if [[ ! "${HARNESSED_VERSION:-}" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]]; then
  echo "harnessed-version must be an exact version, such as 1.0.0, not \"${HARNESSED_VERSION:-}\"." >&2
  exit 2
fi

harnessed() {
  npm exec --yes --package="@yeyo11/harnessed@${HARNESSED_VERSION}" -- harnessed "$@"
}

added=0
while read -r address wait_days rest; do
  if [[ -z "${address:-}" || "${address}" == \#* ]]; then
    continue
  fi
  if [[ -n "${rest:-}" ]]; then
    echo "A line of \"libraries\" is \"<address>\" or \"<address> <wait days>\", not \"${address} ${wait_days} ${rest}\"." >&2
    exit 2
  fi
  if [[ -n "${wait_days:-}" ]]; then
    harnessed library add --wait-days "${wait_days}" -- "${address}"
  else
    harnessed library add -- "${address}"
  fi
  added=$((added + 1))
done <<< "${HARNESSED_LIBRARIES:-}"

if [[ "${added}" -eq 0 ]]; then
  echo "\"libraries\" names no library." >&2
  exit 2
fi

args=(update --pr)
if [[ -n "${HARNESSED_BASE:-}" ]]; then
  args+=(--base "${HARNESSED_BASE}")
fi
if [[ -n "${HARNESSED_HARNESS:-}" ]]; then
  args+=(-- "${HARNESSED_HARNESS}")
fi
harnessed "${args[@]}"
