// Testes de ponta a ponta do acabamento, dos formatos, do pincel e das versoes, no app real.
// Uso: node tests/e2e-studio.mjs <pasta-de-trabalho> <acabamento|edicao|todos> [exe-empacotado]
// As duas partes sao independentes e podem rodar ao mesmo tempo, em pastas diferentes.
import { _electron } from 'playwright-core'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'

const root = resolve(process.argv[2] ?? 'test-run')
const part = process.argv[3] ?? 'todos'
const packaged = process.argv[4] ? resolve(process.argv[4]) : null
const PY = join(process.env.APPDATA, 'uv', 'tools', 'rembg', 'Scripts', 'python.exe')
const marker = join(root, '.rembg-studio-e2e')
if (existsSync(root) && readdirSync(root).length > 0 && !existsSync(marker)) {
  console.error(`Recusado: ${root} não está vazia e não foi criada por este teste.`)
  process.exit(2)
}
rmSync(root, { recursive: true, force: true })
const [fx, ud, out, shots] = ['fx', 'userdata', 'saida', 'shots'].map((d) => join(root, d))
for (const d of [fx, ud, out, shots]) mkdirSync(d, { recursive: true })
writeFileSync(marker, '')

const python = (code, ...args) => execFileSync(PY, ['-I', '-c', code, ...args], { encoding: 'utf8' }).trim()
python(`
import sys, os
from PIL import Image
from skimage import data
o = sys.argv[1]
Image.fromarray(data.astronaut()).save(os.path.join(o, 'astronauta.jpg'), quality=95)
Image.fromarray(data.coffee()).save(os.path.join(o, 'cafe.png'))
Image.fromarray(data.chelsea()).save(os.path.join(o, 'gato.png'))
Image.fromarray(data.coffee()).resize((3600, 2400)).save(os.path.join(o, 'cafe_grande.jpg'))
Image.new('RGB', (64, 64), (10, 200, 30)).save(os.path.join(o, 'fundo.png'))
`, fx)
/** formato, modo, tamanho, um pixel e a faixa do alfa de um arquivo gerado */
const look = (p, x = 2, y = 2) => JSON.parse(python(`
import sys, json
from PIL import Image
im = Image.open(sys.argv[1]); im.load()
print(json.dumps({'format': im.format, 'mode': im.mode, 'size': im.size, 'px': im.convert('RGBA').getpixel((int(sys.argv[2]), int(sys.argv[3]))), 'alpha': im.convert('RGBA').getextrema()[3]}))
`, p, String(x), String(y)))

const results = []
const errors = []
const assert = (c, m) => { if (!c) throw new Error(m) }
const sha = (p) => createHash('sha256').update(readFileSync(p)).digest('hex')
const app = await _electron.launch({
  executablePath: packaged ?? createRequire(import.meta.url)('electron'),
  args: packaged ? [] : ['.'],
  colorScheme: null,
  env: { ...process.env, REMBG_STUDIO_USERDATA: ud },
})
const page = await app.firstWindow()
page.setDefaultTimeout(10_000)
page.on('pageerror', (e) => errors.push(e.message))
page.on('console', (m) => m.type() === 'error' && errors.push(m.text()))
await page.waitForSelector('[data-testid="nav-workspace"]')

