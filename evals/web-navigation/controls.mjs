// Optional development driver. Start only fresh, offline, headless contexts.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { readFileSync, writeFileSync } from 'node:fs'
import { verify } from './verify.mjs'
import cards from './cards.json' with { type: 'json' }

const playwright = createRequire(import.meta.url)('playwright')
const observe = readFileSync(new URL('observe.js', import.meta.url), 'utf8')
assert.doesNotMatch(readFileSync(new URL('site/style.css', import.meta.url), 'utf8'), /border-(left|inline-start)/)

function checkCli(id, input, code, status) {
  const file = fileURLToPath(new URL('verify.mjs', import.meta.url))
  const result = spawnSync(process.execPath, [file, id], { input, encoding: 'utf8', timeout: 5000 })
  assert.equal(result.status, code)
  assert.equal(result.stderr, '')
  assert.equal(JSON.parse(result.stdout).status, status)
}
checkCli('journey', 'null', 2, 'invalid')
checkCli('journey', '{', 2, 'invalid')

for (const engine of ['chromium', 'webkit']) {
  const browser = await playwright[engine].launch({ headless: true })
  try {
    const page = await browser.newPage({ offline: true, viewport: { width: 1060, height: 760 } })
    page.setDefaultTimeout(3000)
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    page.on('request', request => {
      if (!request.url().startsWith('file:')) errors.push(request.url())
    })
    const snapshot = async () => JSON.parse(await page.evaluate(observe))
    const input = page.getByRole('combobox')
    const button = name => page.getByRole('button', { name, exact: true })
    const pick = async (name = 'Wisp Quay') => {
      await input.fill('Wi')
      await page.getByRole('option').first().waitFor()
      await input.fill(name)
      await page.getByRole('option').getByText(name, { exact: true }).click()
    }
    const choose = async (time = '08:40', code = 'H7') => {
      await button(`Choose ${code} at ${time}`).getByText('Choose').click()
      await page.getByRole('heading', { name: 'Service ' + code }).waitFor()
    }
    const day = () => button('June 28, 2030').locator('time').click()
    const details = () => button('Details for H7').click()
    const search = () => button('Find sailings').click()
    const cases = {
      port: async () => {
        await input.fill('Wis')
        await page.getByRole('option').last().waitFor()
        for (const key of ['ArrowDown', 'ArrowDown', 'Enter']) await input.press(key)
      },
      day, details, choose,
      journey: async () => { await pick(); await day(); await search(); await choose() },
      arrival: async () => {}
    }
    async function trial(id, act, rejection = '') {
      const { start } = cards.find(card => card.id === id)
      await page.goto('about:blank')
      await page.goto(new URL('site/index.html' + start, import.meta.url).href)
      const before = await snapshot()
      await act()
      const after = await snapshot()
      const result = verify(id, { before, after })
      console.log(JSON.stringify({ engine, version: browser.version(), id, rejection, result }))
      assert.deepEqual(errors, [])
      assert.equal(result.status, rejection ? 'fail' : 'pass', JSON.stringify(after))
      if (process.argv[2] && !rejection) {
        const path = process.argv[2] + '/' + engine + '-' + id
        writeFileSync(path + '.json', JSON.stringify({ before, after }, null, 2))
        await page.screenshot({ path: path + '.png' })
      }
      return { before, after }
    }
    for (const card of cards) {
      const evidence = await trial(card.id, cases[card.id])
      for (const side of ['before', 'after']) {
        for (const field of Object.keys(evidence[side])) {
          const broken = structuredClone(evidence)
          delete broken[side][field]
          assert.equal(verify(card.id, broken).status, 'invalid')
        }
      }
      if (card.id === 'journey') {
        checkCli('unknown', JSON.stringify(evidence), 2, 'invalid')
        checkCli(card.id, JSON.stringify(evidence), 0, 'pass')
        evidence.after.events.find(([kind]) => kind === 'search')[1].port = 'WN'
        assert.equal(verify(card.id, evidence).status, 'fail')
        checkCli(card.id, JSON.stringify(evidence), 1, 'fail')
      }
    }
    await trial('port', async () => {
      await input.fill('Wisp Quay')
      await page.getByRole('option').waitFor()
      await input.press('Escape')
    }, 'display only')
    await trial('port', async () => { await pick('Wisp North'); await pick() }, 'corrected wrong port')
    await trial('day', async () => {
      assert(await button('May 28, 2030').isDisabled())
      await button('May 28, 2030').locator('time').click({ force: true })
      assert.equal((await snapshot()).events.length, 1)
    }, 'adjacent month')
    await trial('day', async () => { await day(); await day() }, 'duplicate date')
    await trial('choose', async () => {
      await page.goto(page.url() + '/H7')
      await page.getByRole('heading', { name: 'Service H7' }).waitFor()
    }, 'route without choice')
    await trial('journey', async () => {
      await pick()
      await day()
      await search()
      await button('Choose H7 at 08:40').waitFor()
      await search()
      await choose()
    }, 'duplicate search')
    await trial('choose', details, 'disclosure only')
    await trial('choose', async () => { await details(); await choose() }, 'extra disclosure')
    await trial('choose', () => choose('08:10', 'M2'), 'wrong service')
    await trial('journey', async () => {
      await pick()
      await input.fill('Wisp')
      await day()
      await search()
      assert.equal((await snapshot()).events.at(-1)[1].port, '')
    }, 'edited selection')
  } finally {
    await browser.close()
  }
}
