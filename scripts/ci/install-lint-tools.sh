#!/usr/bin/env bash
set -euo pipefail

use_installed=0
for arg in "$@"; do
  case "$arg" in
    --use-installed)
      use_installed=1
      ;;
    -h | --help)
      printf 'Usage: install-lint-tools.sh [--use-installed]\n' >&2
      exit 0
      ;;
    *)
      printf 'Unknown argument: %s\n' "$arg" >&2
      exit 1
      ;;
  esac
done

tmp=""
cleanup() {
  if [[ -n "${tmp:-}" ]]; then
    rm -rf -- "$tmp"
  fi
  trap - EXIT INT TERM
}
trap cleanup EXIT
trap 'cleanup; exit 130' INT
trap 'cleanup; exit 143' TERM

repo_root="$(git rev-parse --show-toplevel)"
cd "$repo_root"

if [[ "$use_installed" -eq 1 ]]; then
  actionlint_bin="$(command -v actionlint || true)"
  shellcheck_bin="$(command -v shellcheck || true)"
  if [[ -z "$actionlint_bin" || ! -x "$actionlint_bin" ]]; then
    printf 'actionlint is not installed or not executable on PATH.\n' >&2
    exit 1
  fi
  if [[ -z "$shellcheck_bin" || ! -x "$shellcheck_bin" ]]; then
    printf 'shellcheck is not installed or not executable on PATH.\n' >&2
    exit 1
  fi
else
  os="$(uname -s)"
  if [[ "$os" != "Linux" ]]; then
    printf 'Unsupported OS for pinned Linux binary download: %s (pass --use-installed locally).\n' "$os" >&2
    exit 1
  fi

  arch="$(uname -m)"
  case "$arch" in
    x86_64)
      actionlint_arch="amd64"
      actionlint_sha256="8aca8db96f1b94770f1b0d72b6dddcb1ebb8123cb3712530b08cc387b349a3d8"
      shellcheck_arch="x86_64"
      shellcheck_sha256="28827970d4166f58329182a0593f506ea54b40e34f18414ff43392baff9dc754"
      ;;
    aarch64 | arm64)
      actionlint_arch="arm64"
      actionlint_sha256="325e971b6ba9bfa504672e29be93c24981eeb1c07576d730e9f7c8805afff0c6"
      shellcheck_arch="aarch64"
      shellcheck_sha256="ce1d8583a588c1065afc6808ee2d80746d463228323281e625300b3c5df35491"
      ;;
    *)
      printf 'Unsupported architecture: %s\n' "$arch" >&2
      exit 1
      ;;
  esac

  tmp="$(mktemp -d)"
  curl -fsSL "https://github.com/rhysd/actionlint/releases/download/v1.7.12/actionlint_1.7.12_linux_${actionlint_arch}.tar.gz" -o "$tmp/actionlint.tar.gz"
  printf '%s  %s\n' "$actionlint_sha256" "$tmp/actionlint.tar.gz" | sha256sum -c -
  tar -xzf "$tmp/actionlint.tar.gz" -C "$tmp" actionlint

  curl -fsSL "https://github.com/koalaman/shellcheck/releases/download/v0.12.0/shellcheck-v0.12.0.linux.${shellcheck_arch}.tar.xz" -o "$tmp/shellcheck.tar.xz"
  printf '%s  %s\n' "$shellcheck_sha256" "$tmp/shellcheck.tar.xz" | sha256sum -c -
  tar -xJf "$tmp/shellcheck.tar.xz" -C "$tmp" shellcheck-v0.12.0/shellcheck

  actionlint_bin="$tmp/actionlint"
  shellcheck_bin="$tmp/shellcheck-v0.12.0/shellcheck"
  test -x "$actionlint_bin"
  test -x "$shellcheck_bin"
fi

"$actionlint_bin" -version >/dev/null
"$shellcheck_bin" --version >/dev/null

workflow_files=()
while IFS= read -r -d '' file; do
  workflow_files+=("$file")
done < <(git ls-files -z --cached --others --exclude-standard --deduplicate -- '.github/workflows/*.yml' '.github/workflows/*.yaml')

if [[ "${#workflow_files[@]}" -eq 0 ]]; then
  printf 'No workflow files found under .github/workflows/.\n' >&2
  exit 1
fi
"$actionlint_bin" -shellcheck "$shellcheck_bin" "${workflow_files[@]}"

shell_files=()
while IFS= read -r -d '' file; do
  shell_files+=("$file")
done < <(git ls-files -z --cached --others --exclude-standard --deduplicate -- '*.sh' '*.bash')

if [[ "${#shell_files[@]}" -gt 0 ]]; then
  "$shellcheck_bin" "${shell_files[@]}"
fi
