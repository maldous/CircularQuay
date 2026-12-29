#!/usr/bin/env bash
# Offline fixtures exercise only Maven acquisition. All curl calls are stubs.
set -euo pipefail
umask 077

tools_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
# shellcheck source=tools/build-sonar-python.sh
source "$tools_dir/build-sonar-python.sh"

fixture="$(mktemp -d)"
trap 'rm -rf -- "$fixture"' EXIT

fail() {
  printf 'Maven fixture failed: %s\n' "$*" >&2
  exit 1
}

check_real_digest_and_size() {
  local sample="$fixture/sample" sha256 sha512 wrong
  printf 'offline fixture bytes\n' >"$sample"
  sha256="$(sha256sum <"$sample")"
  sha512="$(sha512sum <"$sample")"
  sha256=${sha256%% *}
  sha512=${sha512%% *}
  maven_verify_archive "$sample" "$sha256" "$sha512" || fail 'both real fixture digests should pass'
  printf -v wrong '%0128d' 0
  if maven_verify_archive "$sample" "$sha256" "$wrong"; then
    fail 'bad SHA-512 was accepted'
  fi
  printf -v wrong '%064d' 0
  if maven_verify_archive "$sample" "$wrong" "$sha512"; then
    fail 'bad SHA-256 was accepted'
  fi
  ln -s "$sample" "$sample.link"
  if maven_verify_archive "$sample.link" "$sha256" "$sha512"; then
    fail 'symbolic archive was accepted'
  fi
  : >"$sample"
  if maven_verify_archive "$sample" "$sha256" "$sha512"; then
    fail 'empty archive was accepted'
  fi
  truncate -s 20000001 "$sample"
  sha256="$(sha256sum <"$sample")"
  sha512="$(sha512sum <"$sample")"
  if maven_verify_archive "$sample" "${sha256%% *}" "${sha512%% *}"; then
    fail 'oversize archive with correct digests was accepted'
  fi
}

acquisition_case() (
  local name=$1 primary=$2 secondary=$3 digests=$4 want_exit=$5 want_origins=$6 want_checks=$7
  local folder="$fixture/$name" archive="$fixture/$name/maven.tar.gz"
  local test_path='maven/maven-3/3.9.16/binaries/apache-maven-3.9.16-bin.tar.gz'
  mkdir -- "$folder"
  : >"$folder/origins"
  : >"$folder/checks"

  stub_refuse() {
    printf '%s\n' "$1" >"$folder/stub-error"
    return 91
  }

  curl() {
    local origin outcome destination index
    local -a args=("$@") options=(
      --disable --proto '=https' --max-redirs 0 --connect-timeout 15 --max-time 180
      --max-filesize 20000000 --fail --silent --write-out '%{http_code}' --output
    )
    [[ $# == 19 ]] || { stub_refuse 'wrong curl arguments'; return $?; }
    for index in "${!options[@]}"; do
      [[ "${args[index]}" == "${options[index]}" ]] || { stub_refuse 'missing or changed curl guard'; return $?; }
    done
    destination=${args[16]}
    [[ "${args[17]}" == -- && "$destination" == "$archive".partial.* ]] ||
      { stub_refuse 'wrong destination or URL boundary'; return $?; }
    case "${args[18]}" in
      "https://dlcdn.apache.org/$test_path") origin=cdn; outcome=$primary ;;
      "https://archive.apache.org/dist/$test_path") origin=archive; outcome=$secondary ;;
      *) stub_refuse 'unexpected origin'; return $? ;;
    esac
    if [[ "$origin" == archive && -e "$destination" ]]; then
      stub_refuse 'partial CDN file remained before fallback'
      return $?
    fi
    printf '%s\n' "$origin" >>"$folder/origins"
    printf 'inert bytes from %s\n' "$origin" >"$destination"
    printf 'untrusted curl diagnostic\n' >&2
    printf '%s' "${outcome#*:}"
    return "${outcome%%:*}"
  }

  check_pin() {
    local algorithm=$1 expected=$2 record
    shift 2
    [[ "$*" == '--check --status -' ]] || { stub_refuse 'unbounded checksum output'; return $?; }
    IFS= read -r record || { stub_refuse 'missing pin record'; return $?; }
    [[ "$record" == "$expected  $archive".partial.* ]] || { stub_refuse 'incorrect artifact pin'; return $?; }
    printf '%s\n' "$algorithm" >>"$folder/checks"
    [[ "$digests" != "$algorithm" ]]
  }

  sha256sum() {
    check_pin 256 80ffca22aed9e8b9713a232f3394fd81d7f20322df75efdb2b047dbd3e3a23bb "$@"
  }

  sha512sum() {
    check_pin 512 831a8591fe20c8243b1dbe7d71e3244f31d1665b0804b2e825e38cbbe5ce0cafb8338851f90780735568773e0a6cd07bbec107cda0b896b008b861075358b6f6 "$@"
  }

  local status=0
  maven_acquire_archive "$archive" >"$folder/log" 2>&1 || status=$?
  [[ ! -e "$folder/stub-error" ]] || fail "$name: $(<"$folder/stub-error")"
  [[ "$status" == "$want_exit" ]] || fail "$name returned $status"
  local -a origins checks
  mapfile -t origins <"$folder/origins"
  mapfile -t checks <"$folder/checks"
  [[ "${origins[*]}" == "$want_origins" ]] || fail "$name contacted unexpected origins"
  [[ "${checks[*]}" == "$want_checks" ]] || fail "$name used unexpected checksum gates"
  if (( want_exit == 0 )); then
    [[ -s "$archive" ]] || fail "$name did not promote its verified archive"
  else
    [[ ! -e "$archive" ]] || fail "$name left an unverified archive"
  fi
  if compgen -G "$archive.partial.*" >/dev/null; then
    fail "$name left a partial file"
  fi
  if grep -Fq 'untrusted curl diagnostic' "$folder/log"; then
    fail "$name exposed raw curl diagnostics"
  fi
)

check_real_digest_and_size
acquisition_case cdn-success 0:200 0:200 pass 0 'cdn' '256 512'
acquisition_case stale-cdn 22:404 0:200 pass 0 'cdn archive' '256 512'
acquisition_case timeout 28:200 0:200 pass 0 'cdn archive' '256 512'
acquisition_case connection 7:000 0:200 pass 0 'cdn archive' '256 512'
acquisition_case fallback-exhausted 28:200 28:200 pass 1 'cdn archive' ''
acquisition_case redirect 0:302 0:200 pass 1 'cdn' ''
acquisition_case server-failure 22:503 0:200 pass 1 'cdn' ''
acquisition_case certificate 60:000 0:200 pass 1 'cdn' ''
acquisition_case size-limit 63:200 0:200 pass 1 'cdn' ''
acquisition_case partial-response 18:200 0:200 pass 1 'cdn' ''
acquisition_case bad-sha256 0:200 0:200 256 1 'cdn' '256'
acquisition_case bad-sha512 0:200 0:200 512 1 'cdn' '256 512'
acquisition_case bad-archive-sha512 22:404 0:200 512 1 'cdn archive' '256 512'

printf 'Maven acquisition fixtures passed\n'