const state = () => page.evaluate(() => window.api.getInitialState())
const click = (id) => page.click(`[data-testid="${id}"]`)
const shot = (n) => page.screenshot({ path: join(shots, `${n}.png`) })
const item = async (name) => (await state()).items.find((i) => i.name === name)
async function until(fn, what, timeout = 90_000) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    const v = await fn()
    if (v) return v
    await page.waitForTimeout(80)
  }
  throw new Error(`tempo esgotado: ${what}`)
}
const settled = (what) => until(async () => (await state()).items.every((i) => !['probing', 'queued', 'processing'].includes(i.status) && !i.rendering), what)
const add = async (...names) => {
  await page.evaluate((p) => window.api.addPaths(p), names.map((n) => join(fx, n)))
  await settled('ler')
}
const run = async (name, model = 'isnet-general-use') => {
  const i = await item(name)
  await page.evaluate(([id, model]) => window.api.process([id], { model }), [i.id, model])
  await settled('processar')
  const r = await item(name)
  assert(r.status === 'done', r.error ?? r.status)
  return r
}
const finish = async (name, patch) => {
  const i = await item(name)
  await page.evaluate(([id, f]) => window.api.setFinish(id, f), [i.id, { ...i.finish, ...patch }])
  await settled('previa')
  return item(name)
}
const save = async (names, opts = {}) => {
  const ids = []
  for (const n of names) ids.push((await item(n)).id)
  const r = await page.evaluate(([ids, o]) => window.api.saveMany(ids, o), [ids, { dir: out, policy: 'rename', ...opts }])
  assert(r.saved.length === ids.length, JSON.stringify(r))
  return r.saved.map((s) => s.path)
}
const setting = (s) => page.evaluate((s) => window.api.setSettings(s), s)
async function test(name, fn) {
  const t = Date.now()
  try {
    const note = await fn()
    results.push(true)
    console.log(`PASSOU  ${name}  (${((Date.now() - t) / 1000).toFixed(1)}s) ${note ?? ''}`)
  } catch (e) {
    results.push(false)
    console.log(`FALHOU  ${name}: ${e.message}`)
    await shot(`falha-${results.length}`).catch(() => {})
  }
}
await until(async () => (await state()).worker.state === 'ready', 'worker')

