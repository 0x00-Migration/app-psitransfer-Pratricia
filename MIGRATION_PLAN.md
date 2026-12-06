# Migration plan — PsiTransfer on Dopame OS

## Decision: keep the upstream frontend

The frontend is **not a rewrite**. It is the upstream PsiTransfer v2.4.6
frontend, kept in the repository in its original shape:

| Upstream piece | In this repo | Treatment |
| --- | --- | --- |
| `public/pug/*.pug` | same paths | Original templates; upload/download/error unchanged apart from a nav bar and the share/open additions |
| `public/assets/styles.css` | same | Byte-for-byte upstream stylesheet |
| `public/assets/babel-polyfill.js`, `favicon.ico`, `polyfill.js` | same | Kept |
| `app/src/*.vue`, `app/src/**` | same | Original Vue 2 components and Vuex store |
| `app/webpack.config.js`, `app/package.json` | same | Original webpack 5 + Vue 2 build; only `npm install` updated its lockfile |
| `public/app/*.js` | same paths | Rebuilt from the original source with the original webpack config, production mode |
| `lang/*.js` | same | All upstream translations; `en`/`zh` gained three Dopame strings |

The app is served with `entry: "/"`, so the backend renders the same Pug pages
that upstream rendered with Express. `public/` is still served at the app root,
so the original `<base href="/">`, `app/common.js`, `assets/styles.css` and
fonts/icons load exactly as before.

## Backend replacement

Upstream: `app.js` + `lib/endpoints.js` (Express 5), `lib/tusboy`, `lib/db.js`,
`lib/store.js`, Pug, `@node-rs/argon2`.

This repo: one `server.ts` with `export default { fetch }`, using only
`node:*` + `pug` + `fflate` + `tar-stream`. acdev turns `server.ts` into
`backend/server.js` and replaces `listen()` with the app's private socket.

It implements the requests the original page actually makes:

| Request | Purpose |
| --- | --- |
| `GET /` | original upload Pug page + Vue upload app |
| `GET /<sid>` | original download Pug page + Vue download app |
| `GET /config.json` | retentions, default retention, limits, QR disabled |
| `GET /lang.json` | upstream translations by `Accept-Language` |
| `GET /<sid>.json` | file list, password check, archive token, max preview size |
| `POST /files` | tus creation (`Upload-Length`, `Upload-Metadata`, `Location`) |
| `PATCH /files/<sid>++<key>` | tus append (`Upload-Offset`, `Content-Type`) |
| `HEAD /files/<sid>++<key>` | tus resume information |
| `PATCH /files/<sid>?lock=yes` | bucket lock after the last upload |
| `GET /files/<sid>++<key>` | single file, password token enforced |
| `GET /files/<sid>++<token>.zip` | streaming ZIP |
| `GET /files/<sid>++<token>.tar.gz` | streaming tar.gz |
| `GET /api/buckets` | Dopame-only Received list |
| `GET /received` | Dopame-only Pug page |

Password data is written as an Argon2id hash by `Bun.password` (scrypt fallback
on Node). No native addon is shipped. Direct file URLs from a protected bucket
need the HMAC token embedded by `/<sid>.json`; the archive token is an HMAC over
the bucket keys. Tokens are stored in `data/secret`, so they survive a backend
restart.

## Dopame-only frontend patches

All changes are minimal and local; the visual language is the upstream
Bootstrap-like stylesheet.

1. **Nav bar** in `upload.pug`, `download.pug` and the new `received.pug`:
   “发送文件 / Send” and “接收 / Received”.
2. **Received page** (`public/pug/received.pug` + `public/assets/received.js`):
   lists local buckets with active/expired/one-time/password badges, and an
   open-link form accepting `psitransfer://<sid>`, a URL, or a bare code.
3. **Share link** (`app/src/Upload/store/upload.js`): returns
   `psitransfer://<sid>` instead of `<base>/<sid>`.
4. **Open button** (`app/src/Upload.vue`): a button next to “copy” opens
   `/<sid>` in the same window.
5. **New upload** (`app/src/Upload.vue`): removed `confirm()` (always false in
   Dopame); the button reloads.
6. **Clipboard** (`app/src/common/Clipboard.vue`): `navigator.clipboard`
   first, old `execCommand` fallback.
7. **Download** (`app/src/Download.vue` + `app/src/common/acde.js`): click a
   row or archive button → fetch the original URL and stream the bytes into the
   Downloads place with `acde:fs.openWrite`/`writeChunk`/`commitWrite`, then
   show “Saved to Downloads: …”. If `acde:fs` is missing it falls back to the
   original anchor download. A 410 response shows the one-time/expired message
   and hides the file panel.
8. **Drag & drop** (`app/src/Upload/Files.vue`): upstream used the `drag-drop`
   package, whose `processEntry(item.webkitGetAsEntry())` throws when Dopame
   returns `null` (`entry.isFile`). The component now installs the same
   full-screen `.drag` class/listeners itself: `dataTransfer.files` first, then
   null-guarded `items.getAsFile()` and `webkitGetAsEntry()`, dispatching the
   same `upload/addFiles` action as the file picker. Directories and null
   entries are skipped, never thrown.
9. **QR button** disabled (`disableQrCode: true`) instead of fixing the
   `window.open(blob:)` flow; it is not part of the required features.

The original upload progress, file rows, comments, settings, password field,
share link, preview modal, ZIP/tar buttons and download table are untouched.

## UI differences from upstream (visible)

- A two-link nav bar at the top of every page.
- A new “Received” page (does not exist upstream).
- After upload: the link is `psitransfer://…` and there is an extra “Open”
  button; the QR button is hidden.
- On download: a green “Saved to Downloads” line can appear; one-time/expired
  responses show an error and no file table.
- No admin page and no upload-password login screen (both disabled by config).

## Data migration

Upstream stored `data/<sid>/<key>` and a `.json` sidecar per file, with passwords
in metadata. This app stores the same information under
`$ACDE_APP_DATA/data/buckets/<sid>/` (`bucket.json`, `<key>.json`, `<key>.bin`).
There is no importer for an existing upstream `data/` directory; this is a new
Dopame app installation, so no upstream data is present.

## Validation plan / status

- [x] `bun install --frozen-lockfile`
- [x] `acdev check --platform linux`
- [x] `acdev build`
- [x] `acdev test` — 4 tests, twice on the host (uploads injected with
      `File`/`DataTransfer` drop events, not the host-only `acde.chooseFiles`)
- [x] `acdev test --vm --workers 1` — 4/4 in the Dopame OS guest; the test
      re-acquires the window after every navigation because guest window ids
      change
- [x] manual multi-file upload with progress
- [x] drag & drop through `acdev drop ... --at 400,420`, then upload
- [x] e2e drag & drop through injected `DataTransfer` events
- [x] file picker still works after the drop-handler change
- [x] single file and ZIP saved to Dopame Downloads with expected bytes
- [x] password refused without/with wrong password, accepted with the right one
- [x] one-time download then 410 on the link and JSON
- [x] full `acdev stop` / `acdev dev` restart; buckets and states still present
- [x] no page console errors and no unhandled backend exception in the tested
      flows

## Remaining work / accepted scope

Not in the four required features and therefore not migrated: admin page,
upload password, webhooks/plugins, SMTP mail sending, SSL/base-URL/proxy
configuration, QR generation, tus termination, background max-age cleanup.
The implementation keeps upstream tar.gz as a bonus; ZIP is store-only (no
deflate), which is recorded in the README.
