import { test, expect } from 'acdev/test'
import { readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { unzipSync } from 'fflate'

const fixtures = join(import.meta.dir, 'fixtures')

async function dropFilesInPage(app: any, files: string[]) {
  const payload = files.map(file => ({
    name: basename(file),
    type: 'text/plain',
    data: readFileSync(file).toString('base64'),
  }))
  const script = `(() => {
    const payload = ${JSON.stringify(payload)};
    const files = payload.map(item => {
      const binary = atob(item.data);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      return new File([bytes], item.name, { type: item.type });
    });
    const dataTransfer = new DataTransfer();
    for (const file of files) dataTransfer.items.add(file);
    const target = document.body || document.documentElement;
    for (const type of ['dragenter', 'dragover', 'drop']) {
      let event;
      try {
        event = new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer });
      } catch (e) {
        event = new Event(type, { bubbles: true, cancelable: true });
        Object.defineProperty(event, 'dataTransfer', { value: dataTransfer });
      }
      target.dispatchEvent(event);
    }
    return { files: dataTransfer.files.length, items: dataTransfer.items.length };
  })()`
  return app.evaluate(script)
}
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

async function findAppWindow(acde: any, tries = 50) {
  for (let i = 0; i < tries; i++) {
    try {
      const found = acde.window({ app: 'psitransfer' })
      if (found) return found
    } catch (e) {}
    await delay(100)
  }
  return null
}

async function ensureApp(app: any, acde: any) {
  if (app) return app
  // acdev test --vm starts the guest desktop, not the app project's window
  // automatically. acde.open can also resolve null or wait a long time after
  // launching it, so use a bounded race and then pick the window up by id.
  const existing = await findAppWindow(acde, 5)
  if (existing) return existing
  try { acde.open('psitransfer').catch(() => null) } catch (e) {}
  const found = await findAppWindow(acde, 1200)
  if (found) return found
  throw new Error('PsiTransfer window did not open in this session')
}
async function refreshApp(acde: any, expectedPath?: string) {
  for (let i = 0; i < 1200; i++) {
    try {
      const win = acde.window({ app: 'psitransfer' })
      const path = await win.evaluate<string>('location.pathname')
      const ready = await win.evaluate<string>('document.readyState')
      if ((!expectedPath || path === expectedPath) && (ready === 'interactive' || ready === 'complete')) return win
    } catch (e) {}
    await delay(100)
  }
  throw new Error('PsiTransfer window did not become ready at ' + (expectedPath || 'any path'))
}

async function setInput(app: any, selector: string, value: string) {
  const script = "(() => { const el = document.querySelector(" + JSON.stringify(selector) + "); el.value = " + JSON.stringify(value) + "; el.dispatchEvent(new Event('input', { bubbles: true })); })()"
  await app.evaluate(script)
}

async function uploadFiles(app: any, files: string[], options: { password?: string; retention?: string } = {}, acde?: any) {
  await expect.poll(() => app.evaluate<string>('location.pathname'), { timeout: 120000 }).toContain('/')
  const path = await app.evaluate<string>('location.pathname')
  if (path !== '/') {
    const newUpload = app.getByRole('button', { name: 'New upload' })
    if (await newUpload.isVisible().catch(() => false)) await newUpload.click()
    else await app.evaluate("location.assign('/')")
    if (acde) app = await refreshApp(acde, '/')
  }
  await app.getByRole('button', { name: 'Drop your files here' }).waitFor({ state: 'visible', timeout: 120000 })
  await dropFilesInPage(app, files)
  await expect(app.locator('tbody tr')).toHaveCount(files.length)
  if (options.password) await setInput(app, '#password', options.password)
  if (options.retention) await app.locator('select').selectOption(options.retention)
  await app.getByRole('button', { name: 'upload', exact: true }).click()
  await expect(app.getByText('Upload completed')).toBeVisible({ timeout: 120000 })
  const link = await app.locator('.share-link a').evaluate((el: Element) => el.textContent || '')
  return { app, sid: link.trim().replace(/^psitransfer:\/\//, '') }
}

test('uploads multiple files with progress, opens the download page and saves a ZIP', { timeout: 300000 }, async ({ app: appFixture, acde }) => {
  let app = await ensureApp(appFixture, acde)
  const a = join(fixtures, 'alpha.txt')
  const b = join(fixtures, 'beta.txt')
  const uploaded = await uploadFiles(app, [a, b], {}, acde)
  app = uploaded.app
  const sid = uploaded.sid
  expect(sid).toMatch(/^[a-z0-9]{6,32}$/)

  await app.getByRole('link', { name: 'Open', exact: true }).evaluate((el: HTMLElement) => el.click())
  app = await refreshApp(acde, `/${sid}`)
  await expect(app.getByRole('button', { name: /alpha\.txt/ })).toBeVisible()
  await expect(app.getByRole('button', { name: /beta\.txt/ })).toBeVisible()

  await app.getByRole('button', { name: 'zip' }).click()
  await expect(app.getByText(/Saved to Downloads/)).toBeVisible({ timeout: 120000 })

  // The ZIP reaches the page and the backend, independent of the test's
  // temporary Downloads folder (which acdev test removes afterwards).
  const token = await app.evaluate<string>(`fetch('/${sid}.json').then(r => r.json()).then(j => j.archiveToken)`)
  const bytes = await app.evaluate<number[]>(
    `fetch('/files/${sid}++${token}.zip').then(r => r.arrayBuffer()).then(b => Array.from(new Uint8Array(b)))`
  )
  const entries = unzipSync(new Uint8Array(bytes))
  expect(Object.keys(entries).sort()).toEqual(['alpha.txt', 'beta.txt'])
})

test('refuses downloads without the bucket password and accepts the right one', { timeout: 300000 }, async ({ app: appFixture, acde }) => {
  let app = await ensureApp(appFixture, acde)
  const a = join(fixtures, 'alpha.txt')
  const uploaded = await uploadFiles(app, [a], { password: 'correct-horse' }, acde)
  app = uploaded.app
  const sid = uploaded.sid

  await app.getByRole('link', { name: 'Open', exact: true }).evaluate((el: HTMLElement) => el.click())
  app = await refreshApp(acde, `/${sid}`)
  await expect(app.getByRole('button', { name: 'decrypt' })).toBeVisible()

  const bareStatus = await app.evaluate<number>(`fetch('/${sid}.json').then(r => r.status)`)
  expect(bareStatus).toBe(401)

  await setInput(app, 'input[type=password]', 'wrong')
  await app.getByRole('button', { name: 'decrypt' }).click()
  await expect(app.getByText('Access denied!')).toBeVisible()

  await setInput(app, 'input[type=password]', 'correct-horse')
  await app.getByRole('button', { name: 'decrypt' }).click()
  await expect(app.getByRole('button', { name: /alpha\.txt/ })).toBeVisible()

  const fileStatus = await app.evaluate<number>(`fetch('/files/${sid}++unknown').then(r => r.status)`)
  expect([403, 404]).toContain(fileStatus)
})

test('one-time download works once and the link then reports expired', { timeout: 300000 }, async ({ app: appFixture, acde }) => {
  let app = await ensureApp(appFixture, acde)
  const a = join(fixtures, 'alpha.txt')
  const uploaded = await uploadFiles(app, [a], { retention: 'one-time' }, acde)
  app = uploaded.app
  const sid = uploaded.sid

  await app.getByRole('link', { name: 'Open', exact: true }).evaluate((el: HTMLElement) => el.click())
  app = await refreshApp(acde, `/${sid}`)
  await expect(app.getByRole('button', { name: /alpha\.txt/ })).toBeVisible()
  await app.locator('tbody tr:first-child strong').click()
  // The download can consume the one-time link before the toast is painted,
  // so accept either confirmation; the 410 check below is the real assertion.
  await expect(app.getByText(/Saved to Downloads|already been used|one-time/i)).toBeVisible({ timeout: 120000 })

  const status = await app.evaluate<number>(`fetch('/${sid}.json').then(r => r.status)`)
  expect(status).toBe(410)
  await app.evaluate("location.assign('/" + sid + "')")
  await delay(800)
  app = await refreshApp(acde, `/${sid}`)
  await expect(app.getByText(/expired|already been used/i)).toBeVisible({ timeout: 120000 })
})

test('received page lists the link and opens it by psitransfer:// code', { timeout: 300000 }, async ({ app: appFixture, acde }) => {
  let app = await ensureApp(appFixture, acde)
  const a = join(fixtures, 'alpha.txt')
  const uploaded = await uploadFiles(app, [a], {}, acde)
  app = uploaded.app
  const sid = uploaded.sid

  await app.getByRole('link', { name: '接收 / Received' }).evaluate((el: HTMLElement) => el.click())
  app = await refreshApp(acde, '/received')
  await expect(app.getByText(`psitransfer://${sid}`)).toBeVisible()
  await app.getByRole('textbox', { name: 'Open link' }).fill(`psitransfer://${sid}`)
  await app.getByRole('button', { name: '打开 / Open' }).evaluate((el: HTMLElement) => el.click())
  app = await refreshApp(acde, `/${sid}`)
  await expect(app.getByRole('button', { name: /alpha\.txt/ })).toBeVisible()

  await app.getByRole('link', { name: '发送文件 / Send' }).evaluate((el: HTMLElement) => el.click())
  app = await refreshApp(acde, '/')
  await app.getByRole('link', { name: '接收 / Received' }).evaluate((el: HTMLElement) => el.click())
  app = await refreshApp(acde, '/received')
  await expect(app.getByText(`psitransfer://${sid}`)).toBeVisible()
})



