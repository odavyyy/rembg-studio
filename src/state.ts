import { create } from 'zustand'
import type {
  Api,
  ConflictPolicy,
  EnvInfo,
  Finish,
  GpuInfo,
  HistoryEntry,
  InitialState,
  Item,
  ModelStats,
  ProcessOptions,
  Settings,
  Stroke,
  Toast,
  UpdateState,
  WorkerStatus,
} from '../shared/types'
import { DEFAULT_SETTINGS, isEditable } from '../shared/types'

declare global {
  interface Window {
    api: Api
  }
}

export type Tab = 'cut' | 'retouch' | 'finish'
export type Page = 'workspace' | 'batch' | 'recents' | 'models' | 'settings' | 'about'

interface Conflict {
  ids: string[]
  dir: string
  names: string[]
}

interface State {
  ready: boolean
  page: Page
  settings: Settings
  items: Item[]
  history: HistoryEntry[]
  worker: WorkerStatus
  stats: ModelStats
  env: EnvInfo | null
  envLoading: boolean
  gpu: GpuInfo | null
  version: string
  currentId: string | null
  checked: string[]
  /** ids do lote em andamento, para a barra de progresso */
  run: string[]
  /** modelo e opcoes em uso nesta sessao (comecam nos padroes das configuracoes) */
  model: string
  options: ProcessOptions
  toasts: (Toast & { id: number })[]
  conflict: Conflict | null
  update: UpdateState | null
  tab: Tab
  /** size: 1 a 100, relativo a imagem */
  brush: { mode: Stroke['mode']; size: number; hard: number }
  /** pinceladas desfeitas, por imagem */
  redo: Record<string, Stroke[]>
}

export const useStore = create<State>(() => ({
  ready: false,
  page: 'workspace',
  settings: DEFAULT_SETTINGS,
  items: [],
  history: [],
  worker: { state: 'starting', pythonPath: null, error: null, loadedModel: null, loadedDevice: null },
  stats: {},
  env: null,
  envLoading: false,
  gpu: null,
  version: '',
  currentId: null,
  checked: [],
  run: [],
  model: DEFAULT_SETTINGS.defaultModel,
  options: DEFAULT_SETTINGS.options,
  toasts: [],
  conflict: null,
  update: null,
  tab: 'cut',
  brush: { mode: 'erase', size: 30, hard: 0.7 },
  redo: {},
}))

const set = useStore.setState
const get = useStore.getState
export const api = () => window.api

let toastSeq = 0
export function toast(kind: Toast['kind'], text: string) {
  const id = ++toastSeq
  set((s) => ({ toasts: [...s.toasts.slice(-3), { id, kind, text }] }))
  setTimeout(() => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })), kind === 'error' ? 7000 : 4000)
}

export const errorText = (e: unknown) => (e as Error).message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')

function withItems(items: Item[]) {
  const ids = new Set(items.map((i) => i.id))
  const { currentId, checked, run } = get()
  set({
    items,
    currentId: currentId && ids.has(currentId) ? currentId : (items[0]?.id ?? null),
    checked: checked.filter((i) => ids.has(i)),
    run: run.filter((i) => ids.has(i)),
  })
}

export async function refreshEnv(force = false) {
  set({ envLoading: true })
  const [env, gpu] = await Promise.all([api().getEnv(force), api().gpuInfo()])
  set({ env, gpu, envLoading: false })
}

let initialized = false
export async function init() {
  if (initialized) return
  initialized = true
  const a = api()
  a.onItems(withItems)
  a.onItemPatch((item) =>
    // enquanto uma edicao local nao foi confirmada, ela vale mais que o eco antigo
    set((s) => ({ items: s.items.map((i) => (i.id === item.id ? { ...item, ...unconfirmed.get(item.id)?.edit } : i)) })),
  )
  a.onHistory((history) => set({ history }))
  a.onStats((stats) => set({ stats }))
  a.onToast((t) => toast(t.kind, t.text))
  a.onSettings((settings) => set({ settings }))
  a.onUpdate((update) => set({ update }))
  void a.updateState().then((update) => set({ update }))
  a.onWorker((worker) => {
    const was = get().worker.state
    set({ worker })
    if (worker.state === 'ready' && was !== 'ready' && !get().env && !get().envLoading) void refreshEnv()
  })
  const s: InitialState = await a.getInitialState()
  set({
    ready: true,
    settings: s.settings,
    history: s.history,
    worker: s.worker,
    stats: s.stats,
    version: s.version,
    model: s.settings.defaultModel,
    options: s.settings.options,
  })
  withItems(s.items)
  void refreshEnv()
}

export async function saveSettings(patch: Partial<Settings>) {
  const before = get().settings
  const settings = await api().setSettings(patch)
  set({
    settings,
    ...(settings.defaultModel !== before.defaultModel ? { model: settings.defaultModel } : {}),
    ...(patch.options ? { options: settings.options } : {}),
  })
}

export function reportAdd(r: { added: number; rejected: string[] }) {
  if (r.rejected.length) toast('error', r.rejected.slice(0, 4).join('\n') + (r.rejected.length > 4 ? `\n…e mais ${r.rejected.length - 4}` : ''))
}

export async function addFromDialog() {
  const before = new Set(get().items.map((i) => i.id))
  const r = await api().addFromDialog()
  reportAdd(r)
  focusNew(before, r.added)
}

export async function addFiles(files: File[]) {
  const paths = files.map((f) => api().pathForFile(f)).filter(Boolean)
  if (!paths.length) return
  const before = new Set(get().items.map((i) => i.id))
  const r = await api().addPaths(paths)
  reportAdd(r)
  focusNew(before, r.added)
}

