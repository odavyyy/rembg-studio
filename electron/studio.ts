// Estado do app no processo principal: lista de imagens, fila sequencial,
// exportacao e historico. So um trabalho e enviado ao Python por vez.
import { EventEmitter } from 'node:events'
import { constants, existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs'
import { copyFile, readdir, stat } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { basename, dirname, extname, isAbsolute, join, resolve, sep } from 'node:path'
import type {
  ConflictPolicy,
  ExportFormat,
  Finish,
  HistoryEntry,
  Item,
  ModelStats,
  PreviewLevel,
  ProcessOptions,
  SaveManyResult,
  Settings,
  Toast,
  Version,
} from '../shared/types'
import { DEFAULT_FINISH, isEditable, isPlainFinish } from '../shared/types'
import { readJson, sanitizeFinish, sanitizeOptions, sanitizeSettings, sanitizeStrokes, writeJson, isModelName } from './store'
import { buildName, pathKey, sanitizeName, uniquePath } from './naming'
import type { JobEvent, Worker } from './worker'

export const INPUT_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.tif', '.tiff'])
const MAX_ITEMS = 1000
const MAX_HISTORY = 300
const MAX_VERSIONS = 6
const LEVELS: PreviewLevel[] = ['thumb', 'screen', 'full']
/** lado maior de cada previa; 'full' usa a resolucao real */
const LEVEL_SIDE: Record<PreviewLevel, number> = { thumb: 512, screen: 1600, full: 1e6 }

/** formato pelo nome do arquivo; null se nao for um dos que o app grava */
export const formatOf = (path: string): ExportFormat | null => {
  const ext = extname(path).slice(1).toLowerCase()
  return ext === 'png' || ext === 'webp' ? ext : ext === 'jpg' || ext === 'jpeg' ? 'jpg' : null
}

interface Job {
  jobId: string
  itemId: string
  model: string
  options: ProcessOptions
  output: string
  thumb: string
  submitted: boolean
}

export const fileUrl = (p: string, v: number | string = 0) => `rbs://f/?p=${encodeURIComponent(p)}&v=${v}`

export class Studio extends EventEmitter {
  settings: Settings
  items: Item[] = []
  history: HistoryEntry[]
  stats: ModelStats

  private queue: Omit<Job, 'jobId' | 'output' | 'thumb' | 'submitted'>[] = []
  private current: Job | null = null
  private paths: { settings: string; history: string; stats: string; thumbs: string; previews: string; results: string; pasted: string; historyThumbs: string }
  /** previas de acabamento pedidas, a mais recente por ultimo */
  private wanted = new Map<string, PreviewLevel>()
  private rendering = false
  /** muda a cada edicao: um arquivo salvo so vale para a versao que o gerou */
  private revs = new Map<string, number>()
  private previewFiles = new Map<string, string>()
  private seq = 0
  /** salvamentos automaticos, um de cada vez e fora da fila do modelo */
  private saving: Promise<void> = Promise.resolve()
  private savesPending = 0
  private batchTotal = 0
  private warmed: string | null = null
  /** imagens de fundo escolhidas pelo seletor de arquivos; as unicas aceitas */
  private backgrounds = new Set<string>()

  constructor(userData: string, private worker: Worker, private picturesDir: string = userData) {
    super()
    const cache = join(userData, 'cache')
    this.paths = {
      settings: join(userData, 'settings.json'),
      history: join(userData, 'history.json'),
      stats: join(userData, 'stats.json'),
      thumbs: join(cache, 'thumbs'),
      previews: join(cache, 'previews'),
      results: join(cache, 'results'),
      pasted: join(cache, 'pasted'),
      historyThumbs: join(userData, 'history-thumbs'),
    }
    this.settings = sanitizeSettings(readJson(this.paths.settings, {}))
    if (this.settings.finish.background.image) this.allowBackground(this.settings.finish.background.image)
    const history = readJson<unknown>(this.paths.history, [])
    this.history = Array.isArray(history)
      ? (history as HistoryEntry[]).filter((h) => h && typeof h.id === 'string' && typeof h.originalPath === 'string')
      : []
    const stats = readJson<unknown>(this.paths.stats, {})
    this.stats = stats && typeof stats === 'object' ? (stats as ModelStats) : {}
    // A fila nao e persistida, entao o cache de uma sessao anterior e descartado.
    // Resultados que nunca foram salvos nao viram copias acumuladas no disco.
    for (const d of [this.paths.thumbs, this.paths.previews, this.paths.results, this.paths.pasted]) {
      rmSync(d, { recursive: true, force: true })
      mkdirSync(d, { recursive: true })
    }
    mkdirSync(this.paths.historyThumbs, { recursive: true })
    for (const h of this.history) {
      if (h.resultPath && this.isCache(h.resultPath)) h.resultPath = h.savedPath
    }
    this.pruneHistoryThumbs()
    this.saveHistory()

    worker.on('job', (e: JobEvent) => void this.onJob(e))
    worker.on('exit', (e: { intentional: boolean }) => this.onWorkerExit(e.intentional))
  }

  // ---------------- utilidades ----------------
  private isCache(p: string) {
    return resolve(p).toLowerCase().startsWith(resolve(this.paths.results).toLowerCase() + sep)
  }
  private toast(kind: Toast['kind'], text: string) {
    this.emit('toast', { kind, text } satisfies Toast)
  }
  private find(id: string) {
    return this.items.find((i) => i.id === id)
  }
  private patch(item: Item, changes: Partial<Item>) {
    Object.assign(item, changes)
    this.emit('item', item)
  }
  private emitItems() {
    this.emit('items', this.items)
  }

  /** Lista de arquivos que a interface pode ler pelo protocolo rbs: */
  canServe(p: string): boolean {
    const key = pathKey(p)
    const inside = (dir: string) => key.startsWith(resolve(dir).toLowerCase() + sep)
    if ([this.paths.thumbs, this.paths.previews, this.paths.results, this.paths.historyThumbs].some(inside)) return true
    const same = (q: string | null) => !!q && pathKey(q) === key
    return (
      this.backgrounds.has(key) ||
      this.items.some((i) => same(i.path) || same(i.savedPath) || same(i.resultPath)) ||
      this.history.some((h) => same(h.originalPath) || same(h.savedPath) || same(h.resultPath))
    )
  }

  setSettings(patch: Partial<Settings>): Settings {
    const merged = { ...this.settings, ...patch, options: { ...this.settings.options, ...(patch.options ?? {}) } }
    this.settings = sanitizeSettings(merged)
    this.settings.finish = this.cleanFinish(this.settings.finish)
    writeJson(this.paths.settings, this.settings)
    this.emit('settings', this.settings)
    return this.settings
  }

  // ---------------- importacao ----------------
  private blankItem(path: string): Item {
    return {
      id: randomUUID(),
      path,
      name: basename(path),
      ext: extname(path).slice(1).toLowerCase(),
      sizeBytes: null,
      width: null,
      height: null,
      format: null,
      thumbUrl: null,
      originalUrl: null,
      status: 'probing',
      stage: null,
      error: null,
      model: null,
      resultUrl: null,
      resultThumbUrl: null,
      resultPath: null,
      resultModel: null,
      resultWidth: null,
      resultHeight: null,
      timeMs: null,
      inferMs: null,
      device: null,
      savedPath: null,
      outputName: null,
      addedAt: Date.now(),
      historyId: null,
      kind: null,
      finish: structuredClone(this.settings.finish),
      strokes: [],
      finalUrl: null,
      finalWidth: null,
      finalHeight: null,
      finalLevel: null,
      rendering: false,
      renderError: null,
      versions: [],
      versionId: null,
      pasted: pathKey(path).startsWith(pathKey(this.paths.pasted) + sep),
    }
  }

  /** onde gravar uma imagem colada antes de importa-la */
  pastedPath(now = new Date()) {
    const pad = (v: number) => String(v).padStart(2, '0')
    const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}.${pad(now.getMinutes())}.${pad(now.getSeconds())}`
    return uniquePath(this.paths.pasted, `colada ${stamp}`, 'png')
  }

  async addPaths(input: string[]): Promise<{ added: number; rejected: string[] }> {
    const rejected: string[] = []
    const files: string[] = []
    for (const raw of input.slice(0, MAX_ITEMS)) {
      if (typeof raw !== 'string' || !isAbsolute(raw)) continue
      try {
        const s = await stat(raw)
        if (s.isDirectory()) {
          // pastas arrastadas: inclui as imagens do primeiro nivel
          for (const n of (await readdir(raw)).sort((a, b) => a.localeCompare(b, 'pt', { numeric: true }))) {
            if (INPUT_EXTS.has(extname(n).toLowerCase())) files.push(join(raw, n))
          }
        } else if (INPUT_EXTS.has(extname(raw).toLowerCase())) files.push(raw)
        else rejected.push(`${basename(raw)}: formato não suportado`)
      } catch {
        rejected.push(`${basename(raw)}: arquivo não encontrado`)
      }
    }
    const known = new Set(this.items.map((i) => pathKey(i.path)))
    const fresh: Item[] = []
    for (const f of files) {
      if (known.has(pathKey(f))) continue
      if (this.items.length + fresh.length >= MAX_ITEMS) {
        rejected.push(`Limite de ${MAX_ITEMS} imagens na fila atingido`)
        break
      }
      known.add(pathKey(f))
      fresh.push(this.blankItem(resolve(f)))
    }
    this.items.push(...fresh)
    this.emitItems()
    for (const item of fresh) void this.probe(item)
    return { added: fresh.length, rejected }
  }

  private async probe(item: Item, attempt = 0): Promise<void> {
    const thumb = join(this.paths.thumbs, `${item.id}.png`)
    const preview = join(this.paths.previews, `${item.id}.png`)
    try {
      const info = await this.worker.request<{ width: number; height: number; format: string; sizeBytes: number; preview: string | null }>(
        'probe',
        { path: item.path, thumb, preview },
      )
      if (!this.find(item.id)) return
      const changes: Partial<Item> = {
        width: info.width,
        height: info.height,
        format: info.format,
        sizeBytes: info.sizeBytes,
        thumbUrl: fileUrl(thumb, item.addedAt),
        originalUrl: fileUrl(info.preview ?? item.path, item.addedAt),
      }
      if (item.status === 'probing') changes.status = 'idle'
      this.patch(item, changes)
      const needsNotice = this.settings.defaultModel === 'bria-rmbg' && !this.settings.briaAck
      if (this.settings.autoProcess && !needsNotice && item.status === 'idle') this.process([item.id])
      else this.warm()
    } catch (e) {
      if (!this.find(item.id)) return
      const msg = (e as Error).message
      // o processo reiniciou (cancelamento) no meio da leitura: tenta de novo
      if ((msg === 'cancelled' || msg.includes('terminou')) && attempt < 3) return this.probe(item, attempt + 1)
      if (item.status === 'probing' || item.status === 'queued') {
        this.queue = this.queue.filter((j) => j.itemId !== item.id)
        this.patch(item, { status: 'invalid', error: msg })
      }
    }
  }

  /** Carrega o modelo padrao assim que ha o que processar: o primeiro clique nao espera. */
  private warm() {
    const { defaultModel: model, device, warmUp, briaAck } = this.settings
    const key = `${model}|${device}`
    if (!warmUp || this.isBusy() || this.warmed || this.worker.status.loadedModel || (model === 'bria-rmbg' && !briaAck)) return
    this.warmed = key
    this.worker.warm(model, device)
  }

  // ---------------- fila ----------------
  process(ids: string[], opts?: { model?: string; options?: ProcessOptions }) {
    const model = isModelName(opts?.model) ? opts!.model! : this.settings.defaultModel
    const options = sanitizeOptions(opts?.options ?? this.settings.options)
    for (const id of ids) {
      const item = this.find(id)
      if (!item || ['invalid', 'queued', 'processing'].includes(item.status)) continue
      this.queue.push({ itemId: id, model, options })
      this.batchTotal++
      this.patch(item, { status: 'queued', model, error: null, stage: null })
    }
    void this.pump()
  }

  private async pump(): Promise<void> {
    if (this.current) return
    const next = this.queue.shift()
    if (this.batchTotal) this.emit('queue', { left: this.queue.length + (next ? 1 : 0), total: this.batchTotal })
    if (!next) {
      this.batchTotal = 0
      return
    }
    const item = this.find(next.itemId)
    if (!item) return this.pump()
    const stamp = `${item.id}-${Date.now()}`
    const job: Job = {
      ...next,
      jobId: randomUUID(),
      output: join(this.paths.results, `${stamp}.png`),
      thumb: join(this.paths.thumbs, `${stamp}-r.png`),
      submitted: false,
    }
    this.current = job
    this.patch(item, { status: 'processing', stage: 'loading', model: job.model })
    try {
      await this.worker.whenReady()
      if (this.current !== job) return // cancelado enquanto esperava
      job.submitted = true
      await this.worker.submitJob({
        jobId: job.jobId,
        input: item.path,
        output: job.output,
        thumb: job.thumb,
        model: job.model,
        options: job.options,
        device: this.settings.device,
      })
    } catch (e) {
      if (this.current !== job) return
      this.current = null
      this.patch(item, { status: 'error', stage: null, error: (e as Error).message })
      void this.pump()
    }
  }

  private async onJob(e: JobEvent) {
    const job = this.current
    if (!job || e.jobId !== job.jobId) return
    const item = this.find(job.itemId)
    if (e.type === 'progress') {
      if (item) this.patch(item, { stage: e.stage as Item['stage'] })
      return
    }
    this.current = null
    if (item) {
      if (e.type === 'error') {
        this.patch(item, { status: 'error', stage: null, error: e.error })
      } else {
        await this.finishItem(item, job, e as any)
      }
    }
    void this.pump()
  }

  private async finishItem(item: Item, job: Job, e: any) {
    const stamp = Date.now()
    const version: Version = {
      id: randomUUID(),
      path: job.output,
      thumbPath: job.thumb,
      thumbUrl: fileUrl(job.thumb, stamp),
      model: job.model,
      width: e.width,
      height: e.height,
      timeMs: e.totalMs,
      inferMs: e.inferMs,
      device: e.device,
      kind: e.hasAlpha ? 'cutout' : 'mask',
    }
    const versions = [...item.versions, version]
    const dropped = versions.splice(0, Math.max(0, versions.length - MAX_VERSIONS))
    this.touch(item)
    this.patch(item, {
      versions,
      versionId: version.id,
      kind: version.kind,
      status: 'done',
      stage: null,
      error: null,
      resultPath: job.output,
      resultUrl: fileUrl(job.output, stamp),
      resultThumbUrl: fileUrl(job.thumb, stamp),
      resultModel: job.model,
      resultWidth: e.width,
      resultHeight: e.height,
      timeMs: e.totalMs,
      inferMs: e.inferMs,
      device: e.device,
      savedPath: null,
    })
    for (const v of dropped) {
      if (this.isCache(v.path) && !this.history.some((h) => h.resultPath === v.path)) rmSync(v.path, { force: true })
    }
    this.requestPreview(item.id, 'thumb')

    const s = this.stats[job.model]
    // a media so vale para execucoes no mesmo dispositivo
    const same = s && s.device === e.device
    this.stats[job.model] = {
      runs: same ? s.runs + 1 : 1,
      avgMs: same ? Math.round((s.avgMs * s.runs + e.inferMs) / (s.runs + 1)) : e.inferMs,
      device: e.device,
    }
    writeJson(this.paths.stats, this.stats)
    this.emit('stats', this.stats)

    await this.recordHistory(item, job.thumb)

    if (this.settings.autoSave) {
      // um por vez, mas sem segurar o modelo: a proxima imagem ja comeca
      this.savesPending++
      this.saving = this.saving.then(async () => {
        try {
          await this.writeResult(item, uniquePath(this.saveDir(item), this.outputBase(item), this.settings.exportFormat), false)
        } catch (err) {
          this.toast('error', `Não foi possível salvar automaticamente ${item.name}: ${(err as Error).message}`)
        } finally {
          this.savesPending--
        }
      })
    }
  }

  // ---------------- versoes e acabamento ----------------
  private touch(item: Item) {
    this.revs.set(item.id, (this.revs.get(item.id) ?? 0) + 1)
  }

  allowBackground(path: string) {
    this.backgrounds.add(pathKey(path))
  }

  private cleanFinish(f: unknown): Finish {
    const clean = sanitizeFinish(f)
    const image = clean.background.image
    if (image && !this.backgrounds.has(pathKey(image))) {
      clean.background.image = null
      if (clean.background.type === 'image') clean.background.type = 'none'
    }
    return clean
  }

  /** o que de fato se aplica: mascaras e arquivos ja finalizados saem como estao */
  private edits(item: Item) {
    const finish = item.kind === 'cutout' ? item.finish : DEFAULT_FINISH
    const strokes = isEditable(item) ? item.strokes : []
    return { finish, strokes, plain: isPlainFinish(finish) && !strokes.length }
  }

  setFinish(id: string, finish: unknown) {
    const item = this.find(id)
    if (!item) return
    const next = this.cleanFinish(finish)
    if (JSON.stringify(next) === JSON.stringify(item.finish)) return
    this.touch(item)
    this.patch(item, { finish: next, savedPath: null })
    this.requestPreview(id, 'screen')
  }

  setStrokes(id: string, strokes: unknown) {
    const item = this.find(id)
    if (!item || !isEditable(item)) return
    this.touch(item)
    this.patch(item, { strokes: sanitizeStrokes(strokes), savedPath: null })
    this.requestPreview(id, 'screen')
  }

  applyFinishToAll(id: string): number {
    const from = this.find(id)
    if (!from) return 0
    const others = this.items.filter((i) => i !== from && i.kind !== 'flat')
    for (const item of others) {
      if (JSON.stringify(item.finish) === JSON.stringify(from.finish)) continue // continua salva
      this.touch(item)
      this.patch(item, { finish: structuredClone(from.finish), savedPath: null })
      this.requestPreview(item.id, 'thumb')
    }
    this.setSettings({ finish: structuredClone(from.finish) })
    return others.length
  }

  useVersion(id: string, versionId: string) {
    const item = this.find(id)
    const v = item?.versions.find((x) => x.id === versionId)
    if (!item || !v || (item.versionId === v.id && item.status === 'done') || ['queued', 'processing'].includes(item.status)) return
    if (!existsSync(v.path)) return this.toast('error', 'Essa versão não está mais disponível.')
    this.touch(item)
    this.patch(item, {
      status: 'done',
      error: null,
      versionId: v.id,
      kind: v.kind,
      model: v.model,
      resultPath: v.path,
      resultUrl: fileUrl(v.path, v.id),
      resultThumbUrl: v.thumbUrl,
      resultModel: v.model,
      resultWidth: v.width,
      resultHeight: v.height,
      timeMs: v.timeMs,
      inferMs: v.inferMs,
      device: v.device,
      savedPath: null,
    })
    this.requestPreview(id, 'screen')
    void this.recordHistory(item, v.thumbPath)
  }

  /** Pede a previa com acabamento. Pedidos repetidos se juntam num so. */
  requestPreview(id: string, level: PreviewLevel) {
    const item = this.find(id)
    if (!item || item.status !== 'done' || !item.resultPath || !LEVELS.includes(level)) return
    if (this.edits(item).plain) {
      this.wanted.delete(id)
      this.clearPreview(item)
      return
    }
    const before = this.wanted.get(id)
    this.wanted.delete(id)
    this.wanted.set(id, before && LEVELS.indexOf(before) > LEVELS.indexOf(level) ? before : level)
    if (!item.rendering) this.patch(item, { rendering: true })
    void this.pumpPreviews()
  }

  private clearPreview(item: Item) {
    this.swapPreviewFile(item.id, null)
    if (!item.finalUrl && !item.rendering && !item.renderError) return
    const v = item.versions.find((x) => x.id === item.versionId)
    this.patch(item, {
      finalUrl: null,
      finalWidth: null,
      finalHeight: null,
      finalLevel: null,
      rendering: false,
      renderError: null,
      ...(v ? { resultThumbUrl: v.thumbUrl } : {}),
    })
  }

  private swapPreviewFile(id: string, next: string | null) {
    const old = this.previewFiles.get(id)
    if (next) this.previewFiles.set(id, next)
    else this.previewFiles.delete(id)
    // a interface pode ainda estar lendo a anterior
    if (old) setTimeout(() => rmSync(old, { force: true }), 4000).unref()
  }

  private async pumpPreviews() {
    if (this.rendering) return
    this.rendering = true
    try {
      for (;;) {
        const last = [...this.wanted].at(-1)
        if (!last) return
        const [id, level] = last
        this.wanted.delete(id)
        const item = this.find(id)
        if (item) await this.renderPreview(item, level)
      }
    } finally {
      this.rendering = false
    }
  }

  private async renderPreview(item: Item, level: PreviewLevel) {
    const file = join(this.paths.previews, `${item.id}-f${++this.seq}.png`)
    const thumb = join(this.paths.thumbs, `${item.id}-f.png`)
    const source = item.resultPath
    try {
      const size = await this.render(item, { output: file, thumb, maxSide: LEVEL_SIDE[level], format: 'png' })
      if (!this.find(item.id) || item.resultPath !== source || this.edits(item).plain) {
        rmSync(file, { force: true })
        if (this.find(item.id) && this.edits(item).plain) this.clearPreview(item)
        return
      }
      this.swapPreviewFile(item.id, file)
      this.patch(item, {
        finalUrl: fileUrl(file, this.seq),
        finalWidth: size.width,
        finalHeight: size.height,
        finalLevel: level,
        resultThumbUrl: fileUrl(thumb, this.seq),
        rendering: this.wanted.has(item.id),
        renderError: null,
      })
    } catch (e) {
      if (this.find(item.id)) this.patch(item, { rendering: this.wanted.has(item.id), renderError: (e as Error).message })
    }
  }

  private async render(
    item: Item,
    out: { output: string; format: ExportFormat; maxSide?: number; thumb?: string },
  ): Promise<{ width: number; height: number }> {
    const { finish, strokes } = this.edits(item)
    const job = { input: item.path, source: item.resultPath, finish, strokes, quality: this.settings.exportQuality, ...out }
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.worker.request('render', job)
      } catch (e) {
        // cancelar uma imagem reinicia o processo inteiro: repete o que ia junto
        const msg = (e as Error).message
        if (attempt >= 3 || !(msg === 'cancelled' || msg.includes('terminou') || msg.includes('não está rodando'))) throw e
      }
    }
  }

  /** Gera o resultado final num arquivo temporario (ou devolve o recorte, se nada muda). */
  async finalFile(item: Item, format: ExportFormat): Promise<{ path: string; temporary: boolean; width: number | null; height: number | null }> {
    if (!item.resultPath || !existsSync(item.resultPath)) throw new Error('O resultado não está mais disponível. Processe novamente.')
    if (this.edits(item).plain && format === 'png' && formatOf(item.resultPath) === 'png') {
      return { path: item.resultPath, temporary: false, width: item.resultWidth, height: item.resultHeight }
    }
    const path = join(this.paths.results, `export-${randomUUID()}.${format}`)
    const size = await this.render(item, { output: path, format })
    return { path, temporary: true, ...size }
  }

  private onWorkerExit(intentional: boolean) {
    this.warmed = null
    const job = this.current
    if (!job || !job.submitted) return
    this.current = null
    const item = this.find(job.itemId)
    if (item) {
      this.patch(
        item,
        intentional
          ? { status: 'cancelled', stage: null }
          : { status: 'error', stage: null, error: 'O processo do rembg caiu durante esta imagem (possível falta de memória). Tente um modelo mais leve.' },
      )
    }
    void this.pump()
  }

  cancel(ids: string[] | 'all') {
    const match = (id: string) => ids === 'all' || ids.includes(id)
    const dropped = this.queue.filter((j) => match(j.itemId))
    this.queue = this.queue.filter((j) => !match(j.itemId))
    for (const j of dropped) {
      const item = this.find(j.itemId)
      if (item) this.patch(item, { status: 'cancelled', stage: null })
    }
    const job = this.current
    if (job && match(job.itemId)) {
      this.current = null
      const item = this.find(job.itemId)
      if (item) this.patch(item, { status: 'cancelled', stage: null })
      // a inferencia nao pode ser interrompida por dentro: reinicia o processo
      if (job.submitted) this.worker.abortCurrent()
      void this.pump()
    }
  }

  removeItems(ids: string[]) {
    this.cancel(ids)
    this.items = this.items.filter((i) => !ids.includes(i.id))
    for (const id of ids) {
      this.wanted.delete(id)
      this.revs.delete(id)
      this.swapPreviewFile(id, null)
    }
    this.emitItems()
  }

  isBusy() {
    return !!this.current || this.queue.length > 0 || this.savesPending > 0
  }

  unsavedResults() {
    return this.items.filter((i) => i.status === 'done' && !i.savedPath).length
  }

  // ---------------- exportacao ----------------
  saveDir(item: Item) {
    return this.settings.outputDir ?? (item.pasted ? this.picturesDir : dirname(item.path))
  }

  outputBase(item: Item): string {
    if (item.outputName) return sanitizeName(item.outputName)
    const index = this.items.indexOf(item) + 1
    return buildName(this.settings.namePattern, item.name, item.resultModel ?? '', index)
  }

  renameItem(id: string, name: string) {
    const item = this.find(id)
    if (item) this.patch(item, { outputName: name.trim() ? sanitizeName(name) : null })
  }

  /** Protege os originais: nunca gravamos por cima de uma imagem de entrada. */
  isOriginal(target: string) {
    const key = pathKey(target)
    return this.items.some((i) => pathKey(i.path) === key) || this.history.some((h) => pathKey(h.originalPath) === key)
  }

  async writeResult(item: Item, target: string, overwrite: boolean) {
    if (this.isOriginal(target)) throw new Error('Esse caminho é uma imagem original. Escolha outro nome.')
    if (this.backgrounds.has(pathKey(target))) throw new Error('Esse caminho é a imagem de fundo escolhida. Escolha outro nome.')
    const format = formatOf(target) ?? 'png'
    const rev = this.revs.get(item.id)
    const historyId = item.historyId
    // um arquivo com acabamento, ou sem transparencia, nao volta a ser um recorte editavel
    const kind = item.kind === 'cutout' && (!this.edits(item).plain || format === 'jpg') ? 'flat' : item.kind
    const file = await this.finalFile(item, format)
    try {
      mkdirSync(dirname(target), { recursive: true })
      if (pathKey(target) !== pathKey(file.path)) await this.detachSource(target)
      if (pathKey(target) !== pathKey(file.path)) await copyFile(file.path, target, overwrite ? 0 : constants.COPYFILE_EXCL)
    } finally {
      if (file.temporary) rmSync(file.path, { force: true })
    }
    // editada enquanto salvava: o arquivo existe, mas nao e o estado atual
    if (this.revs.get(item.id) === rev) this.patch(item, { savedPath: target })
    // outros registros do mesmo arquivo passam a descrever o conteudo novo
    const entries = this.history.filter((x) => x.id === historyId || (x.savedPath && pathKey(x.savedPath) === pathKey(target)))
    for (const h of entries) Object.assign(h, { savedPath: target, resultPath: target, width: file.width, height: file.height, kind: kind ?? undefined })
    if (entries.length) this.saveHistory()
  }

  /** Um recorte reaberto de Recentes usa o proprio arquivo salvo como fonte. Antes de
   *  gravar por cima dele, guarda uma copia: senao o acabamento entraria duas vezes. */
  private async detachSource(target: string) {
    const key = pathKey(target)
    for (const item of this.items) {
      const versions = item.versions.filter((v) => pathKey(v.path) === key)
      if (!versions.length || !existsSync(target)) continue
      const copy = join(this.paths.results, `${item.id}-fonte-${++this.seq}${extname(target)}`)
      await copyFile(target, copy)
      const active = versions.some((v) => v.id === item.versionId)
      this.patch(item, {
        versions: item.versions.map((v) => (versions.includes(v) ? { ...v, path: copy } : v)),
        ...(active ? { resultPath: copy, resultUrl: fileUrl(copy, this.seq) } : {}),
      })
    }
  }

  async saveMany(ids: string[], dir: string, policy?: ConflictPolicy): Promise<SaveManyResult> {
    const out: SaveManyResult = { saved: [], skipped: [], failed: [], dir }
    const ext = this.settings.exportFormat
    const list = ids.map((id) => this.find(id)).filter((i): i is Item => !!i && i.status === 'done')
    if (!policy) {
      const conflicts = list.map((i) => `${this.outputBase(i)}.${ext}`).filter((n) => existsSync(join(dir, n)))
      if (conflicts.length) return { ...out, needsDecision: { conflicts, dir } }
    }
    const taken = new Set<string>() // nomes ja usados neste lote
    for (const item of list) {
      try {
        const base = this.outputBase(item)
        let target = join(dir, `${base}.${ext}`)
        const exists = existsSync(target)
        if (policy === 'skip' && exists && !taken.has(pathKey(target))) {
          out.skipped.push(item.id)
          continue
        }
        const overwrite = policy === 'overwrite' && !taken.has(pathKey(target)) && !this.isOriginal(target)
        if (!overwrite) target = uniquePath(dir, base, ext, taken)
        await this.writeResult(item, target, overwrite)
        taken.add(pathKey(target))
        out.saved.push({ id: item.id, path: target })
      } catch (e) {
        out.failed.push({ id: item.id, error: (e as Error).message })
      }
    }
    return out
  }

  // ---------------- historico ----------------
  private async recordHistory(item: Item, resultThumb: string) {
    const prev = this.history.find((h) => h.id === item.historyId)
    // se a execucao anterior nunca foi salva, ela e substituida
    if (prev && !prev.savedPath) this.history = this.history.filter((h) => h !== prev)
    const id = randomUUID()
    const thumb = join(this.paths.historyThumbs, `${id}.png`)
    let thumbUrl: string | null = null
    try {
      await copyFile(resultThumb, thumb)
      thumbUrl = fileUrl(thumb, 1)
    } catch {}
    this.history.unshift({
      id,
      name: item.name,
      originalPath: item.path,
      resultPath: item.resultPath,
      savedPath: null,
      model: item.resultModel!,
      date: Date.now(),
      thumbUrl,
      width: item.resultWidth,
      height: item.resultHeight,
      device: item.device,
      timeMs: item.timeMs,
      kind: item.kind ?? undefined,
    })
    this.history = this.history.slice(0, MAX_HISTORY)
    item.historyId = id
    this.pruneHistoryThumbs()
    this.saveHistory()
  }

  private pruneHistoryThumbs() {
    const keep = new Set(this.history.map((h) => `${h.id}.png`))
    for (const f of readdirSync(this.paths.historyThumbs)) {
      if (!keep.has(f)) rmSync(join(this.paths.historyThumbs, f), { force: true })
    }
  }

  historyView(): HistoryEntry[] {
    const isFile = (p: string | null) => {
      try {
        return !!p && statSync(p).isFile()
      } catch {
        return false
      }
    }
    return this.history.map((h) => ({ ...h, originalExists: isFile(h.originalPath), resultExists: isFile(h.resultPath) }))
  }

  private saveHistory() {
    writeJson(this.paths.history, this.history)
    this.emit('history', this.historyView())
  }

  historyRemove(ids: string[]) {
    // remove so o registro e a miniatura; nenhum arquivo do usuario e apagado
    this.history = this.history.filter((h) => !ids.includes(h.id))
    this.pruneHistoryThumbs()
    this.saveHistory()
  }

  async historyOpen(id: string, reprocess: boolean): Promise<string | null> {
    const h = this.history.find((x) => x.id === id)
    if (!h) return null
    const hasOriginal = existsSync(h.originalPath)
    const hasResult = !!h.resultPath && existsSync(h.resultPath)
    if (reprocess ? !hasOriginal : !hasResult) {
      this.toast('error', reprocess ? 'A imagem original não está mais disponível.' : 'O resultado não está mais disponível.')
      return null
    }
    const source = hasOriginal ? h.originalPath : h.resultPath!
    let item = this.items.find((i) => pathKey(i.path) === pathKey(source))
    if (!item) {
      item = this.blankItem(source)
      item.name = h.name
      this.items.push(item)
      this.emitItems()
      const auto = this.settings.autoProcess
      this.settings.autoProcess = false // abrir um recente nao dispara processamento
      try {
        await this.probe(item)
      } finally {
        this.settings.autoProcess = auto
      }
    }
    if (!reprocess && item.status !== 'queued' && item.status !== 'processing') {
      // ainda na fila: mostra como esta, sem descartar pinceladas, acabamento e versoes
      if (item.historyId === h.id && item.status === 'done') return item.id
      const known = item.versions.find((v) => pathKey(v.path) === pathKey(h.resultPath!))
      if (known) {
        this.useVersion(item.id, known.id)
        return item.id
      }
    }
    if (!reprocess && hasResult && item.status !== 'queued' && item.status !== 'processing') {
      const kind = h.kind ?? (formatOf(h.resultPath!) === 'jpg' ? 'flat' : 'cutout')
      const thumbPath = join(this.paths.historyThumbs, `${h.id}.png`)
      const version: Version = {
        id: randomUUID(), path: h.resultPath!, thumbPath, thumbUrl: h.thumbUrl ?? fileUrl(thumbPath, 1), model: h.model, kind,
        width: h.width ?? 0, height: h.height ?? 0, timeMs: h.timeMs ?? 0, inferMs: h.timeMs ?? 0, device: h.device ?? 'cpu',
      }
      this.touch(item)
      this.clearPreview(item)
      this.patch(item, {
        status: 'done',
        kind,
        // o arquivo salvo ja esta pronto: nada e aplicado por cima dele de novo
        finish: structuredClone(DEFAULT_FINISH),
        strokes: [],
        versions: [version],
        versionId: version.id,
        resultPath: h.resultPath,
        resultUrl: fileUrl(h.resultPath!, Date.now()),
        resultThumbUrl: h.thumbUrl,
        resultModel: h.model,
        model: h.model,
        resultWidth: h.width,
        resultHeight: h.height,
        timeMs: h.timeMs,
        device: h.device,
        savedPath: h.savedPath,
        historyId: h.id,
      })
    }
    return item.id
  }
}
