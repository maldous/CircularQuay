#!/usr/bin/env bash
# Retain the pinned LGPL-3.0-or-later release in task-owned state.
# The JAR is a scanner input and stays outside uploaded evidence.
readonly cxx_jar='sonar-cxx-plugin-2.3.1.1656.jar'
readonly cxx_release_url="https://github.com/SonarOpenCommunity/sonar-cxx/releases/download/cxx-2.3.1/$cxx_jar"
readonly cxx_bytes=12382500
readonly cxx_sha256=b64327bf680a9fe4a04bb04f13ecbe679f4611c6908ec9eb0df027229d183a8a

# Sonar reports the manifest display version here, distinct from the package
# version in the filename. The registry hash identifies the cache directory.
# Only the pinned SHA-256 authenticates the bytes at the server and scanner.
cxx_verify_loaded() {
  jq -es --arg jar "$cxx_jar" --arg digest "$cxx_sha256" --slurpfile scanner "$2" '
    [.[0].plugins[] | select(.key == "cxx")] as $plugins
    | $plugins[0] as $plugin
    | length == 1 and (.[0].plugins | type == "array")
      and ($plugins | length == 1)
      and $plugin.version == "2.3.1 (build 1656)"
      and $plugin.filename == $jar
      and $plugin.implementationBuild == "181d356c94020f92a8d940ba4243b3eafd4cabf7"
      and $plugin.type == "EXTERNAL" and $plugin.editionBundled == false
      and $plugin.hash == "9d3c89ea79ab897c29e395d5b7e5e942"
      and ($scanner | length == 1)
      and $scanner[0].expected_sha256 == $digest
      and $scanner[0].scanner_cached_cxx_analyzers == [
        {path: ("cache/" + $plugin.hash + "/sonar-cxx-plugin.jar"), sha256: $digest}
      ]
  ' "$1" >/dev/null
}

cxx_request() {
  curl --disable --proto '=https' --max-redirs 0 --connect-timeout 15 --max-time 90 \
    --max-filesize "$cxx_bytes" --fail --silent --write-out '%{http_code} %{redirect_url}' \
    --output "$2" -- "$1" 2>/dev/null
}

cxx_download() {
  local partial=$1 response redirect
  response="$(cxx_request "$cxx_release_url" "$partial")" || return 1
  case "$response" in
    '200 ') return 0 ;;
    '302 https://release-assets.githubusercontent.com/'*)
      redirect=${response#302 }
      [[ "$redirect" != *[[:space:]]* ]] || return 1
      response="$(cxx_request "$redirect" "$partial")" || return 1
      [[ "$response" == '200 ' ]]
      ;;
    *) return 1 ;;
  esac
}

cxx_verify() {
  local partial=$1 expected_bytes=$2 expected_sha256=$3 bytes digest
  [[ -f "$partial" && ! -L "$partial" ]] || return 1
  bytes="$(stat -c %s -- "$partial" 2>/dev/null)" || return 1
  [[ "$bytes" == "$expected_bytes" ]] || return 1
  digest="$(sha256sum < "$partial" 2>/dev/null)" || return 1
  [[ "${digest%% *}" == "$expected_sha256" ]]
}

cxx_acquire() (
  local output=$1 expected_bytes=$2 expected_sha256=$3
  local parent physical mode partial
  umask 077
  [[ "$output" =~ ^/[A-Za-z0-9_./-]+$ && "$output" != */ ]] || return 1
  parent=${output%/*}
  [[ -O "$parent" && ${output##*/} != . && ${output##*/} != .. ]] || return 1
  physical="$(cd -- "$parent" 2>/dev/null && pwd -P)" || return 1
  [[ "$physical" == "$parent" ]] || return 1
  mode="$(stat -c %a -- "$parent" 2>/dev/null)" || return 1
  [[ "$mode" == 700 ]] || return 1
  mkdir -m 700 -- "$output" 2>/dev/null || return 1
  partial="$output/.incomplete"
  trap 'rm -f -- "$partial" 2>/dev/null || :; rmdir -- "$output" 2>/dev/null || :' EXIT
  cxx_download "$partial" &&
    cxx_verify "$partial" "$expected_bytes" "$expected_sha256" &&
    ln -T -- "$partial" "$output/$cxx_jar" 2>/dev/null
)

# Fixtures source the helpers offline.
if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  set +x
  if [[ "$#" != 1 ]]; then
    printf 'usage: acquire-sonar-cxx.sh ABSOLUTE_FRESH_OUTPUT_DIRECTORY\n' >&2
    exit 2
  fi
  if ! cxx_acquire "$1" "$cxx_bytes" "$cxx_sha256"; then
    printf 'sonar-cxx-acquisition-failed\n' >&2
    exit 1
  fi
fi
