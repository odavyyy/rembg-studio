// Tipos compartilhados entre o processo principal (Electron) e a interface.

export type PreviewBg = 'checker' | 'black' | 'white' | 'gray'
export type PreviewMode = 'compare' | 'result' | 'original'
export type Theme = 'dark' | 'light' | 'system'
export type DevicePref = 'auto' | 'cpu'

export type ExportFormat = 'png' | 'webp' | 'jpg'

/** Pincelada em coordenadas da imagem original: pts = [x, y, x, y, ...] */
export interface Stroke {
  mode: 'erase' | 'restore'
  r: number
  hard: number
  pts: number[]
}

export type Ratio = 'free' | '1:1' | '4:5' | '3:4' | '2:3' | '9:16' | '5:4' | '4:3' | '3:2' | '16:9'
export type BackgroundType = 'none' | 'color' | 'gradient' | 'image' | 'blur'

/** Acabamento aplicado por cima do recorte. Nunca altera o recorte guardado. */
export interface Finish {
  /** pixels da imagem original */
  edge: { shift: number; feather: number }
  background: { type: BackgroundType; color: string; color2: string; angle: number; image: string | null; blur: number }
  /** opacidade em %; desfoque e posicao relativos ao tamanho do objeto */
  shadow: { opacity: number; blur: number; x: number; y: number; color: string }
  outline: { width: number; color: string }
  crop: { mode: 'original' | 'subject'; margin: number; ratio: Ratio }
  /** lado maior do arquivo final em pixels; 0 = tamanho natural */
  side: number
}

export const DEFAULT_FINISH: Finish = {
  edge: { shift: 0, feather: 0 },
  background: { type: 'none', color: '#ffffff', color2: '#c9d3e6', angle: 0, image: null, blur: 30 },
  shadow: { opacity: 0, blur: 25, x: 0, y: 15, color: '#000000' },
  outline: { width: 0, color: '#ffffff' },
  crop: { mode: 'original', margin: 0, ratio: 'free' },
  side: 0,
}

/** true quando o acabamento muda o tamanho ou o enquadramento */
export const reframes = (f: Finish) => f.crop.mode !== 'original' || f.crop.margin > 0 || f.crop.ratio !== 'free'

export const isPlainFinish = (f: Finish) =>
  !f.edge.shift && !f.edge.feather && f.background.type === 'none' && !f.shadow.opacity && !f.outline.width && !f.side && !reframes(f)

/** cutout: recorte editavel; mask: so a mascara; flat: arquivo ja finalizado */
export type ResultKind = 'cutout' | 'mask' | 'flat'

export interface Version {
  id: string
  path: string
  thumbPath: string
  thumbUrl: string
  model: string
  width: number
  height: number
  timeMs: number
  inferMs: number
  device: 'gpu' | 'cpu'
  kind: ResultKind
}

/** nitidez da previa do acabamento */
export type PreviewLevel = 'thumb' | 'screen' | 'full'

export interface ProcessOptions {
  alphaMatting: boolean
  fgThreshold: number
  bgThreshold: number
  erodeSize: number
  postProcessMask: boolean
  decontaminate: boolean
  onlyMask: boolean
  vitmatte: boolean
  vitmatteModel: 'small-distinctions-646' | 'base-distinctions-646'
}

export const DEFAULT_OPTIONS: ProcessOptions = {
  alphaMatting: false,
  fgThreshold: 240,
  bgThreshold: 10,
  erodeSize: 10,
  postProcessMask: false,
  decontaminate: true,
  onlyMask: false,
  vitmatte: false,
  vitmatteModel: 'small-distinctions-646',
}

export interface Settings {
  defaultModel: string
  outputDir: string | null
  autoProcess: boolean
  autoSave: boolean
  namePattern: string
  device: DevicePref
  options: ProcessOptions
  previewBg: PreviewBg
  previewMode: PreviewMode
  theme: Theme
  pythonPath: string | null
  /** o usuario leu o aviso de licenca do modelo BRIA */
  briaAck: boolean
  /** acabamento das proximas imagens */
  finish: Finish
  exportFormat: ExportFormat
  exportQuality: number
  /** carregar o modelo assim que uma imagem entra */
  warmUp: boolean
}

