# PsiTransfer → Dopame OS

Star Hunter 2026 migration repository.

- Event ID: `psitransfer`
- Upstream: https://github.com/psi-4ward/psitransfer
- License: BSD-2-Clause
- Tier: C (10 points), difficulty 1/10

## Core features

- [ ] Select multiple files, upload with progress, get a download link
- [ ] Open the link in the app: download one file, and download all as zip
- [ ] Set a download password; without it, download is refused
- [ ] Set one-time download; after one download the link reports expired

## Status

Phase 1: scaffold inspection and migration planning.

## Migration notes

- No database. Uploaded files live in the Dopame app data directory.
- The Dopame app window has no address bar, so the download link needs an in-app entry.
- Runtime is Bun; `@node-rs/argon2` is an N-API module and is allowed.
