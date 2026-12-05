/*
 * PsiTransfer backend for Dopame OS.
 *
 * This is the upstream PsiTransfer HTTP contract (tus uploads, bucket JSON,
 * single-file / zip / tar.gz downloads) reimplemented as a Bun `fetch`
 * handler. The original Pug + Vue 2 frontend is kept; only the Dopame
 * specific entry points (received list, in-app link) live outside it.
 */

import { createHmac, randomBytes, randomUUID, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { appendFile, mkdir, open, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { basename, extname, join, normalize, resolve, sep } from 'node:path'
import { Readable } from 'node:stream'
import { createGzip } from 'node:zlib'
import { promisify } from 'node:util'
import { Zip, ZipPassThrough } from 'fflate'
import pug from 'pug'
import tar from 'tar-stream'

const require = createRequire(import.meta.url)
const scrypt = promisify(scryptCallback)

const HERE = import.meta.dir
const PUBLIC_DIR = join(HERE, 'public')
const LANG_DIR = join(HERE, 'lang')
const APP_DATA = process.env.ACDE_APP_DATA || process.cwd()
const DATA_DIR = join(APP_DATA, 'data')
const BUCKETS_DIR = join(DATA_DIR, 'buckets')
const SECRET_FILE = join(DATA_DIR, 'secret')

const TUS_VERSION = '1.0.0'
const MAX_FILE_SIZE = 512 * 1024 * 1024
const MAX_BUCKET_SIZE = 2 * 1024 * 1024 * 1024
const SID_RE = /^[a-z0-9]{6,32}$/
const KEY_RE = /^[a-zA-Z0-9-]{8,64}$/

const RETENTIONS = {
  'one-time': 'one time download',
  '3600': '1 Hour',
  '21600': '6 Hours',
  '86400': '1 Day',
  '259200': '3 Days',
  '604800': '1 Week',
  '1209600': '2 Weeks',
  '2419200': '4 Weeks',
  '4838400': '8 Weeks',
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
}

const bucketLocks = new Map()
let secretPromise = null
let langCache = null
let pugCache = null

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...headers,
    },
  })
}

function text(value, status = 200, headers = {}) {
  return new Response(value, {
    status,
    headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', ...headers },
  })
}

function fail(message, status = 400, extra = {}) {
  return json({ message, ...extra }, status)
}

function safeSid(value) {
  return typeof value === 'string' && SID_RE.test(value)
}

function safeKey(value) {
  return typeof value === 'string' && KEY_RE.test(value)
}

function safeFileName(value, fallback = 'file') {
  let name = typeof value === 'string' ? value : ''
  name = name.replace(/\\/g, '/').split('/').pop() || ''
  name = name.replace(/[\u0000-\u001f\u007f]/g, '').trim()
  if (!name || name === '.' || name === '..') name = fallback
  return name.slice(0, 180)
}

async function ensureStorage() {
  await mkdir(BUCKETS_DIR, { recursive: true })
}

async function getSecret() {
  if (!secretPromise) {
    secretPromise = (async () => {
      await ensureStorage()
      try {
        const saved = (await readFile(SECRET_FILE, 'utf8')).trim()
        if (saved.length >= 32) return Buffer.from(saved, 'hex')
      } catch {}
      const secret = randomBytes(32)
      await writeFile(SECRET_FILE, secret.toString('hex'), { mode: 0o600 })
      return secret
    })()
  }
  return secretPromise
}

async function sign(value) {
  const secret = await getSecret()
  return createHmac('sha256', secret).update(value).digest('hex')
}

async function fileToken(sid, key) {
  return (await sign(`file:${sid}:${key}`)).slice(0, 24)
}

async function archiveToken(sid, keys) {
  return (await sign(`archive:${sid}:${[...keys].sort().join(',')}`)).slice(0, 32)
}

async function withBucketLock(sid, fn) {
  const previous = bucketLocks.get(sid) || Promise.resolve()
  let release
  const current = new Promise((r) => { release = r })
  const tail = previous.then(() => current)
  bucketLocks.set(sid, tail)
  await previous
  try {
    return await fn()
  } finally {
    release()
    if (bucketLocks.get(sid) === tail) bucketLocks.delete(sid)
  }
}

function bucketDir(sid) {
  return join(BUCKETS_DIR, sid)
}