export const DEFAULT_SETTINGS: Settings = {
  defaultModel: 'isnet-general-use',
  outputDir: null,
  autoProcess: false,
  autoSave: false,
  namePattern: '{nome}_sem_fundo',
  device: 'auto',
  options: DEFAULT_OPTIONS,
  previewBg: 'checker',
  previewMode: 'compare',
  theme: 'dark',
  pythonPath: null,
  briaAck: false,
  finish: DEFAULT_FINISH,
  exportFormat: 'png',
  exportQuality: 92,
  warmUp: true,
}

export type ItemStatus =
  | 'probing'
  | 'invalid'
  | 'idle'
  | 'queued'
  | 'processing'
  | 'done'
  | 'error'
  | 'cancelled'

export type Stage = 'downloading' | 'loading' | 'refining' | 'inferring' | 'saving' | null

export interface Item {
  id: string
  path: string
  name: string
  ext: string
  sizeBytes: number | null
  width: number | null
  height: number | null
  format: string | null
  thumbUrl: string | null
  originalUrl: string | null
  status: ItemStatus
  stage: Stage
  error: string | null
  /** modelo pedido para a proxima execucao (ou usado na ultima) */
  model: string | null
  resultUrl: string | null
  resultThumbUrl: string | null
  resultPath: string | null
  resultModel: string | null
  resultWidth: number | null
  resultHeight: number | null
  timeMs: number | null
  inferMs: number | null
  device: 'gpu' | 'cpu' | null
  savedPath: string | null
  /** nome escolhido pelo usuario (sem .png); null = usar o padrao */
  outputName: string | null
  addedAt: number
  historyId: string | null
  kind: ResultKind | null
  finish: Finish
  strokes: Stroke[]
  /** previa com acabamento; null = o recorte puro e o resultado final */
  finalUrl: string | null
  finalWidth: number | null
  finalHeight: number | null
  finalLevel: PreviewLevel | null
  rendering: boolean
  renderError: string | null
  versions: Version[]
  versionId: string | null
  /** veio da area de transferencia: o "original" e temporario */
  pasted: boolean
}

export const isEditable = (i: Item) =>
  i.status === 'done' && i.kind === 'cutout' && i.resultWidth === i.width && i.resultHeight === i.height

export interface HistoryEntry {
  id: string
  name: string
  originalPath: string
  resultPath: string | null
  savedPath: string | null
  model: string
  date: number
  thumbUrl: string | null
  width: number | null
  height: number | null
  device: 'gpu' | 'cpu' | null
  timeMs: number | null
  kind?: ResultKind
  originalExists?: boolean
  resultExists?: boolean
}

export interface ModelFile {
  name: string
  downloaded: boolean
  path: string | null
  sizeBytes: number | null
}

export interface EnvInfo {
  python: string
  pythonExecutable: string
  prefix: string
  rembgVersion: string | null
  onnxruntimeVersion: string
  onnxruntimeGpu: boolean
  availableProviders: string[]
  ortDevice: string
  /** pastas de DLLs do CUDA (pacotes nvidia-* do pip) encontradas no ambiente */
  cudaDllDirs: number
  modelsDir: string
  models: ModelFile[]
  vitmatte: { variant: string; downloaded: boolean }[]
}

export interface GpuInfo {
  available: boolean
  name: string | null
  memoryUsedMb: number | null
  memoryTotalMb: number | null
  driver: string | null
  error?: string
}

export interface GpuTest {
  model: string
  providers: string[]
  device: 'gpu' | 'cpu'
  inferMs: number
}

export type WorkerState = 'starting' | 'ready' | 'busy' | 'restarting' | 'error' | 'stopped'

export interface WorkerStatus {
  state: WorkerState
  pythonPath: string | null
  error: string | null
  loadedModel: string | null
  loadedDevice: 'gpu' | 'cpu' | null
}

export interface ModelStats {
  [model: string]: { runs: number; avgMs: number; device: 'gpu' | 'cpu' | null }
}

export interface InitialState {
  settings: Settings
  items: Item[]
  history: HistoryEntry[]
  worker: WorkerStatus
  stats: ModelStats
  platform: string
  version: string
}