if (part !== 'edicao') {
  await test('Modelo é preparado ao adicionar a imagem', async () => {
    await add('cafe.png')
    await until(async () => (await state()).worker.loadedModel === 'isnet-general-use', 'preparar')
    const r = await run('cafe.png')
    assert(r.kind === 'cutout' && r.finalUrl === null, `${r.kind} ${r.finalUrl}`)
    return `processou em ${r.timeMs} ms`
  })
  await test('Estilo pronto pela interface e tamanho final', async () => {
    await page.click('[data-testid="tab-finish"]')
    await click('preset-product')
    await settled('estilo')
    await page.fill('[data-testid="final-side"]', '1000')
    await page.press('[data-testid="final-side"]', 'Enter')
    await until(async () => (await item('cafe.png')).finalWidth === 1000, 'tamanho')
    await settled('tamanho')
    await page.waitForFunction(() => document.querySelector('[data-testid="img-result"]')?.naturalWidth > 0)
    await shot('acabamento')
    const [p] = await save(['cafe.png'])
    const l = look(p)
    assert(l.format === 'PNG' && l.mode === 'RGB' && l.size.join() === '1000,1000' && l.px.join() === '255,255,255,255', JSON.stringify(l))
  })
  await test('PNG, WebP e JPG', async () => {
    await finish('cafe.png', { background: { type: 'none' }, crop: { mode: 'original' }, shadow: { opacity: 0 }, side: 0 })
    for (const [f, format, mode] of [['png', 'PNG', 'RGBA'], ['webp', 'WEBP', 'RGBA'], ['jpg', 'JPEG', 'RGB']]) {
      await setting({ exportFormat: f })
      const [p] = await save(['cafe.png'])
      const l = look(p)
      assert(p.endsWith(`.${f}`) && l.format === format && l.mode === mode && l.size.join() === '600,400', JSON.stringify(l))
      assert(f === 'jpg' ? l.px[0] > 250 : l.px[3] === 0, `canto ${l.px}`)
    }
  })
  await test('Extensão digitada no diálogo escolhe o formato', async () => {
    const target = join(out, 'pelo-dialogo.webp')
    await app.evaluate(({ dialog }, p) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath: p }) }, target)
    await click('save')
    await until(() => existsSync(target), 'salvar')
    assert(look(target).format === 'WEBP', 'formato')
  })
  await test('JPG com o mesmo nome nunca substitui o original', async () => {
    const before = sha(join(fx, 'astronauta.jpg'))
    await add('astronauta.jpg')
    await run('astronauta.jpg')
    await setting({ exportFormat: 'jpg', namePattern: '{nome}' })
    const [p] = await save(['astronauta.jpg'], { dir: fx, policy: 'overwrite' })
    assert(p.endsWith('astronauta (2).jpg') && sha(join(fx, 'astronauta.jpg')) === before, p)
    await setting({ exportFormat: 'png', namePattern: '{nome}_sem_fundo' })
  })
  await test('Fundo de imagem só entra pelo seletor de arquivos', async () => {
    const p = join(fx, 'fundo.png')
    const spec = { background: { type: 'image', image: p } }
    assert((await finish('cafe.png', spec)).finish.background.type === 'none', 'aceitou caminho da interface')
    await app.evaluate(({ dialog }, p) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [p] }) }, p)
    await page.evaluate(() => window.api.chooseBackground())
    assert((await finish('cafe.png', spec)).finish.background.type === 'image', 'recusou a imagem escolhida')
    const [s] = await save(['cafe.png'])
    assert(look(s).px.join() === '10,200,30,255', JSON.stringify(look(s)))
  })
  await test('Editar depois de salvar marca como não salvo', async () => {
    assert((await item('cafe.png')).savedPath, 'devia estar salvo')
    assert((await finish('cafe.png', { background: { type: 'color', color: '#ff0000' } })).savedPath === null, 'continuou salvo')
  })
  await test('Usar em todas aplica às outras e às próximas', async () => {
    const src = await item('cafe.png')
    await page.evaluate((id) => window.api.applyFinishToAll(id), src.id)
    await settled('aplicar')
    await add('gato.png')
    for (const n of ['astronauta.jpg', 'gato.png']) assert((await item(n)).finish.background.color === '#ff0000', n)
    await run('gato.png')
    const files = await save(['cafe.png', 'astronauta.jpg', 'gato.png'])
    for (const f of files) assert(look(f).px.join() === '255,0,0,255', f)
    await click('nav-batch')
    await shot('lote')
    await click('nav-workspace')
  })
  await test('Reabrir de Recentes não aplica o acabamento duas vezes', async () => {
    const h = (await state()).history.find((h) => h.name === 'gato.png' && h.savedPath)
    assert(h.kind === 'flat', h.kind)
    await page.evaluate(() => window.api.clearItems())
    await page.evaluate((id) => window.api.historyOpen(id, false), h.id)
    await settled('abrir')
    const i = await item('gato.png')
    assert(i.kind === 'flat' && i.finalUrl === null && i.finish.background.type === 'none', JSON.stringify([i.kind, i.finalUrl]))
    await setting({ exportFormat: 'webp' })
    const [p] = await save(['gato.png'])
    assert(look(p).format === 'WEBP', 'converter')
    await setting({ exportFormat: 'png', finish: { ...i.finish } })
    await page.evaluate(() => window.api.clearItems())
  })
  await test('Prévia nítida só quando o zoom pede', async () => {
    await add('cafe_grande.jpg')
    await run('cafe_grande.jpg')
    await click('nav-workspace')
    await page.click('[data-testid="tab-finish"]')
    await click('preset-blur')
    await until(async () => (await item('cafe_grande.jpg')).finalLevel === 'screen', 'previa')
    await click('zoom-level')
    await until(async () => (await item('cafe_grande.jpg')).finalLevel === 'full', 'previa cheia')
    await page.waitForFunction(() => document.querySelector('[data-testid="img-result"]')?.naturalWidth === 3600)
    await click('fit')
    await shot('desfocado')
  })
}