function bucketFile(sid) {
  return join(bucketDir(sid), 'bucket.json')
}

async function readJson(path, fallback = null) {
  try {
    return JSON.parse(await readFile(path, 'utf8'))
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.name === 'SyntaxError')) return fallback
    throw error
  }
}

async function writeJson(path, value) {
  const tmp = `${path}.${randomUUID()}.tmp`
  await writeFile(tmp, JSON.stringify(value))
  await rename(tmp, path)
}

async function readBucket(sid) {
  if (!safeSid(sid)) return null
  return readJson(bucketFile(sid), null)
}

async function saveBucket(bucket) {
  await withBucketLock(bucket.sid, async () => {
    await mkdir(bucketDir(bucket.sid), { recursive: true })
    await writeJson(bucketFile(bucket.sid), bucket)
  })
}

async function listFiles(sid, includePartial = false) {
  let names
  try {
    names = await readdir(bucketDir(sid))
  } catch (error) {
    if (error && error.code === 'ENOENT') return []
    throw error
  }
  const files = []
  for (const name of names) {
    if (!name.endsWith('.json') || name === 'bucket.json') continue
    const meta = await readJson(join(bucketDir(sid), name), null)
    if (!meta || !safeKey(meta.key)) continue
    if (!includePartial && !meta.complete) continue
    files.push(meta)
  }
  files.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0))
  return files
}

function fileMetaPath(sid, key) {
  return join(bucketDir(sid), `${key}.json`)
}

function fileDataPath(sid, key) {
  return join(bucketDir(sid), `${key}.bin`)
}

function bucketStatus(bucket) {
  if (bucket.consumedAt) return { expired: true, reason: 'downloaded' }
  if (bucket.expiresAt && Date.now() > bucket.expiresAt) return { expired: true, reason: 'expired' }
  return { expired: false, reason: null }
}

async function markConsumed(bucket) {
  return withBucketLock(bucket.sid, async () => {
    const fresh = await readBucket(bucket.sid)
    if (!fresh) return { ok: false, status: 404, message: 'Download bucket not found.' }
    const now = bucketStatus(fresh)
    if (now.expired) {
      return {
        ok: false,
        status: 410,
        message: now.reason === 'downloaded' ? 'This one-time link has already been used.' : 'This link has expired.',
      }
    }
    if (fresh.oneTime) {
      fresh.consumedAt = Date.now()
      fresh.consumedReason = 'downloaded'
      await writeJson(bucketFile(bucket.sid), fresh)
    }
    return { ok: true, bucket: fresh }
  })
}

async function hashPassword(password) {
  if (typeof Bun !== 'undefined' && Bun.password && typeof Bun.password.hash === 'function') {
    return Bun.password.hash(password, { algorithm: 'argon2id' })
  }
  const salt = randomBytes(16).toString('hex')
  const hash = await scrypt(password, salt, 32)
  return `scrypt$${salt}$${Buffer.from(hash).toString('hex')}`
}

async function verifyPassword(stored, provided) {
  if (typeof stored !== 'string' || typeof provided !== 'string') return false
  if (stored.startsWith('scrypt$')) {
    const [, salt, hex] = stored.split('$')
    if (!salt || !hex) return false
    const actual = Buffer.from(await scrypt(provided, salt, 32))
    const expected = Buffer.from(hex, 'hex')
    return actual.length === expected.length && timingSafeEqual(actual, expected)
  }
  if (typeof Bun !== 'undefined' && Bun.password && typeof Bun.password.verify === 'function') {
    try {
      return await Bun.password.verify(provided, stored)
    } catch {
      return false
    }
  }
  return false
}

function decodeTusMetadata(value) {
  const out = {}
  if (!value) return out
  for (const item of value.split(',')) {
    const trimmed = item.trim()
    if (!trimmed) continue
    const split = trimmed.indexOf(' ')
    const key = (split === -1 ? trimmed : trimmed.slice(0, split)).trim()
    const encoded = split === -1 ? '' : trimmed.slice(split + 1).trim()
    try {
      out[key] = Buffer.from(encoded, 'base64').toString('utf8')
    } catch {
      out[key] = ''
    }
  }
  return out
}

