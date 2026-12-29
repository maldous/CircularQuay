#!/usr/bin/env bash
set -euo pipefail
umask 077
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
# shellcheck source-path=SCRIPTDIR
source ../acquire-sonar-cxx.sh

fixture="$(mktemp -d)"
trap 'rm -rf -- "$fixture"' EXIT
request_log="$fixture/requests"
release_asset='https://release-assets.githubusercontent.com/synthetic-cxx?signature=redacted'

curl() {
  local url=${!#} output=${*: -3:1}
  local actual=("$@") expected=(--disable --proto '=https' --max-redirs 0 --connect-timeout 15 --max-time 90
    --max-filesize "$cxx_bytes" --fail --silent --write-out '%{http_code} %{redirect_url}'
    --output "$output" -- "$url")
  [[ "${#actual[@]}" == "${#expected[@]}" ]] || return 1
  local i
  for i in "${!expected[@]}"; do
    [[ "${actual[$i]}" == "${expected[$i]}" ]] || return 1
  done
  printf '%s\n' "$url" >> "$request_log"
  printf 'fixture bytes' > "$output"
  if [[ "$url" == "$cxx_release_url" ]]; then
    printf '%s' "$origin_response"
    return "${origin_status:-0}"
  fi
  [[ "$url" == "$release_asset" ]] || return 1
  printf '%s' "$asset_response"
}

must_refuse() {
  if "$@"; then
    printf 'unexpected success: %s\n' "$1" >&2
    exit 1
  fi
}

partial="$fixture/body"
origin_response='200 '
cxx_download "$partial"
[[ "$(cat "$partial")" == 'fixture bytes' ]]
[[ "$(cat "$request_log")" == "$cxx_release_url" ]]

asset_response='200 '
origin_response="302 $release_asset"
: > "$request_log"
cxx_download "$partial"
[[ "$(cat "$request_log")" == "$cxx_release_url"$'\n'"$release_asset" ]]

for invalid in '302 https://example.invalid/file' '302 http://release-assets.githubusercontent.com/file' \
  '302 https://release-assets.githubusercontent.com.evil.invalid/file' \
  '302 https://release-assets.githubusercontent.com/file with-space' '404 ' '206 '; do
  origin_response=$invalid
  : > "$request_log"
  must_refuse cxx_download "$partial"
  [[ "$(cat "$request_log")" == "$cxx_release_url" ]]
done

origin_response="302 $release_asset"
asset_response="302 $release_asset"
: > "$request_log"
must_refuse cxx_download "$partial"
[[ "$(cat "$request_log")" == "$cxx_release_url"$'\n'"$release_asset" ]]

origin_response='200 '
origin_status=63
must_refuse cxx_acquire "$fixture/rejected-transport" "$cxx_bytes" "$cxx_sha256"
[[ ! -e "$fixture/rejected-transport" ]]
origin_status=0
must_refuse cxx_acquire "$fixture/rejected-pin" "$cxx_bytes" "$cxx_sha256"
[[ ! -e "$fixture/rejected-pin" ]]

digest="$(printf 'fixture bytes' | sha256sum)"
digest=${digest%% *}
cxx_verify "$partial" 13 "$digest"
must_refuse cxx_verify "$partial" 12 "$digest"
must_refuse cxx_verify "$partial" 13 "$cxx_sha256"
ln -s -- "$partial" "$fixture/symlink"
must_refuse cxx_verify "$fixture/symlink" 13 "$digest"

mkdir -m 700 -- "$fixture/existing"
printf 'original' > "$fixture/existing/$cxx_jar"
ln -s -- "$fixture" "$fixture/alias"
mkdir -m 755 -- "$fixture/public"
for target in "$fixture/existing" "$fixture/alias/output" "$fixture/public/output" \
  "$fixture/../output" "$fixture/" 'relative'; do
  : > "$request_log"
  must_refuse cxx_acquire "$target" "$cxx_bytes" "$cxx_sha256"
  [[ ! -s "$request_log" ]]
done
[[ "$(cat "$fixture/existing/$cxx_jar")" == 'original' ]]

cxx_acquire "$fixture/accepted" 13 "$digest"
[[ "$(cat "$fixture/accepted/$cxx_jar")" == 'fixture bytes' ]]
[[ "$(stat -c %a -- "$fixture/accepted")" == 700 ]]
[[ "$(stat -c %a:%h -- "$fixture/accepted/$cxx_jar")" == 600:1 ]]
[[ ! -e "$fixture/accepted/.incomplete" ]]
printf 'Sonar-CXX offline acquisition fixtures passed\n'

plugins="$fixture/installed.json"
cache="$fixture/cache.json"
cat > "$plugins" <<'JSON'
{"plugins":[{"key":"python"},{"key":"cxx","version":"2.3.1 (build 1656)",
  "filename":"sonar-cxx-plugin-2.3.1.1656.jar","type":"EXTERNAL","editionBundled":false,
  "implementationBuild":"181d356c94020f92a8d940ba4243b3eafd4cabf7",
  "hash":"9d3c89ea79ab897c29e395d5b7e5e942"}]}
JSON
jq -n --arg digest "$cxx_sha256" '{
  expected_sha256: $digest, scanner_cached_cxx_analyzers: [
    {sha256: $digest, path: "cache/9d3c89ea79ab897c29e395d5b7e5e942/sonar-cxx-plugin.jar"}
  ]
}' > "$cache"
cxx_verify_loaded "$plugins" "$cache"
for change in '.plugins |= .[:1]' '.plugins += [.plugins[1]]' '.plugins[1].version = "2.3.1.1656"' \
  '.plugins[1].filename = "other.jar"' '.plugins[1].type = "BUNDLED"' '.plugins[1].editionBundled = true' \
  'del(.plugins[1].implementationBuild)' '.plugins[1].hash = "different"' '.,.'; do
  jq "$change" "$plugins" > "$fixture/invalid"
  must_refuse cxx_verify_loaded "$fixture/invalid" "$cache"
done
for change in '.expected_sha256 = "wrong"' '.scanner_cached_cxx_analyzers |= . + .' \
  '.scanner_cached_cxx_analyzers[0].path = "cache/other/sonar-cxx-plugin.jar"' \
  '.scanner_cached_cxx_analyzers[0].sha256 = "different"' '.,.'; do
  jq "$change" "$cache" > "$fixture/invalid"
  must_refuse cxx_verify_loaded "$plugins" "$fixture/invalid"
done
printf 'Sonar-CXX installed and cached analyzer fixtures passed\n'
