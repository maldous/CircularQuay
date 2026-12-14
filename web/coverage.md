# Current frontend coverage

The browser surface is a synthetic, client-local demonstration. It has no
backend, provider, billing, identity, key-service, fleet, or production
qualification claim.

## Current boundary

| Area | Current requirement |
| --- | --- |
| Configuration | Preserve JSON shape and unknown values until validation accepts a complete candidate. |
| Privacy | Keep drafts, generated help, and local assets in the browser or selected local source. Do not transmit configuration or credentials. |
| Authority | Treat account, operator, identity, billing, migration, and provider controls as synthetic UI states. |
| Accessibility | Maintain semantic controls, keyboard support, responsive layouts, and clear error states. |
| Integration | Bind any future backend or native action to its own authorization, implementation, and qualification evidence. |

Run the documented browser checks from [web/README.md](README.md) after an
approved change. Record a current result with source revision, schema and
fixture digests, Node version, command, outcome, and retained output location.
The [retained browser evidence](archive/browser-evidence.md) is available only
for its original source and does not qualify the current frontend.
