# CircularQuay browser development

Synthetic frontend development only. The local client is an end-user environment
workbench; account and operator consoles are separate presentation planes. No
backend, account connection, real credentials, crypto service or payment service
is connected. All financial/key/fleet/identity actions are explicitly simulated.

Use Node.js 22 or later. There are no package dependencies and no install step.

```sh
cd /home/user/src/2026-11-04/circularquay-browser-dev/web
npm run dev
```

One small Node process listens on two **loopback-only** ports:

| Surface | Development URL |
| --- | --- |
| Local end-user workbench | http://127.0.0.1:5181/#/workbench |
| Brief demo entry | http://127.0.0.1:5181/#/landing |
| Complete typed configuration | http://127.0.0.1:5181/#/configuration |
| Customer account | http://127.0.0.1:5180/#/account/overview |
| Operator console | http://127.0.0.1:5180/#/operator/overview |

Matt confirmed phone access through his existing authenticated Termux SSH tunnel.
Forward phone `127.0.0.1:5181` to Foo `127.0.0.1:5181`, and phone
`127.0.0.1:5180` to Foo `127.0.0.1:5180`, using the existing Foo SSH target.
This is user-confirmed access, not an automated physical-phone test. Browser
storage is device/browser/origin scoped; desktop drafts do not automatically
transfer to the phone. No firewall, public tunnel, production hosting or service
installation was created. `Ctrl+C` stops the process. Ports and ownership were
agreed with the implementation owner.

Editing source JavaScript, CSS or bundled JSON reloads connected previews. An
unsaved draft suppresses automatic reload and asks the user to save/discard it.
Artifacts under `output/` do not trigger reload. There is no bundler/build step.

```sh
npm run check
npm test
```

The syntax check covers all frontend JavaScript. Seven focused Node tests cover
HTTP privacy boundaries, JSON fidelity/duplicate handling, schema branch/type/
reference rejection and control inventory reachability. These do not execute Go,
native workloads, real providers or the repository's production qualification.

## Local workbench

Add/import synthetic `.env` variables, choose exact source references and key
profiles, edit masked values, set individual IANA-zone windows, inspect inherited
effective values/locks and resolve an explicitly labeled simulated group conflict.
The preview-time clock checks required windows before mock apply/run. Failed
candidates preserve the preceding complete generation. No program is launched.
`local`/`remote`/`hybrid` and custody controls are local design models, not new
native flags. Required independent/HSM custody denies the software model.

Workspace save/reload and JSON export/restore preserve windows, zones, profiles
and provenance. Plain `.env` exports cannot represent those policies and contain
literal values only. Export requires an explicit local acknowledgment. Native
configuration is preserved separately during workbench backup restoration.

## Complete configuration

Load the bundled canonical Linux example or explicitly select/paste local JSON.
Every reachable schema path has a typed control: grouped objects/maps, explicit
optional fields, enum/boolean selectors, references, numeric/path/text values,
lists with order controls and arbitrary non-null values with explicit types.
Progressive disclosure and path search expose advanced nested controls.

The untouched imported source and proposed document are distinct. Rendering never
adds defaults. Duplicate keys/malformed JSON reject before replacement. Unknown
fields, explicit nulls, false and empty collections survive; unsupported content
is reported and can be retained as an **invalid draft** without replacing the
active policy. Invalid numeric text blocks save/export until corrected/discarded.

Bundled schema and Linux fixture are pinned copies from the implementation
checkout. Hashes and 187-path control coverage are in `coverage.md` and the retained
`output/playwright/` evidence. Browser validation implements the keywords used by
that snapshot and bounded local reference checks. Full native permissions,
signature/include resolution, credential lifecycle and provider checks remain
separate; no browser check is a native validation or runtime qualification claim.

## Privacy and synthetic presentation

All configuration, local profiles, source references, images and workspace data
stay in browser storage. Static GETs load the bundled schema/example; user files
are read only after explicit file selection. There is no configuration upload,
hosted fetch proxy, analytics or configuration-bearing mock transport. The server
rejects non-GET/HEAD methods and query strings, serves explicit asset roots and
cannot expose local-client assets on the account/operator listener. CSP restricts
network access to that origin. Browser storage is a demo store, not a secret vault;
use synthetic data only.

Account/operator state uses a different origin/storage key. The remote role
selector changes synthetic presentation/capabilities only. Real integrations must
verify credentials and server-issued tenant/resource roles independently. UI role
selection is not authentication or a grant. The software-custody UI states the
shared runtime/KEK exposure risk; key/private values cannot be displayed here.
Revocation cannot recall copied private keys or plaintext.

Profile, theme, image and IdP controls remain local demo settings. No actual
issuer is contacted and no avatar/brand image is uploaded. The selected icon 13
contact sheet is preserved unmodified at `references/selected-icon-contact-sheet.png`,
with Library identifiers, size, SHA-256 and visual selection in
`references/selected-icon-provenance.json`. Number 13 is row 3, column 1.
This is the original raster reference, not a finished isolated/vector logo.
Dock/Guided were structural preferences, not a claimed approved final
layout. The pre-revision source is retained at
`/tmp/cquay-frontend-before-workbench/web`.

The retained coverage matrix distinguishes actual browser actions, rendered
control reachability and remaining native/provider/public-preview gaps. Publication
and integration remain coordinated with the source owner; this frontend never
modifies backend, production or BAU state.
