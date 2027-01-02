// Drives the page in a real Chromium with a pretend KISS modem: connect, type, disconnect, scroll,
// resize. Uses the packages the page itself asks the CDN for.
//
//   CHROME=/usr/bin/chromium npm test      (default: the installed Chrome)
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { chromium } from 'playwright-core'

const page_html = readFileSync(process.env.PAGE ?? new URL('../index.html', import.meta.url))
const server = createServer((q, r) => {
  r.setHeader('content-type', 'text/html')
  r.statusCode = q.url === '/' ? 200 : 204
  r.end(q.url === '/' ? page_html : '')
}).listen(0)
const browser = await chromium.launch({
  ...(process.env.CHROME ? { executablePath: process.env.CHROME } : { channel: 'chrome' }),
  args: ['--no-sandbox'],
  // Playwright hides scrollbars by default, which once hid a white one from us.
  ignoreDefaultArgs: ['--hide-scrollbars'],
})
try {
  const page = await browser.newPage({ viewport: { width: 1100, height: 700 } })
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()))
  page.on('requestfailed', (q) => errors.push(`failed: ${q.url()}`))
  await page.addInitScript(() => {
    window.sent = []
    let rx
    const port = {
      async open() {
        this.readable = new ReadableStream({ start(c) { rx = c } })
        this.writable = new WritableStream({ write(d) { window.sent.push(...d) } })
      },
      async close() {}, async setSignals() {}, getInfo: () => ({}),
      addEventListener() {}, removeEventListener() {},
    }
    window.receive = (bytes) => rx.enqueue(new Uint8Array(bytes))
    Object.defineProperty(navigator, 'serial', {
      value: { requestPort: async () => port, getPorts: async () => [], addEventListener() {}, removeEventListener() {} },
    })
  })
  await page.goto(`http://localhost:${server.address().port}/`)

  const screen = () => page.evaluate(() => document.querySelector('.xterm-rows').innerText.replace(/\u00a0/g, ' '))
  const shows = (text) => page.waitForFunction((t) =>
    document.querySelector('.xterm-rows')?.innerText.replace(/\u00a0/g, ' ').includes(t), text, { timeout: 30_000 })
  const type = (line) => page.keyboard.type(`${line}\r`)
  // AX.25 frames sent so far, without the KISS framing. No byte here needs KISS escaping.
  const frames = async () => {
    const out = []
    let f = []
    for (const b of await page.evaluate(() => window.sent)) {
      if (b !== 0xc0) f.push(b)
      else if (f.length) { if (f[0] === 0 && f.length > 15) out.push(f.slice(1)); f = [] }
    }
    return out
  }
  const SABM = 0x2f, SABME = 0x6f, DISC = 0x43, UA = 0x73 // all but UA without the P bit
  const control = (f) => f[14] & 0xef
  const sent = async (what, test) => {
    for (let i = 0; i < 50; i++) {
      const f = (await frames()).find(test)
      if (f) return f
      await page.waitForTimeout(100)
    }
    assert.fail(`no ${what} was sent`)
  }
  // Answer a command with UA: addresses swapped, response C bits, last-address bit on the source.
  const answer = (f) => {
    const [to, from] = [f.slice(0, 7), f.slice(7, 14)]
    from[6] &= 0x7e
    to[6] = (to[6] & 0x7e) | 0x81
    return page.evaluate((a) => window.receive(a), [0xc0, 0, ...from, ...to, UA, 0xc0])
  }

  await shows('cmd:')
  // An empty terminal: no native scrollbar, and nothing white where one would be.
  const bars = async (when) => {
    const native = await page.evaluate(() => [...document.querySelectorAll('.xterm, .xterm *')]
      .filter((e) => e.offsetWidth - e.clientWidth > 4).map((e) => e.className))
    assert.deepEqual(native, [], `native scrollbar ${when}`)
    const png = (await page.screenshot()).toString('base64')
    const white = await page.evaluate(async (data) => {
      const img = new Image()
      img.src = `data:image/png;base64,${data}`
      await img.decode()
      const c = new OffscreenCanvas(img.width, img.height).getContext('2d')
      c.drawImage(img, 0, 0)
      const box = document.querySelector('#terminal').getBoundingClientRect()
      const px = c.getImageData(box.right - 40, box.top, 40, box.height).data
      let n = 0
      for (let i = 0; i < px.length; i += 4) if (Math.min(px[i], px[i + 1], px[i + 2]) > 200) n++
      return n
    }, png)
    assert.equal(white, 0, `white pixels at the terminal's right edge ${when}`)
  }
  await bars('with nothing to scroll')

  await type('MYCALL M0LTE-1')
  await page.click('#attach')
  await page.waitForFunction(() => document.querySelector('#stat-modem').innerText.includes('LISTENING'))
  await page.click('.xterm-screen')
  await type('C G0ABC')
  await answer(await sent('SABM or SABME', (f) => [SABM, SABME].includes(control(f))))
  await shows('*** CONNECTED to G0ABC')
  assert.match(await page.innerText('#stat-link'), /CONNECTED/)
  await type('hello')
  await sent('I frame', (f) => String.fromCharCode(...f.slice(16)).includes('hello'))
  await page.keyboard.press('Control+c')
  await type('D')
  await answer(await sent('DISC', (f) => control(f) === DISC))
  await page.waitForFunction(() => document.querySelector('#stat-link').innerText.includes('IDLE'))

  for (let i = 0; i < 4; i++) { await type('HELP'); await page.waitForTimeout(150) }
  await bars('with scrollback')
  const bottom = await screen()
  await page.mouse.move(500, 350)
  await page.mouse.wheel(0, -2000)
  await page.waitForTimeout(400)
  assert.notEqual(await screen(), bottom, 'the wheel did not scroll')

  await page.setViewportSize({ width: 800, height: 500 })
  await page.waitForTimeout(300)
  assert.ok(await page.evaluate(() => {
    const [t, s] = ['#terminal', '.xterm-screen'].map((q) => document.querySelector(q).getBoundingClientRect())
    return s.bottom <= t.bottom + 1 && s.right <= t.right + 1
  }), 'the terminal overflows its box after a resize')
  assert.deepEqual(errors, [])
  console.log('packet-term page: connects, sends, disconnects, scrolls and resizes, with only its own scrollbar')
} finally {
  await browser.close()
  server.close()
}
