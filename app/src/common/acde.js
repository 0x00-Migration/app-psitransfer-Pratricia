/* Dopame file saving: the runtime does not support page downloads in a host
 * session, and Dopame OS saves them through its Downloads place. Write the
 * response stream into the Downloads root through acde:fs. */
export async function saveToDownloads(url, filename, onProgress) {
  const mod = await import(/* webpackIgnore: true */ 'acde:fs')
  const fs = mod.fs || mod.default
  if (!fs || typeof fs.openWrite !== 'function') throw new Error('acde:fs is unavailable')

  const response = await fetch(url, { cache: 'no-store' })
  if (!response.ok) {
    let message = 'HTTP ' + response.status + ' ' + response.statusText
    try {
      const data = await response.json()
      if (data && data.message) message = data.message
    } catch (e) {}
    const error = new Error(message)
    error.status = response.status
    throw error
  }
  if (!response.body) throw new Error('The download has no body')

  const roots = await fs.roots()
  const root = roots.find((item) => item.id === 'downloads' || item.source === 'downloads' || item.place === 'downloads')
  if (!root) throw new Error('The Downloads folder is unavailable')
  if (root.mode === 'read_only' || root.mode === 'unavailable') throw new Error('The Downloads folder is not writable')

  const safe = String(filename || 'download')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/^\.+/, '')
    .slice(0, 160) || 'download'

  let name = safe
  let handle = null
  for (let attempt = 1; attempt <= 50; attempt++) {
    try {
      name = attempt === 1 ? safe : numbered(safe, attempt)
      handle = await fs.openWrite(root.id, name, { create: 'new', mkdirs: true })
      break
    } catch (error) {
      if (!error || (error.code !== 'EEXIST' && error.code !== 'ECONFLICT')) throw error
    }
  }
  if (!handle) throw new Error('Could not find a free file name in Downloads')

  let offset = 0
  let failed = false
  try {
    const reader = response.body.getReader()
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue
      await fs.writeChunk(handle.id, offset, value)
      offset += value.byteLength
      if (onProgress) onProgress(offset)
    }
    await fs.commitWrite(handle.id)
  } catch (error) {
    failed = true
    try { await fs.abortWrite(handle.id) } catch (e) {}
    throw error
  }
  if (!failed) return name
  throw new Error('Download failed')
}

function numbered(name, attempt) {
  const dot = name.lastIndexOf('.')
  if (dot <= 0) return name + ' (' + attempt + ')'
  return name.slice(0, dot) + ' (' + attempt + ')' + name.slice(dot)
}