export type ConflictPolicy = 'overwrite' | 'rename' | 'skip'

export interface SaveManyResult {
  needsDecision?: { conflicts: string[]; dir: string }
  saved: { id: string; path: string }[]
  skipped: string[]
  failed: { id: string; error: string }[]
  dir?: string
}

export interface Toast {
  kind: 'info' | 'success' | 'error'
  text: string
}

export type UpdateStatus =
  | 'idle'
  | 'checking'
  | 'up-to-date'
  | 'no-release'
  | 'available'
  | 'downloading'
  | 'verifying'
  | 'ready'
  | 'installing'
  | 'saved'
  | 'cancelled'
  | 'download-error'
  | 'error'

export interface UpdateState {
  status: UpdateStatus
  currentVersion: string
  installType: 'portable' | 'installed' | 'zip' | 'dev'
  /** servidor de teste local ativo (somente em testes) */
  testServer: boolean
  latestVersion: string | null
  notes: string | null
  publishedAt: string | null
  assetName: string | null
  size: number | null
  received: number
  bytesPerSecond: number
  signature: 'matches' | 'unsigned-build' | null
  message: string | null
  checkedAt: number | null
}

export type DocId = 'privacy' | 'terms' | 'models' | 'signing' | 'license' | 'third-party'
export type LinkId = 'repository' | 'releases' | 'issues' | 'bria-license'

export interface Api {
  getInitialState(): Promise<InitialState>
  setSettings(patch: Partial<Settings>): Promise<Settings>
  pathForFile(file: File): string
  addPaths(paths: string[]): Promise<{ added: number; rejected: string[] }>
  addFromDialog(): Promise<{ added: number; rejected: string[] }>
  removeItems(ids: string[]): Promise<void>
  clearItems(): Promise<void>
  process(ids: string[], opts?: { model?: string; options?: ProcessOptions }): Promise<boolean>
  cancel(ids: string[] | 'all'): Promise<void>
  setFinish(id: string, finish: Finish): Promise<void>
  setStrokes(id: string, strokes: Stroke[]): Promise<void>
  /** copia o acabamento desta imagem (sem as pinceladas) para as outras */
  applyFinishToAll(id: string): Promise<number>
  requestPreview(id: string, level: PreviewLevel): Promise<void>
  useVersion(id: string, versionId: string): Promise<void>
  chooseBackground(): Promise<string | null>
  copyResult(id: string): Promise<boolean>
  pasteImage(): Promise<{ added: number; rejected: string[] }>
  saveOne(id: string): Promise<string | null>
  saveMany(ids: string[], opts: { dir?: string; policy?: ConflictPolicy; askDir?: boolean }): Promise<SaveManyResult>
  chooseFolder(current?: string | null): Promise<string | null>
  choosePython(): Promise<string | null>
  reveal(path: string): Promise<void>
  openPath(path: string): Promise<void>
  historyRemove(ids: string[]): Promise<void>
  historyClear(): Promise<void>
  historyOpen(id: string, reprocess: boolean): Promise<string | null>
  getEnv(refresh?: boolean): Promise<EnvInfo | null>
  gpuInfo(): Promise<GpuInfo>
  gpuTest(model?: string): Promise<GpuTest>
  downloadModel(name: string): Promise<EnvInfo | null>
  restartWorker(): Promise<void>
  updateState(): Promise<UpdateState>
  updateCheck(): Promise<UpdateState>
  updateDownload(): Promise<UpdateState>
  updateCancel(): Promise<void>
  updateInstall(): Promise<UpdateState>
  readDoc(id: DocId): Promise<string>
  openLink(id: LinkId): Promise<void>
  onUpdate(cb: (s: UpdateState) => void): () => void
  namePreview(pattern: string): Promise<string>
  renameItem(id: string, name: string): Promise<void>
  onItems(cb: (items: Item[]) => void): () => void
  onItemPatch(cb: (item: Item) => void): () => void
  onHistory(cb: (h: HistoryEntry[]) => void): () => void
  onWorker(cb: (w: WorkerStatus) => void): () => void
  onStats(cb: (s: ModelStats) => void): () => void
  onToast(cb: (t: Toast) => void): () => void
  onSettings(cb: (s: Settings) => void): () => void
}
