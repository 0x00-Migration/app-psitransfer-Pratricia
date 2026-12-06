# PsiTransfer for Dopame OS

A Dopame OS migration of [PsiTransfer](https://github.com/psi-4ward/psitransfer)
**v2.4.6** — simple self-hosted file transfer: multiple files, progress, a
download link, a download password, one-time links and ZIP archives.

The original Pug pages, original stylesheet and the original Vue 2 components
are kept. Only the backend was replaced (Express + tusboy → a Bun `fetch`
handler) and a small Dopame entry layer was added. See
[MIGRATION_PLAN.md](MIGRATION_PLAN.md) for the precise differences.

## Install on Dopame OS (acceptance)

Install the app package built from this repository, then open **PsiTransfer** from the app list. At runtime no `bun install`, `acdev build`, config edits or manual dependency steps are needed; the frontend build, backend and bundled programs are inside the package.

The source-build steps below are only for development and for reproducing the package.

## Requirements

- Dopame OS with **acdev 1.2.3** (contract level 1)
- **Bun 1.4.5** (the app backend runs on Bun)
- No database, no external service, no network access at runtime

## Build from source (development)

From this repository, on the machine where Dopame OS runs:

```bash
bun install --frozen-lockfile
acdev check --platform linux
acdev build
acdev install
```

Then open **PsiTransfer** from the Dopame app list. `acdev install` builds the
package and puts it in `$XDG_DATA_HOME/acde/packages`; if the list is already
open, refresh/reopen it.

`public/app/*` already contains the production frontend build. You only need to
rebuild it after changing `app/src`:

```bash
npm --prefix app install
npm --prefix app run build
```

The frontend uses the upstream webpack 5 / Vue 2 toolchain; the backend needs
only the dependencies in `package.json` (Pug, fflate, tar-stream).

## How to use

1. **发送 / Send** — drop files or click the picker. Select several files if
   you want. Each file shows its own progress and the page shows the total.
   Drag & drop uses the standard `dataTransfer.files` list first; if the runtime
   supplies an item whose `webkitGetAsEntry()` is null, it is skipped instead of
   throwing.
2. Choose **Retention** and, optionally, a **Password** (提取码).
3. Click **upload**. When it completes, the page shows
   `psitransfer://<sid>` and an **Open** button that opens the download page in
   the same window.
4. **接收 / Received** lists transfers saved on this machine. Paste a
   `psitransfer://...` link (or just the code) into **Open link** to open one.
5. On the download page, click a row to save one file, or **zip** / **tar.gz**
   to save everything. Downloads are written to the Dopame **Downloads**
   folder.
6. A password-protected link asks for the password before showing files or
   allowing a download.
7. A **one-time** link works once. After the first successful download, the
   link page and `.json` endpoint report that it has expired.

The interface language follows the system/browser language (upstream
translations; Chinese and English are complete).

## Where data lives

Everything is under `ACDE_APP_DATA` (on Dopame Linux normally
`~/.local/share/acde/apps/psitransfer`):

```text
data/
  secret                       HMAC key for download tokens
  buckets/
    <sid>/
      bucket.json              creation time, retention, password hash, consumed state
      <key>.json               file name, type, size, completion
      <key>.bin                file bytes
```

The data is written with atomic metadata renames. A full quit and reopen of the
app keeps uploads, passwords, one-time state and expiry state. Deleting the
folder is the only way to erase the app's data.

Limits: 512 MiB per file, 2 GiB per bucket.

## Services and communication

- Bundled with the app: none beyond the app's own backend and static assets.
- Installed on the machine: none.
- Backend: one Bun `fetch` handler on the app's private Dopame socket; the page uses same-origin `/api` and file routes.

## AI tools used

Migration, code changes, tests and documentation were assisted by the OpenCode coding agent (DeepSeek V4.1 Flash). No unpublished upstream development documents were shared with external AI tools.

## Differences from upstream PsiTransfer v2.4.6

**Kept from upstream**

- The Pug page structure, `public/assets/styles.css` and the Vue 2 upload /
  download components and interactions (drag & drop, progress, comments,
  retention, password field, share link, clipboard, preview modal).
- The HTTP API used by that frontend: `/config.json`, `/lang.json`,
  `/<sid>.json`, `/files/:fid`, `/files` tus creation/PATCH/HEAD/OPTIONS,
  `PATCH /files/<sid>?lock=yes`.
- Bucket IDs, retention labels, one-time semantics, password protection and
  ZIP download.

**Changed for Dopame**

- **Backend**: Express 5 + Pug server + tusboy are replaced by one Bun `fetch`
  handler. Uploads are tus-compatible for the exact requests tus-js-client
  sends from the original page. No TCP port is opened by the app.
- **Storage**: files live in the app data directory, not `./data` next to the
  source.
- **No address bar**: the app adds a small nav bar, a **Received** page listing
  local buckets, and an **Open link** box. The copied link is
  `psitransfer://<sid>` (registered scheme) instead of an `http://host/<sid>`
  URL. An **Open** button appears next to the copy button after upload.
- **Downloads**: the original page uses `a[download]` / navigation. In Dopame
  the download is streamed through `acde:fs` into the **Downloads** folder; if
  `acde:fs` is unavailable it falls back to the original browser download
  path. A green “Saved to Downloads: …” line confirms the saved name.
- **Drag & drop**: upstream's `drag-drop` package calls
  `item.webkitGetAsEntry()` and then reads `entry.isFile`; Dopame can return
  `null` for that entry. `Files.vue` now owns the drop listener: it reads
  `dataTransfer.files` first, then null-guarded `items.getAsFile()` /
  `webkitGetAsEntry()`, and dispatches the same `upload/addFiles` action as the
  file picker. The original full-screen `.drag` drop helper and class are kept.
- **Password hashing**: Bun's built-in Argon2id (`Bun.password`), with a
  scrypt fallback for a Node-hosted development backend. `@node-rs/argon2` is
  not used, so there is no Linux native package to ship.
- **Password enforcement**: upstream only checked the password on the bucket
  JSON. This version also refuses `/files/...` single-file requests unless the
  short-lived token from the authorized JSON is present. ZIP/tar tokens are
  HMACs handed out only after the password check.
- **One-time links**: the whole bucket is consumed by the first successful
  download (single file, ZIP or tar.gz), not only the file that was clicked.
  This matches the Dopame acceptance requirement “after one download the link
  reports expired”.
- **Confirm/clipboard**: `confirm()` is always false in Dopame, so “New upload”
  reloads directly; the clipboard component uses `navigator.clipboard` with the
  old `execCommand` path as fallback.
- **QR code disabled**: `disableQrCode` is true because the QR button used
  `window.open(blobURL)`, which is not useful in the Dopame window.
- **Removed / not migrated**: the admin page (`adminPass`), upload password
  (`uploadPass`), webhooks/plugins, mail sending (the E-Mail button still opens
  a `mailto:` link), HTTPS/base-URL/proxy config and the upstream
  `config.*.js` / `PSITRANSFER_*` environment configuration. These were not in
  the four required features.

**Known limitations**

- ZIP entries are stored without deflate compression, so a ZIP is about the
  size of the selected files. `tar.gz` is gzip-compressed.
- The preview modal is limited to 2 MiB, as upstream; one-time files are not
  previewed.
- Unused one-time buckets stay on disk until the app data is deleted; there is
  no background max-age cleaner yet.
- `psitransfer://` links work only where the app is installed and registered.
  On another machine the file cannot be reached anyway because this app does
  not expose a public HTTP server (same as a private PsiTransfer instance).
- `acdev dev` host sessions on Windows do not support the browser's page
  download API (`page.download is not supported in this session`); the
  `acde:fs` path is what is used and tested.

## Core feature verification steps

1. **Multi-file upload with progress**: open Send, choose two small files (or drop them), confirm each file shows progress and the total, click upload, see `Upload completed` and a `psitransfer://<sid>` link.
2. **Single file and ZIP download**: click Open, click a file row and confirm `Saved to Downloads: <name>` and the saved bytes match; click zip and confirm the ZIP contains all files.
3. **Password**: upload with a password, reopen the link, confirm the file list is hidden; a wrong password shows `Access denied!`; the correct password shows the files and downloads work.
4. **One-time link**: upload with retention `one-time`, open the link, download once; reopen the link and confirm it reports expired (HTTP 410).
5. **Persistence**: fully quit the app, reopen, open Received, and confirm the bucket, status and files are still there.

## Verification performed

- `acdev check --platform linux` → ok.
- `acdev build` → built package in `.acde/`.
- `acdev install` → installed the package.
- A clean clone with only the committed files builds with
  `bun install --frozen-lockfile` + `acdev build` (no `app/node_modules` and no
  frontend rebuild needed).
- `acdev test` → 4 e2e tests pass on the host, and
  `acdev test --vm --workers 1` → 4/4 in the Dopame OS guest. The uploads in
  the e2e file are injected as standard `File` / `DataTransfer` drop events,
  because `acde.chooseFiles()` is host-window-only. The test re-acquires the
  guest window after every navigation because the VM changes its window id.
- Manual Dopame runtime checks: multiple files uploaded with progress; single
  file and ZIP saved into Downloads with the expected bytes; password-protected
  bucket refused both the JSON and a direct file request without the token;
  one-time bucket returned 410 after the first download; stopped `acdev dev`,
  started it again, and all four test buckets were still listed with their
  original active/used/password status and files still downloadable.
- Manual drag & drop: `acdev drop psitransfer <file> --at 400,420` added the
  file to the upload list; clicking **upload** then produced the normal
  `psitransfer://` link and a 201 + PATCH sequence. Page console stayed empty
  (no `isFile` error), and the file picker still works after the change.

## License and attribution

The original project is BSD-2-Clause, copyright Christoph Wiechert and
contributors; see [LICENSE](LICENSE). The original frontend source is under
`app/` and `public/`; modifications are marked by comments where they are not
obvious.
