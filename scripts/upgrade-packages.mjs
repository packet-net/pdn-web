// Take newer packages in the pages' import URLs and the tests, test, and commit what passes.
//
// Our own packages go first and by themselves, so a bad third-party release cannot hold them back,
// nor the other way round. Ours move to the newest release; others stay within their major
// version. A step that fails the tests is undone and the script then exits 1, so the run is red:
// nothing is skipped quietly. It commits but does not push.
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'

const PAGES = ['packet-term-web/index.html', 'soundmodem-web/index.html']
const TESTS = ['packet-term-web', 'soundmodem-web'] // each has a package.json with an npm test
// An exact pin in a single-quoted string or a URL. "@0" floats on purpose, and is left alone.
const PIN = /(?<=['/])(@[\w.-]+\/[\w.-]+)@(\d+\.\d+\.\d+)/g

const run = (cmd, args, cwd = '.') => execFileSync(cmd, args, { cwd, stdio: 'inherit' })
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim()
const ours = (name) => name.startsWith('@packet-net/')

const newest = new Map()
async function latest(name) {
  if (!newest.has(name)) {
    const r = await fetch(`https://registry.npmjs.org/${name}/latest`)
    if (!r.ok) throw new Error(`${name}: registry answered ${r.status}`)
    newest.set(name, (await r.json()).version)
  }
  return newest.get(name)
}

const key = (v) => v.split('.').map(Number)
function newer(a, b) {
  const [x, y] = [key(a), key(b)]
  const i = x.findIndex((n, j) => n !== y[j])
  return i >= 0 && x[i] > y[i]
}

async function bump(want) {
  const moved = new Set()
  const pick = async (name, at) => {
    if (!want(name)) return at
    const to = await latest(name)
    if (!/^\d+\.\d+\.\d+$/.test(to) || !newer(to, at)) return at
    if (!ours(name) && key(to)[0] !== key(at)[0]) return at
    moved.add(`${name} ${at} -> ${to}`)
    return to
  }
  for (const page of PAGES) {
    let text = readFileSync(page, 'utf8')
    for (const [pin, name, at] of new Set(text.matchAll(PIN))) {
      text = text.replaceAll(pin, `${name}@${await pick(name, at)}`)
    }
    writeFileSync(page, text)
  }
  for (const dir of TESTS) {
    const { devDependencies = {} } = JSON.parse(readFileSync(`${dir}/package.json`, 'utf8'))
    const specs = []
    for (const [name, at] of Object.entries(devDependencies)) {
      const to = await pick(name, at)
      if (to !== at) specs.push(`${name}@${to}`)
    }
    if (specs.length) run('npm', ['install', '--save-dev', '--save-exact', ...specs], dir)
  }
  return [...moved]
}

const install = () => TESTS.forEach((dir) => run('npm', ['ci'], dir))
let failed = false
async function take(what, subject, want) {
  let moved = []
  try {
    moved = await bump(want)
    if (!moved.length) return console.log(`${what}: nothing newer`)
    console.log(`${what}:\n  ${moved.join('\n  ')}`)
    for (const dir of TESTS) run('npm', ['test'], dir)
    run('git', ['commit', '-qam', `${subject}\n\n${moved.join('\n')}`])
  } catch (e) {
    console.log(`::error::${what}: the upgrade failed, and was not taken (${moved.join(', ')}). ${e.message}`)
    git('reset', '-q', '--hard')
    install()
    failed = true
  }
}

install()
await take('our packages', 'chore(deps): take the newest packet-net packages', ours)
await take('third-party packages', 'chore(deps): package upgrades', (name) => !ours(name))
process.exit(failed ? 1 : 0)