function focusNew(before: Set<string>, added: number) {
  if (!added) return
  const first = get().items.find((i) => !before.has(i.id))
  if (first) set({ currentId: first.id })
  if (added > 1) set({ page: 'batch' })
  else if (get().page !== 'batch') set({ page: 'workspace' })
}

/** Imagem colada (captura de tela, navegador, editor). */
export async function pasteImage() {
  const before = new Set(get().items.map((i) => i.id))
  try {
    const r = await api().pasteImage()
    if (!r.added) return toast('info', 'Não há imagem na área de transferência.')
    reportAdd(r)
    focusNew(before, r.added)
  } catch (e) {
    toast('error', errorText(e))
  }
}

export async function copyResult(id: string) {
  try {
    if (await api().copyResult(id)) toast('success', 'Imagem copiada. Cole onde quiser.')
  } catch (e) {
    toast('error', errorText(e))
  }
}

// ---------------- edicoes (resposta imediata na tela, confirmada pelo processo principal) ----------------
type Edit = Partial<Pick<Item, 'finish' | 'strokes'>>
const unconfirmed = new Map<string, { edit: Edit; seq: number }>()
let editSeq = 0

async function editItem(id: string, edit: Edit, send: () => Promise<void>) {
  const item = get().items.find((i) => i.id === id)
  if (edit.finish && JSON.stringify(edit.finish) === JSON.stringify(item?.finish)) return
  const seq = ++editSeq
  unconfirmed.set(id, { edit: { ...unconfirmed.get(id)?.edit, ...edit }, seq })
  set((s) => ({ items: s.items.map((i) => (i.id === id ? { ...i, ...edit, savedPath: null } : i)) }))
  try {
    await send()
  } finally {
    if (unconfirmed.get(id)?.seq === seq) unconfirmed.delete(id)
  }
}

export const setFinish = (id: string, finish: Finish) => editItem(id, { finish }, () => api().setFinish(id, finish))

const setStrokes = (id: string, strokes: Stroke[], redo: Stroke[]) => {
  set((s) => ({ redo: { ...s.redo, [id]: redo } }))
  return editItem(id, { strokes }, () => api().setStrokes(id, strokes))
}
const current = (id: string) => get().items.find((i) => i.id === id)

export function commitStroke(id: string, stroke: Stroke) {
  const item = current(id)
  if (item && stroke.pts.length) void setStrokes(id, [...item.strokes, stroke], [])
}
export function undo(id: string) {
  const item = current(id)
  if (item?.strokes.length) void setStrokes(id, item.strokes.slice(0, -1), [...(get().redo[id] ?? []), item.strokes.at(-1)!])
}
export function redo(id: string) {
  const item = current(id)
  const stack = get().redo[id] ?? []
  if (item && stack.length) void setStrokes(id, [...item.strokes, stack.at(-1)!], stack.slice(0, -1))
}
/** tudo volta com Refazer */
export function clearStrokes(id: string) {
  const item = current(id)
  if (item?.strokes.length) void setStrokes(id, [], [...item.strokes].reverse())
}

export const setBrush = (patch: Partial<State['brush']>) => set((s) => ({ brush: { ...s.brush, ...patch } }))
/** raio em pixels da imagem; a curva da mais precisao aos pinceis pequenos */
export const brushRadius = (size: number, w: number, h: number) => Math.max(1, Math.max(w, h) * 0.15 * (size / 100) ** 2)

export const brushing = (s: State, item: Item | undefined) => s.tab === 'retouch' && s.page === 'workspace' && !!item && isEditable(item)

/** imagem anterior ou seguinte na fila */
export function step(delta: number) {
  const { items, currentId } = get()
  const next = items[items.findIndex((i) => i.id === currentId) + delta]
  if (next) set({ currentId: next.id })
}

export const isBusy = (i: Item) => i.status === 'queued' || i.status === 'processing'
export const canProcess = (i: Item) => !isBusy(i) && i.status !== 'invalid'

export async function processIds(ids: string[]) {
  const { items, model, options, run } = get()
  const valid = items.filter((i) => ids.includes(i.id) && canProcess(i)).map((i) => i.id)
  if (!valid.length) return
  const active = items.some(isBusy)
  set({ run: active ? [...new Set([...run, ...valid])] : valid })
  // false: o aviso de licenca do modelo foi recusado e nada entrou na fila
  if (!(await api().process(valid, { model, options }))) set({ run })
}

/** pendentes; se nao houver, todas (reprocessar) */
export function processTargets(items: Item[]) {
  const pending = items.filter((i) => ['idle', 'probing', 'error', 'cancelled'].includes(i.status))
  return pending.length
    ? { ids: pending.map((i) => i.id), redo: false }
    : { ids: items.filter((i) => i.status === 'done').map((i) => i.id), redo: true }
}

export async function saveOne(id: string) {
  try {
    const p = await api().saveOne(id)
    if (p) toast('success', `Salvo em ${p}`)
  } catch (e) {
    toast('error', errorText(e))
  }
}

export async function saveMany(ids: string[], opts: { dir?: string; policy?: ConflictPolicy; askDir?: boolean } = {}) {
  try {
    const r = await api().saveMany(ids, opts)
    if (r.needsDecision) {
      set({ conflict: { ids, dir: r.needsDecision.dir, names: r.needsDecision.conflicts } })
      return
    }
    if (r.saved.length) toast('success', `${r.saved.length === 1 ? '1 imagem salva' : `${r.saved.length} imagens salvas`} em ${r.dir}`)
    if (r.skipped.length) toast('info', `${r.skipped.length} arquivo(s) existente(s) foram pulados`)
    if (r.failed.length) toast('error', `${r.failed.length} falha(s): ${r.failed[0].error}`)
  } catch (e) {
    toast('error', errorText(e))
  }
}

export const go = (page: Page) => set({ page })
