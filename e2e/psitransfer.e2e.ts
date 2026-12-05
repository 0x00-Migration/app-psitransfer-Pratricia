import { test, expect } from 'acdev/test'
import { join } from 'node:path'
import { unzipSync } from 'fflate'

const fixtures = join(import.meta.dir, 'fixtures')

async function setInput(app: any, selector: string, value: string) {
  const script = "(() => { const el = document.querySelector(" + JSON.stringify(selector) + "); el.value = " + JSON.stringify(value) + "; el.dispatchEvent(new Event('input', { bubbles: true })); })()"
  await app.evaluate(script)
}

async function uploadFiles(app: any, files: string[], options: { password?: string; retention?: string; drop?: string[] } = {}) {
  await app.getByRole('button', { name: 'Drop your files here' }).click()
  await expect(app.locator('tbody tr')).toHaveCount(files.length)
  if (options.drop) {
    for (const file of options.drop) await app.drop(file, { x: 400, y: 420 })
    await expect(app.locator('tbody tr')).toHaveCount(files.length + options.drop.length)
  }
  if (options.password) await setInput(app, '#password', options.password)
  if (options.retention) await app.locator('select').selectOption(options.retention)
  await app.getByRole('button', { name: 'upload', exact: true }).click()
  await expect(app.getByText('Upload completed')).toBeVisible()
  const link = await app.locator('.share-link a').evaluate((el: Element) => el.textContent || '')
  return link.trim().replace(/^psitransfer:\/\//, '')
}

test('uploads multiple files with progress, opens the download page and saves a ZIP', async ({ app, acde }) => {
  const a = join(fixtures, 'alpha.txt')
  const b = join(fixtures, 'beta.txt')
  await acde.chooseFiles([a])
  const sid = await uploadFiles(app!, [a], { drop: [b] })
  expect(sid).toMatch(/^[a-z0-9]{6,32}$/)

  await app!.getByRole('link', { name: 'Open', exact: true }).click()
  await expect(app!.getByRole('button', { name: /alpha\.txt/ })).toBeVisible()
  await expect(app!.getByRole('button', { name: /beta\.txt/ })).toBeVisible()

  await app!.getByRole('button', { name: 'zip' }).click()
  await expect(app!.getByText(/Saved to Downloads/)).toBeVisible()

  // The ZIP reaches the page and the backend, independent of the test's
  // temporary Downloads folder (which acdev test removes afterwards).
  const token = await app!.evaluate<string>(`fetch('/${sid}.json').then(r => r.json()).then(j => j.archiveToken)`)
  const bytes = await app!.evaluate<number[]>(
    `fetch('/files/${sid}++${token}.zip').then(r => r.arrayBuffer()).then(b => Array.from(new Uint8Array(b)))`
  )
  const entries = unzipSync(new Uint8Array(bytes))
  expect(Object.keys(entries).sort()).toEqual(['alpha.txt', 'beta.txt'])
})

test('refuses downloads without the bucket password and accepts the right one', async ({ app, acde }) => {
  const a = join(fixtures, 'alpha.txt')
  await acde.chooseFiles([a])
  const sid = await uploadFiles(app!, [a], { password: 'correct-horse' })

  await app!.getByRole('link', { name: 'Open', exact: true }).click()
  await expect(app!.getByRole('button', { name: 'decrypt' })).toBeVisible()

  const bareStatus = await app!.evaluate<number>(`fetch('/${sid}.json').then(r => r.status)`)
  expect(bareStatus).toBe(401)

  await setInput(app!, 'input[type=password]', 'wrong')
  await app!.getByRole('button', { name: 'decrypt' }).click()
  await expect(app!.getByText('Access denied!')).toBeVisible()

  await setInput(app!, 'input[type=password]', 'correct-horse')
  await app!.getByRole('button', { name: 'decrypt' }).click()
  await expect(app!.getByRole('button', { name: /alpha\.txt/ })).toBeVisible()

  const fileStatus = await app!.evaluate<number>(`fetch('/files/${sid}++unknown').then(r => r.status)`)
  expect([403, 404]).toContain(fileStatus)
})

test('one-time download works once and the link then reports expired', async ({ app, acde }) => {
  const a = join(fixtures, 'alpha.txt')
  await acde.chooseFiles([a])
  const sid = await uploadFiles(app!, [a], { retention: 'one-time' })

  await app!.getByRole('link', { name: 'Open', exact: true }).click()
  await expect(app!.getByRole('button', { name: /alpha\.txt/ })).toBeVisible()
  await app!.locator('tbody tr:first-child strong').click()
  await expect(app!.getByText(/Saved to Downloads/)).toBeVisible()
  await expect(app!.getByText(/already been used|one-time/i)).toBeVisible()

  const status = await app!.evaluate<number>(`fetch('/${sid}.json').then(r => r.status)`)
  expect(status).toBe(410)
  await app!.evaluate("location.assign('/" + sid + "')")
  await expect.poll(() => app!.evaluate<string>('location.pathname')).toBe('/' + sid)
  await expect(app!.getByText(/expired|already been used/i)).toBeVisible()
})

test('received page lists the link and opens it by psitransfer:// code', async ({ app, acde }) => {
  const a = join(fixtures, 'alpha.txt')
  await acde.chooseFiles([a])
  const sid = await uploadFiles(app!, [a])

  await app!.getByRole('link', { name: '接收 / Received' }).click()
  await expect(app!.getByText(`psitransfer://${sid}`)).toBeVisible()
  await app!.getByRole('textbox', { name: 'Open link' }).fill(`psitransfer://${sid}`)
  await app!.getByRole('button', { name: '打开 / Open' }).click()
  await expect(app!.getByRole('button', { name: /alpha\.txt/ })).toBeVisible()

  await app!.reload()
  await app!.getByRole('link', { name: '接收 / Received' }).click()
  await expect(app!.getByText(`psitransfer://${sid}`)).toBeVisible()
})
