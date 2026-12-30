#!/usr/bin/env bash
set -euo pipefail
umask 077

# Use the official Linux runner distribution, not a shared executable tree
# that the existing owner/mode checks may refuse.
archive=go1.27.5.linux-amd64.tar.gz
sha256=174b28eaedab04ef98bf14ee72d24122d14f66fcde618c76028b61d9f88fff91
top=$(mktemp -d -- "${RUNNER_TEMP:?}/cq-go.XXXXXXXX")
(
    cd "$top"
    curl -q --fail --location --silent --show-error --proto '=https' \
        --proto-redir '=https' --output "$archive" "https://go.dev/dl/$archive"
    printf '%s  %s\n' "$sha256" "$archive" | sha256sum --check --strict
    tar --extract --gzip --file "$archive" --no-same-owner --no-same-permissions
    rm -- "$archive"
)
printf '%s\n' "$top/go/bin" >> "${GITHUB_PATH:?}"
printf 'GOROOT=%s\n' "$top/go" >> "${GITHUB_ENV:?}"
