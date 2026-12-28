// Testa o instalador e o portatil de verdade, numa maquina descartavel do GitHub.
// Uso (so no workflow installer-test.yml): node tests/installer-ci.mjs <pasta-dos-pacotes> <versao> [instalador-anterior.exe]
//
// Instala, atualiza por cima da versao anterior e desinstala. Por isso se recusa a rodar fora do GitHub Actions:
// num computador comum ele mexeria no app instalado. Sem rembg na maquina, so confere que o app abre.
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'

if (process.env.GITHUB_ACTIONS !== 'true' || process.env.RUNNER_ENVIRONMENT !== 'github-hosted') {
  console.error('Recusado: este teste instala e desinstala o app. Ele só roda em máquinas do GitHub Actions.')
  process.exit(2)
}
const [dirArg, version, previous] = process.argv.slice(2)
const dir = resolve(dirArg)
const installDir = join(process.env.LOCALAPPDATA, 'Programs', 'Rembg Studio')
const exe = join(installDir, 'Rembg Studio.exe')
const uninstaller = join(installDir, 'Uninstall Rembg Studio.exe')
const userData = join(process.env.APPDATA, 'Rembg Studio')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const assert = (c, m) => { if (!c) throw new Error(m) }
const sha = (p) => createHash('sha256').update(readFileSync(p)).digest('hex')
const run = (file, args) => execFileSync(file, args, { stdio: 'inherit', timeout: 180_000 })
const files = (d) => readdirSync(d, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name))
async function until(fn, what, ms = 90_000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const v = await Promise.resolve().then(fn).catch(() => null)
    if (v) return v
    await sleep(500)
  }
  throw new Error(`tempo esgotado: ${what}`)
}

// abre o app, le versao e tipo de instalacao pela propria interface e fecha
async function open(file, port, change) {
  const child = spawn(file, [`--remote-debugging-port=${port}`], { detached: true, stdio: 'ignore' })
  child.unref()
  const target = await until(async () => (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((t) => t.type === 'page'), `abrir ${file}`)
  const ws = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise((ok, fail) => { ws.onopen = ok; ws.onerror = fail })
  let n = 0
  const send = (method, params = {}) => new Promise((ok) => {
    const id = ++n
    const on = (m) => { const d = JSON.parse(m.data); if (d.id === id) { ws.removeEventListener('message', on); ok(d.result) } }
    ws.addEventListener('message', on)
    ws.send(JSON.stringify({ id, method, params }))
  })
  const evaluate = async (expression) => (await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })).result?.value
  await until(() => evaluate(`!!document.querySelector('[data-testid="nav-about"]')`), 'interface desenhada')
  if (change) await evaluate(`window.api.setSettings(${JSON.stringify(change)})`)
  const state = await evaluate('window.api.updateState()')
  state.settings = (await evaluate('window.api.getInitialState()')).settings
  const shot = await send('Page.captureScreenshot')
  mkdirSync('installer-shots', { recursive: true })
  writeFileSync(join('installer-shots', `${port}.png`), Buffer.from(shot.data, 'base64'))
  await evaluate('setTimeout(() => window.close(), 50), true')
  ws.close()
  await until(() => fetch(`http://127.0.0.1:${port}/json/list`).then(() => false, () => true), 'fechar o app', 30_000)
  await sleep(2000)
  return state
}

let failed = 0
async function test(name, fn) {
  try { await fn(); console.log(`ok     ${name}`) } catch (e) { failed++; console.log(`FALHOU ${name}\n       ${e.stack}`) }
}

const marker = join(userData, 'marcador-do-teste.txt')
const custom = { theme: 'light', namePattern: '{nome}-do-teste' }
const keeps = (s) => Object.entries(custom).every(([k, v]) => s.settings[k] === v)
if (previous) {
  if (!existsSync(resolve(previous))) throw new Error(`instalador anterior não encontrado: ${previous}`)
  await test('a versão anterior instala e abre', async () => {
    run(resolve(previous), ['/S', '/currentuser'])
    const s = await open(exe, 9401, custom)
    assert(s.installType === 'installed' && s.currentVersion !== version, JSON.stringify(s))
    assert(keeps(s), 'a versão anterior não gravou as configurações')
    writeFileSync(marker, 'dados do usuario')
  })
}
await test(previous ? 'instala por cima da versão anterior' : 'instala numa máquina limpa', async () => {
  run(join(dir, `RembgStudio-Setup-${version}.exe`), ['/S', '/currentuser'])
  assert(existsSync(exe) && existsSync(uninstaller), 'arquivos não encontrados')
})
await test('os arquivos instalados são iguais aos do ZIP', () => {
  mkdirSync('zip', { recursive: true })
  run(join(process.env.SystemRoot, 'System32', 'tar.exe'), ['-xf', join(dir, `RembgStudio-${version}-win-x64.zip`), '-C', 'zip'])
  const list = files('zip')
  const bad = list.filter((p) => { const q = join(installDir, relative('zip', p)); return !existsSync(q) || sha(p) !== sha(q) })
  assert(list.length > 20 && bad.length === 0, `${list.length} arquivos, diferentes: ${bad.join(', ')}`)
  console.log(`       ${list.length} arquivos conferidos`)
})
await test('o app instalado abre na versão certa', async () => {
  const s = await open(exe, 9402)
  assert(s.installType === 'installed' && s.currentVersion === version, JSON.stringify(s))
  if (previous) {
    assert(existsSync(marker), 'os dados do usuário sumiram')
    assert(keeps(s), `as configurações mudaram: ${JSON.stringify(s.settings)}`)
    console.log('       dados e configurações da versão anterior mantidos')
  }
})
await test('o portátil abre na versão certa', async () => {
  const s = await open(join(dir, `RembgStudio-${version}-portatil.exe`), 9403)
  assert(s.installType === 'portable' && s.currentVersion === version, JSON.stringify(s))
})
await test('desinstala e mantém os dados do usuário', async () => {
  run(uninstaller, ['/S', '/currentuser'])
  await until(() => !existsSync(exe), 'remover o app', 60_000)
  assert(existsSync(userData), 'apagou os dados do usuário')
})
console.log(failed ? `${failed} falharam` : 'tudo passou')
process.exit(failed ? 1 : 0)