if (part !== 'acabamento') {
  await test('Pincel: apagar, restaurar, desfazer e refazer', async () => {
    await add('astronauta.jpg')
    const r = await run('astronauta.jpg')
    const cutBefore = sha(r.resultPath)
    await click('nav-workspace')
    await page.click('[data-testid="tab-retouch"]')
    await page.waitForSelector('[data-testid="brush-canvas"][data-ready="true"]')
    const box = await page.locator('[data-testid="brush-canvas"]').boundingBox()
    const at = (x, y) => [box.x + (x / 512) * box.width, box.y + (y / 512) * box.height]
    const drag = async (a, b) => {
      await page.mouse.move(...at(...a))
      await page.mouse.down()
      await page.mouse.move(...at(...b), { steps: 8 })
      await page.mouse.up()
    }
    await drag([200, 420], [280, 420])
    await until(async () => (await item('astronauta.jpg')).strokes.length === 1, 'pincelada')
    await settled('previa')
    await page.keyboard.press('x')
    await drag([20, 20], [60, 20])
    await until(async () => (await item('astronauta.jpg')).strokes.length === 2, 'restaurar')
    await shot('pincel')
    const strokes = (await item('astronauta.jpg')).strokes
    assert(strokes[0].mode === 'erase' && strokes[1].mode === 'restore', JSON.stringify(strokes.map((s) => s.mode)))
    let [p] = await save(['astronauta.jpg'])
    assert(look(p, 240, 420).px[3] === 0 && look(p, 40, 20).px[3] === 255, 'pinceladas não foram para o arquivo')
    await page.keyboard.press('Control+z')
    await page.keyboard.press('Control+z')
    await until(async () => (await item('astronauta.jpg')).strokes.length === 0, 'desfazer')
    await settled('desfazer')
    assert((await item('astronauta.jpg')).finalUrl === null, 'previa sobrou')
    ;[p] = await save(['astronauta.jpg'])
    assert(sha(p) === cutBefore, 'desfazer tudo não voltou ao recorte')
    await page.keyboard.press('Control+Shift+z')
    await until(async () => (await item('astronauta.jpg')).strokes.length === 1, 'refazer')
  })
  await test('A tela do pincel mostra o mesmo que o arquivo', async () => {
    await click('undo')
    await page.waitForTimeout(200)
    const clip = await page.locator('[data-testid="brush-canvas"]').boundingBox()
    const at = (x, y) => [clip.x + (x / 512) * clip.width, clip.y + (y / 512) * clip.height]
    await click('brush-erase')
    await click('bg-white')
    for (const [a, b] of [[[150, 300], [330, 460]], [[330, 300], [150, 460]]]) {
      await page.mouse.move(...at(...a))
      await page.mouse.down()
      await page.mouse.move(...at(...b), { steps: 12 })
      await page.mouse.up()
    }
    await page.mouse.move(5, 5)
    await settled('previa')
    const screen = join(root, 'tela.png')
    await page.screenshot({ path: screen, clip })
    const [p] = await save(['astronauta.jpg'])
    const diff = Number(python(`
import sys, numpy as np
from PIL import Image
a = Image.open(sys.argv[2]).convert('RGBA'); w = Image.new('RGBA', a.size, 'white'); w.alpha_composite(a)
s = Image.open(sys.argv[1]).convert('RGB').resize((256, 256), Image.BOX)
print(np.abs(np.asarray(w.convert('RGB').resize((256, 256), Image.BOX)).astype(int) - np.asarray(s))[3:-3, 3:-3].mean())
`, screen, p))
    await click('bg-checker')
    assert(diff < 2.5, `diferença média ${diff}`)
    return `diferença média ${diff.toFixed(2)} de 255`
  })
  await test('Versões: comparar modelos sem reprocessar', async () => {
    const one = await item('astronauta.jpg')
    await run('astronauta.jpg', 'birefnet-general-lite')
    await page.click('[data-testid="tab-cut"]')
    assert((await page.locator('[data-testid="version"]').count()) === 2, 'duas versões')
    await shot('versoes')
    await page.locator('[data-testid="version"]').first().click()
    await until(async () => (await item('astronauta.jpg')).resultPath === one.resultPath, 'voltar')
    const i = await item('astronauta.jpg')
    assert(i.resultModel === 'isnet-general-use' && i.strokes.length === 2, `${i.resultModel} ${i.strokes.length}`)
  })
  await test('Abrir de Recentes uma imagem da fila preserva as edições', async () => {
    await finish('astronauta.jpg', { outline: { width: 20, color: '#ffffff' } })
    await save(['astronauta.jpg'])
    const a = await item('astronauta.jpg')
    await page.evaluate((id) => window.api.historyOpen(id, false), a.historyId)
    await settled('abrir')
    const b = await item('astronauta.jpg')
    assert(b.strokes.length === 2 && b.finish.outline.width === 20 && b.versions.length === 2, JSON.stringify([b.strokes.length, b.finish.outline, b.versions.length]))
    await finish('astronauta.jpg', { outline: { width: 0, color: '#ffffff' } })
  })
  await test('Salvar por cima do recorte reaberto não aplica o acabamento duas vezes', async () => {
    await add('cafe.png')
    await run('cafe.png')
    const [file] = await save(['cafe.png'])
    const h = (await item('cafe.png')).historyId
    await page.evaluate((id) => window.api.removeItems([id]), (await item('cafe.png')).id)
    await page.evaluate((id) => window.api.historyOpen(id, false), h)
    await settled('abrir')
    assert((await item('cafe.png')).resultPath === file, 'não abriu o arquivo salvo')
    await finish('cafe.png', { crop: { mode: 'original', margin: 10, ratio: 'free' } })
    await save(['cafe.png'], { policy: 'overwrite' })
    const first = look(file).size.join()
    assert(first === '720,520', first)
    await finish('cafe.png', { crop: { mode: 'original', margin: 5, ratio: 'free' } })
    await save(['cafe.png'], { policy: 'overwrite' })
    assert(look(file).size.join() === '660,460', look(file).size.join())
    const e = (await state()).history.find((x) => x.id === h)
    assert(e.kind === 'flat' && e.width === 660, `${e.kind} ${e.width}`)
    await page.evaluate((id) => window.api.removeItems([id]), (await item('cafe.png')).id)
  })
  await test('Reprocessar e cancelar mantém o resultado anterior ao alcance', async () => {
    const a = await item('astronauta.jpg')
    await page.evaluate((id) => window.api.process([id], { model: 'birefnet-general-lite' }), a.id)
    await until(async () => (await item('astronauta.jpg')).status === 'processing', 'começar')
    await page.evaluate(() => window.api.cancel('all'))
    await until(async () => (await item('astronauta.jpg')).status === 'cancelled', 'cancelar')
    await click('tab-cut')
    await page.locator('[data-testid="version"]').first().click()
    await until(async () => (await item('astronauta.jpg')).status === 'done', 'voltar')
    await save(['astronauta.jpg'])
    await until(async () => (await state()).worker.state === 'ready', 'reiniciar')
  })
  await test('Copiar e colar', async () => {
    await settled('previa')
    // guarda o que a pessoa tinha copiado e devolve no fim (texto, HTML e imagem)
    await app.evaluate(async ({ clipboard }) => {
      globalThis.clip = {}
      for (const i of await clipboard.read()) {
        for (const t of ['text/plain', 'text/html', 'image/png']) if (i.types.includes(t)) globalThis.clip[t] = new Blob([await (await i.getType(t)).arrayBuffer()], { type: t })
      }
    })
    try {
    await page.evaluate(() => document.activeElement?.blur())
    await page.keyboard.press('Control+c')
    await page.waitForSelector('text=Imagem copiada')
    await page.keyboard.press('Control+v')
    const c = await until(async () => (await state()).items.find((i) => i.pasted && i.status !== 'probing'), 'colar', 15_000)
    assert(c.status === 'idle' && c.width === 512, `${c.status} ${c.width} ${c.error}`)
    await run(c.name)
    await page.evaluate((id) => window.api.removeItems([id]), c.id)
    } finally {
      await app.evaluate(async ({ clipboard, ClipboardItem }) => {
        if (Object.keys(globalThis.clip).length) await clipboard.write([new ClipboardItem(globalThis.clip)])
        else clipboard.clear()
      })
    }
  })
  await test('Salvar enquanto outra imagem é processada', async () => {
    await add('cafe_grande.jpg', 'gato.png')
    const [big, cat] = [await item('cafe_grande.jpg'), await item('gato.png')]
    await page.evaluate((ids) => window.api.process(ids, { model: 'birefnet-general-lite' }), [big.id, cat.id])
    await until(async () => (await item('cafe_grande.jpg')).status === 'processing', 'começar')
    const [p] = await save(['astronauta.jpg'])
    const s = await state()
    assert(existsSync(p), 'não salvou')
    const busy = s.items.some((i) => ['processing', 'queued'].includes(i.status))
    await settled('fila')
    assert(busy, 'a fila acabou antes de salvar')
  })
  await test('Cancelar no meio de um salvamento não perde o arquivo', async () => {
    await finish('cafe_grande.jpg', { background: { type: 'blur', blur: 40 }, shadow: { opacity: 40 } })
    const cat = await item('gato.png')
    await page.evaluate((id) => window.api.process([id], { model: 'birefnet-general-lite' }), cat.id)
    await until(async () => (await item('gato.png')).status === 'processing', 'começar')
    const saving = save(['cafe_grande.jpg'])
    await page.evaluate(() => window.api.cancel('all'))
    const [p] = await saving
    assert(look(p).size.join() === '3600,2400', 'arquivo errado')
    await until(async () => (await state()).worker.state === 'ready', 'reiniciar')
    assert(!readdirSync(join(ud, 'cache', 'results')).some((f) => f.startsWith('export-')), 'sobrou arquivo temporário')
  })
  await test('Salvamento automático com acabamento', async () => {
    const dir = join(root, 'auto')
    copyFileSync(join(fx, 'gato.png'), join(fx, 'gato2.png'))
    const f = (await item('cafe_grande.jpg')).finish
    await setting({ autoSave: true, outputDir: dir, exportFormat: 'webp', finish: { ...f, background: { type: 'color', color: '#00ff00' } } })
    await add('gato2.png')
    await run('gato2.png')
    const i = await until(async () => { const i = await item('gato2.png'); return i.savedPath && i }, 'salvar sozinho')
    const l = look(i.savedPath)
    assert(l.format === 'WEBP' && l.px[1] > 245 && l.px[0] < 12, JSON.stringify(l))
    await setting({ autoSave: false })
  })
  await test('Só a máscara: sem acabamento por cima', async () => {
    const i = await item('gato2.png')
    const options = { ...(await state()).settings.options, onlyMask: true }
    await page.evaluate(([id, options]) => window.api.process([id], { model: 'isnet-general-use', options }), [i.id, options])
    await settled('mascara')
    const m = await item('gato2.png')
    assert(m.kind === 'mask' && m.finalUrl === null, `${m.kind} ${m.finalUrl}`)
  })
  await test('Fechar com resultado não salvo pede confirmação', async () => {
    await app.evaluate(({ dialog }) => {
      globalThis.asked = []
      dialog.showMessageBox = async (_w, o) => { globalThis.asked.push(o.message); return { response: 1 } }
    })
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close())
    await page.waitForTimeout(300)
    const asked = await app.evaluate(() => globalThis.asked)
    assert(asked.length === 1 && /não fo/.test(asked[0]), JSON.stringify(asked))
    assert((await state()).items.length > 0, 'fechou mesmo assim')
  })
}

await app.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 0 }) })
await app.close().catch(() => {})
const unexpected = [...new Set(errors.filter((e) => !/404 \(Not Found\)/.test(e)))]
console.log(`\n${results.filter(Boolean).length}/${results.length} passaram. Erros no console: ${unexpected.length}`)
if (unexpected.length) console.log(unexpected.slice(0, 10).join('\n'))
process.exit(results.every(Boolean) && !unexpected.length ? 0 : 1)