function tusHeaders(extra = {}) {
  return {
    'Tus-Resumable': TUS_VERSION,
    'Tus-Version': TUS_VERSION,
    'Tus-Extension': 'creation',
    'Tus-Max-Size': String(MAX_FILE_SIZE),
    'Cache-Control': 'no-store',
    ...extra,
  }
}

function parseOffset(request) {
  const value = Number(request.headers.get('upload-offset'))
  return Number.isInteger(value) && value >= 0 ? value : null
}

async function readBodyToFile(request, path, append, maxBytes) {
  const handle = await open(path, append ? 'a' : 'w')
  let written = 0
  try {
    const reader = request.body && request.body.getReader()
    if (reader) {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (!value || value.byteLength === 0) continue
        written += value.byteLength
        if (written > maxBytes) {
          const error = new Error('Upload exceeds its declared length.')
          error.status = 413
          throw error
        }
        await handle.write(value)
      }
    }
  } finally {
    await handle.close()
  }
  return written
}

function contentDisposition(name) {
  const safe = safeFileName(name, 'file')
  const ascii = safe.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^\x20-\x7e]/g, '').replace(/["\\]/g, '_') || 'file'
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(safe)}`
}

function uniqueName(used, raw, fallback) {
  const base = safeFileName(raw, fallback)
  const seen = used.get(base) || 0
  used.set(base, seen + 1)
  if (seen === 0) return base
  const ext = extname(base)
  return ext ? `${base.slice(0, -ext.length)} (${seen + 1})${ext}` : `${base} (${seen + 1})`
}

async function bucketList() {
  await ensureStorage()
  const out = []
  let names = []
  try {
    names = await readdir(BUCKETS_DIR)
  } catch {
    return out
  }
  for (const sid of names) {
    if (!safeSid(sid)) continue
    const bucket = await readBucket(sid)
    if (!bucket) continue
    const files = await listFiles(sid)
    const state = bucketStatus(bucket)
    out.push({
      sid,
      createdAt: bucket.createdAt,
      retention: bucket.retention,
      oneTime: !!bucket.oneTime,
      hasPassword: !!bucket.passwordHash,
      expired: state.expired,
      expiredReason: state.reason,
      locked: !!bucket.locked,
      fileCount: files.length,
      totalSize: files.reduce((sum, f) => sum + (f.size || 0), 0),
    })
  }
  out.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
  return out
}

function loadLanguages() {
  if (langCache) return langCache
  const languages = {}
  try {
    for (const file of require('node:fs').readdirSync(LANG_DIR)) {
      if (!file.endsWith('.js')) continue
      const code = file.slice(0, -3)
      languages[code] = require(join(LANG_DIR, file))
    }
  } catch (error) {
    console.error('[psitransfer] languages unavailable:', error && error.message)
  }
  if (!languages.en) languages.en = { langCode: 'en' }
  if (!languages.zh) languages.zh = { ...languages.en, langCode: 'zh' }
  langCache = languages
  return languages
}

function pickLanguage(request) {
  const languages = loadLanguages()
  const header = (request.headers.get('accept-language') || '').toLowerCase()
  for (const part of header.split(',')) {
    const tag = part.split(';')[0].trim()
    if (!tag) continue
    const base = tag.split('-')[0]
    const found = languages[tag] || languages[base]
    if (found) return { code: found.langCode || base, strings: { ...languages.en, ...found } }
  }
  return { code: 'en', strings: languages.en }
}

function template(name) {
  if (!pugCache) pugCache = new Map()
  if (!pugCache.has(name)) {
    pugCache.set(name, pug.compileFile(join(PUBLIC_DIR, 'pug', `${name}.pug`), { pretty: false }))
  }
  return pugCache.get(name)
}

function htmlPage(name, locals, status = 200) {
  return new Response(template(name)(locals), {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
  })
}

function pageLocals(lang) {
  return { baseUrl: '/', uploadAppPath: '/', lang: lang.strings }
}

async function serveStatic(pathname) {
  let relative
  try {
    relative = decodeURIComponent(pathname)
  } catch {
    return null
  }
  if (relative.includes('\0')) return null
  const full = resolve(PUBLIC_DIR, `.${relative}`)
  if (full !== PUBLIC_DIR && !full.startsWith(PUBLIC_DIR + sep)) return null
  try {
    const info = await stat(full)
    if (!info.isFile()) return null
    const data = await readFile(full)
    return new Response(data, {
      headers: {
        'content-type': MIME[extname(full).toLowerCase()] || 'application/octet-stream',
        'content-length': String(data.byteLength),
        'cache-control': relative.startsWith('/app/') || relative.startsWith('/assets/') ? 'public, max-age=3600' : 'no-store',
      },
    })
  } catch {
    return null
  }
}

async function handleConfig() {
  return json({
    retentions: RETENTIONS,
    defaultRetention: '604800',
    mailTemplate: 'mailto:?subject=File Transfer&body=You can download the files here: %%URL%%',
    requireBucketPassword: false,
    maxFileSize: MAX_FILE_SIZE,
    maxBucketSize: MAX_BUCKET_SIZE,
    disableQrCode: true,
    uploadPassRequired: false,
  })
}

async function handleUploadCreate(request) {
  const metadata = decodeTusMetadata(request.headers.get('upload-metadata'))
  const sid = metadata.sid
  const retention = metadata.retention
  if (!safeSid(sid)) return fail('Invalid bucket id', 400)
  if (!Object.prototype.hasOwnProperty.call(RETENTIONS, retention)) return fail('Invalid retention', 400)
  if (!metadata.name || safeFileName(metadata.name) !== metadata.name) return fail('Invalid file name', 400)
  const length = Number(request.headers.get('upload-length'))
  if (!Number.isSafeInteger(length) || length < 0) return fail('Missing or invalid Upload-Length', 400)
  if (length > MAX_FILE_SIZE) return fail('File exceeds the maximum upload size', 413)

  const password = typeof metadata.password === 'string' ? metadata.password : ''
  if (password.length > 256) return fail('Password is too long', 400)

  const created = await withBucketLock(sid, async () => {
    let bucket = await readBucket(sid)
    if (bucket) {
      if (bucket.locked) return { error: fail('Bucket is locked', 400) }
      if (retention !== bucket.retention) return { error: fail('Retention does not match this bucket', 400) }
      if (!!bucket.passwordHash !== !!password) return { error: fail('Password does not match this bucket', 400) }
      if (password && !(await verifyPassword(bucket.passwordHash, password))) {
        return { error: fail('Password does not match this bucket', 403) }
      }
    } else {
      await mkdir(bucketDir(sid), { recursive: true })
      bucket = {
        sid,
        createdAt: Date.now(),
        retention,
        oneTime: retention === 'one-time',
        expiresAt: retention === 'one-time' ? null : Date.now() + Number(retention) * 1000,
        passwordHash: password ? await hashPassword(password) : null,
        locked: false,
        consumedAt: null,
      }
      await writeJson(bucketFile(sid), bucket)
    }

    const files = await listFiles(sid, true)
    const total = files.reduce((sum, f) => sum + (f.size || 0), 0) + length
    if (total > MAX_BUCKET_SIZE) return { error: fail('Bucket exceeds the maximum upload size', 413) }

    const key = randomUUID()
    const now = Date.now()
    const file = {
      key,
      name: safeFileName(metadata.name),
      type: typeof metadata.type === 'string' ? metadata.type.slice(0, 200) : 'application/octet-stream',
      comment: typeof metadata.comment === 'string' ? metadata.comment.slice(0, 2000) : '',
      retention,
      createdAt: now,
      uploadLength: length,
      size: 0,
      complete: length === 0,
    }
    await writeFile(fileDataPath(sid, key), '')
    await writeJson(fileMetaPath(sid, key), file)
    return { sid, key, file }
  })
  if (created.error) return created.error

  const location = `/files/${sid}++${created.key}`
  return new Response(null, {
    status: 201,
    headers: tusHeaders({
      Location: location,
      'Upload-Offset': '0',
    }),
  })
}

async function handleUploadPatch(request, sid, key) {
  const bucket = await readBucket(sid)
  if (!bucket) return fail('Upload not found', 404)
  if (bucket.locked) return fail('Bucket is locked', 400)
  const meta = await readJson(fileMetaPath(sid, key), null)
  if (!meta) return fail('Upload not found', 404)
  const offset = parseOffset(request)
  if (offset === null) return fail('Missing Upload-Offset', 400)
  const onDisk = await stat(fileDataPath(sid, key)).then((s) => s.size).catch(() => 0)
  if (offset !== onDisk || offset !== meta.size) {
    return new Response(null, { status: 409, headers: tusHeaders({ 'Upload-Offset': String(onDisk) }) })
  }
  const declared = Number(request.headers.get('content-length'))
  const remaining = Math.max(0, meta.uploadLength - onDisk)
  if (Number.isFinite(declared) && declared > remaining) return fail('Upload exceeds its declared length', 413)
  const contentType = request.headers.get('content-type') || ''
  if (contentType && !contentType.toLowerCase().startsWith('application/offset+octet-stream')) {
    return fail('Invalid Content-Type for PATCH', 415)
  }

  let written = 0
  try {
    written = await readBodyToFile(request, fileDataPath(sid, key), true, remaining)
  } catch (error) {
    if (error && error.status === 413) return fail(error.message, 413)
    return fail('Upload aborted', 400)
  }
  const size = onDisk + written
  meta.size = size
  if (size >= meta.uploadLength) meta.complete = true
  await writeJson(fileMetaPath(sid, key), meta)
  return new Response(null, {
    status: 204,
    headers: tusHeaders({ 'Upload-Offset': String(size) }),
  })
}

async function handleUploadHead(sid, key) {
  const bucket = await readBucket(sid)
  if (!bucket) return new Response(null, { status: 404, headers: tusHeaders() })
  const meta = await readJson(fileMetaPath(sid, key), null)
  if (!meta) return new Response(null, { status: 404, headers: tusHeaders() })
  const size = await stat(fileDataPath(sid, key)).then((s) => s.size).catch(() => 0)
  return new Response(null, {
    status: 200,
    headers: tusHeaders({
      'Upload-Offset': String(size),
      'Upload-Length': String(meta.uploadLength),
    }),
  })
}

async function lockBucket(sid) {
  const bucket = await readBucket(sid)
  if (!bucket) return fail('Download bucket not found.', 404)
  bucket.locked = true
  await withBucketLock(sid, async () => writeJson(bucketFile(sid), bucket))
  return new Response(null, { status: 204 })
}

async function handleBucketJson(request, sid) {
  const bucket = await readBucket(sid)
  if (!bucket) return fail('Download bucket not found.', 404)
  const state = bucketStatus(bucket)
  if (state.expired) {
    return fail(state.reason === 'downloaded' ? 'This one-time link has already been used.' : 'This link has expired.', 410)
  }
  if (bucket.passwordHash) {
    const supplied = request.headers.get('x-download-pass') || ''
    if (!supplied) return fail('Password required', 401)
    if (!(await verifyPassword(bucket.passwordHash, supplied))) return fail('Access denied', 401)
  }
  const files = await listFiles(sid)
  const keys = files.map((f) => f.key)
  const token = await archiveToken(sid, keys)
  const items = []
  for (const file of files) {
    const item = { ...file, metadata: { ...file, retention: bucket.retention } }
    delete item.metadata.key
    item.metadata.password = bucket.passwordHash ? true : undefined
    if (bucket.passwordHash) {
      item.url = `/files/${sid}++${file.key}?t=${await fileToken(sid, file.key)}`
    } else {
      item.url = `/files/${sid}++${file.key}`
    }
    items.push(item)
  }
  return json({
    items,
    archiveToken: token,
    config: { maxPreviewSize: 2 * 1024 * 1024 },
    retention: bucket.retention,
    expiresAt: bucket.expiresAt,
    oneTime: !!bucket.oneTime,
  })
}

function streamFile(sid, file) {
  const node = createReadStream(fileDataPath(sid, file.key))
  return new Response(Readable.toWeb(node), {
    headers: {
      'content-type': file.type || 'application/octet-stream',
      'content-length': String(file.size),
      'content-disposition': contentDisposition(file.name),
      'cache-control': 'no-store',
    },
  })
}

function zipStream(sid, files) {
  const used = new Map()
  const body = new ReadableStream({
    async start(controller) {
      try {
        const zip = new Zip((error, chunk, final) => {
          if (error) {
            controller.error(error)
            return
          }
          if (chunk && chunk.byteLength) controller.enqueue(chunk)
          if (final) controller.close()
        })
        for (const file of files) {
          const name = uniqueName(used, file.name, file.key)
          const entry = new ZipPassThrough(name)
          zip.add(entry)
          for await (const chunk of createReadStream(fileDataPath(sid, file.key))) {
            entry.push(chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk))
          }
          entry.push(new Uint8Array(0), true)
        }
        zip.end()
      } catch (error) {
        controller.error(error)
      }
    },
  })
  return new Response(body, {
    headers: {
      'content-type': 'application/zip',
      'content-disposition': contentDisposition(`${sid}.zip`),
      'cache-control': 'no-store',
    },
  })
}

function tarGzStream(sid, files) {
  const used = new Map()
  const body = new ReadableStream({
    start(controller) {
      const pack = tar.pack()
      const gzip = createGzip()
      const web = Readable.toWeb(gzip)
      const reader = web.getReader()
      const pump = (async () => {
        try {
          while (true) {
            const { done, value } = await reader.read()
            if (done) break
            if (value && value.byteLength) controller.enqueue(value)
          }
          controller.close()
        } catch (error) {
          controller.error(error)
        }
      })()
      gzip.on('error', (error) => controller.error(error))
      pack.pipe(gzip)
      ;(async () => {
        try {
          for (const file of files) {
            const name = uniqueName(used, file.name, file.key)
            await new Promise((resolveEntry, rejectEntry) => {
              const entry = pack.entry({ name, size: file.size }, (error) => (error ? rejectEntry(error) : resolveEntry()))
              const read = createReadStream(fileDataPath(sid, file.key))
              read.on('error', rejectEntry)
              read.pipe(entry)
            })
          }
          pack.finalize()
          await pump
        } catch (error) {
          controller.error(error)
        }
      })()
    },
  })
  return new Response(body, {
    headers: {
      'content-type': 'application/gzip',
      'content-disposition': contentDisposition(`${sid}.tar.gz`),
      'cache-control': 'no-store',
    },
  })
}

async function handleDownload(request, fid) {
  const url = new URL(request.url)
  const isHead = request.method === 'HEAD'
  const archive = fid.match(/^([a-z0-9]{6,32})\+\+(.+)\.(zip|tar\.gz)$/)
  if (archive) {
    const [, sid, token, format] = archive
    const bucket = await readBucket(sid)
    if (!bucket) return htmlPage('error', { ...pageLocals(pickLanguage(request)), error: 'Download bucket not found.' }, 404)
    const state = bucketStatus(bucket)
    if (state.expired) {
      return fail(state.reason === 'downloaded' ? 'This one-time link has already been used.' : 'This link has expired.', 410)
    }
    const files = await listFiles(sid)
    if (files.length === 0) return fail('No files in this bucket', 404)
    const expected = await archiveToken(sid, files.map((f) => f.key))
    if (token !== expected) return fail('Invalid link', 404)
    if (!isHead) {
      const claim = await markConsumed(bucket)
      if (!claim.ok) return fail(claim.message, claim.status)
    }
    if (isHead) {
      return new Response(null, { headers: { 'content-type': format === 'zip' ? 'application/zip' : 'application/gzip', 'cache-control': 'no-store' } })
    }
    return format === 'zip' ? zipStream(sid, files) : tarGzStream(sid, files)
  }

  const match = fid.match(/^([a-z0-9]{6,32})\+\+(.+)$/)
  if (!match) return htmlPage('error', { ...pageLocals(pickLanguage(request)), error: 'Invalid link' }, 404)
  const [, sid, key] = match
  if (!safeKey(key)) return htmlPage('error', { ...pageLocals(pickLanguage(request)), error: 'Invalid link' }, 404)
  const bucket = await readBucket(sid)
  if (!bucket) return htmlPage('error', { ...pageLocals(pickLanguage(request)), error: 'Download bucket not found.' }, 404)
  const state = bucketStatus(bucket)
  if (state.expired) {
    return fail(state.reason === 'downloaded' ? 'This one-time link has already been used.' : 'This link has expired.', 410)
  }
  const file = await readJson(fileMetaPath(sid, key), null)
  if (!file || !file.complete) return htmlPage('error', { ...pageLocals(pickLanguage(request)), error: 'File not found' }, 404)
  if (bucket.passwordHash) {
    const supplied = url.searchParams.get('t') || ''
    const expected = await fileToken(sid, key)
    if (supplied !== expected) return htmlPage('error', { ...pageLocals(pickLanguage(request)), error: 'Access denied' }, 403)
  }
  if (isHead) {
    return new Response(null, {
      headers: {
        'content-type': file.type || 'application/octet-stream',
        'content-length': String(file.size),
        'content-disposition': contentDisposition(file.name),
        'cache-control': 'no-store',
      },
    })
  }
  const claim = await markConsumed(bucket)
  if (!claim.ok) return fail(claim.message, claim.status)
  return streamFile(sid, file)
}

async function handleFiles(request, url) {
  const method = request.method
  if (method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: tusHeaders({ 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': 'GET,HEAD,POST,PATCH,OPTIONS' }) })
  }

  const path = url.pathname
  if (path === '/files' || path === '/files/') {
    if (method === 'POST') return handleUploadCreate(request)
    return fail('Method not allowed', 405)
  }

  let fid
  try {
    fid = decodeURIComponent(path.slice('/files/'.length))
  } catch {
    return fail('Invalid path encoding', 400)
  }

  if (method === 'PATCH' && !fid.includes('++') && url.searchParams.get('lock')) {
    if (!safeSid(fid)) return fail('Invalid bucket id', 400)
    return lockBucket(fid)
  }

  const parts = fid.split('++')
  if (method === 'GET' || (method === 'HEAD' && !request.headers.get('tus-resumable'))) {
    return handleDownload(request, fid)
  }
  if (parts.length !== 2) return fail('Invalid upload id', 404)
  const [sid, key] = parts
  if (!safeSid(sid) || !safeKey(key)) return fail('Invalid upload id', 404)

  if (method === 'POST') return fail('Method not allowed', 405)
  if (method === 'PATCH') {
    if (!request.headers.get('tus-resumable')) return fail('Missing Tus-Resumable', 400)
    return handleUploadPatch(request, sid, key)
  }
  if (method === 'HEAD' && request.headers.get('tus-resumable')) return handleUploadHead(sid, key)
  return fail('Method not allowed', 405)
}

async function handleApi(request, url) {
  if (url.pathname === '/api/health') return json({ ok: true })
  if (url.pathname === '/api/buckets') {
    if (request.method !== 'GET') return fail('Method not allowed', 405)
    return json({ buckets: await bucketList() })
  }
  return fail('Not found', 404)
}

async function route(request) {
  const url = new URL(request.url)
  const path = url.pathname

  if (path.startsWith('/api/')) return handleApi(request, url)
  if (path === '/config.json') return handleConfig()
  if (path === '/lang.json') return json(pickLanguage(request).strings)
  if (path === '/files' || path.startsWith('/files/')) return handleFiles(request, url)

  if (request.method !== 'GET' && request.method !== 'HEAD') return fail('Method not allowed', 405)

  if (path === '/received' || path === '/received/') {
    return htmlPage('received', pageLocals(pickLanguage(request)))
  }
  if (path === '/' || path === '') {
    return htmlPage('upload', pageLocals(pickLanguage(request)))
  }

  const jsonMatch = path.match(/^\/([a-z0-9]{6,32})\.json$/)
  if (jsonMatch) return handleBucketJson(request, jsonMatch[1])

  const pageMatch = path.match(/^\/([a-z0-9]{6,32})\/?$/)
  if (pageMatch) {
    const bucket = await readBucket(pageMatch[1])
    if (!bucket) return htmlPage('error', { ...pageLocals(pickLanguage(request)), error: 'Download bucket not found.' }, 404)
    const state = bucketStatus(bucket)
    if (state.expired) {
      return htmlPage('error', {
        ...pageLocals(pickLanguage(request)),
        error: state.reason === 'downloaded' ? 'This one-time link has already been used.' : 'This link has expired.',
      }, 410)
    }
    return htmlPage('download', pageLocals(pickLanguage(request)))
  }

  if (path.startsWith('/app/') || path.startsWith('/assets/') || path === '/robots.txt' || path === '/favicon.ico') {
    const staticResponse = await serveStatic(path)
    if (staticResponse) return staticResponse
  }

  return htmlPage('error', { ...pageLocals(pickLanguage(request)), error: 'Download bucket not found.' }, 404)
}

export default {
  async fetch(request) {
    try {
      await ensureStorage()
      return await route(request)
    } catch (error) {
      console.error('[psitransfer] unhandled request error:', error && (error.stack || error.message || error))
      return fail('Internal server error', 500)
    }
  },
}
