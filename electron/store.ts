// Persistencia local em JSON (configuracoes, historico e estatisticas).
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute } from 'node:path'
import { DEFAULT_FINISH, DEFAULT_OPTIONS, DEFAULT_SETTINGS, type Finish, type ProcessOptions, type Settings, type Stroke } from '../shared/types'

export function readJson<T>(path: string, fallback: T): T {
  if (!existsSync(path)) return fallback
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T
  } catch {
    // arquivo danificado: guarda para inspecao em vez de sobrescrever em silencio
    try {
      renameSync(path, `${path}.corrompido-${Date.now()}`)
    } catch {}
    return fallback
  }
}

export function writeJson(path: string, data: unknown) {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.tmp`
  writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8')
  renameSync(tmp, path)
}

const oneOf = <T extends string>(v: unknown, list: readonly T[], d: T): T => (list.includes(v as T) ? (v as T) : d)
const int = (v: unknown, lo: number, hi: number, d: number) =>
  typeof v === 'number' && Number.isFinite(v) ? Math.round(Math.min(hi, Math.max(lo, v))) : d
const bool = (v: unknown, d: boolean) => (typeof v === 'boolean' ? v : d)
export const isModelName = (v: unknown): v is string => typeof v === 'string' && /^[a-z0-9_-]{1,64}$/i.test(v)

export function sanitizeOptions(o: any): ProcessOptions {
  const d = DEFAULT_OPTIONS
  return {
    alphaMatting: bool(o?.alphaMatting, d.alphaMatting),
    fgThreshold: int(o?.fgThreshold, 0, 255, d.fgThreshold),
    bgThreshold: int(o?.bgThreshold, 0, 255, d.bgThreshold),
    erodeSize: int(o?.erodeSize, 0, 60, d.erodeSize),
    postProcessMask: bool(o?.postProcessMask, d.postProcessMask),
    decontaminate: bool(o?.decontaminate, d.decontaminate),
    onlyMask: bool(o?.onlyMask, d.onlyMask),
    vitmatte: bool(o?.vitmatte, d.vitmatte),
    vitmatteModel: oneOf(o?.vitmatteModel, ['small-distinctions-646', 'base-distinctions-646'] as const, d.vitmatteModel),
  }
}

const float = (v: unknown, lo: number, hi: number, d: number) =>
  typeof v === 'number' && Number.isFinite(v) ? Math.round(Math.min(hi, Math.max(lo, v)) * 100) / 100 : d
const color = (v: unknown, d: string) => (typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v) ? v.toLowerCase() : d)
const RATIOS = ['free', '1:1', '4:5', '3:4', '2:3', '9:16', '5:4', '4:3', '3:2', '16:9'] as const
export const EXPORT_FORMATS = ['png', 'webp', 'jpg'] as const

export function sanitizeFinish(f: any): Finish {
  const d = DEFAULT_FINISH
  const image = typeof f?.background?.image === 'string' && isAbsolute(f.background.image) ? f.background.image : null
  const type = oneOf(f?.background?.type, ['none', 'color', 'gradient', 'image', 'blur'] as const, 'none')
  return {
    edge: { shift: float(f?.edge?.shift, -10, 10, 0), feather: float(f?.edge?.feather, 0, 30, 0) },
    background: {
      type: type === 'image' && !image ? 'none' : type,
      color: color(f?.background?.color, d.background.color),
      color2: color(f?.background?.color2, d.background.color2),
      angle: int(f?.background?.angle, 0, 360, d.background.angle),
      image,
      blur: int(f?.background?.blur, 0, 100, d.background.blur),
    },
    shadow: {
      opacity: int(f?.shadow?.opacity, 0, 100, d.shadow.opacity),
      blur: int(f?.shadow?.blur, 0, 100, d.shadow.blur),
      x: int(f?.shadow?.x, -100, 100, d.shadow.x),
      y: int(f?.shadow?.y, -100, 100, d.shadow.y),
      color: color(f?.shadow?.color, d.shadow.color),
    },
    outline: { width: int(f?.outline?.width, 0, 100, d.outline.width), color: color(f?.outline?.color, d.outline.color) },
    crop: {
      mode: oneOf(f?.crop?.mode, ['original', 'subject'] as const, d.crop.mode),
      margin: int(f?.crop?.margin, 0, 50, d.crop.margin),
      ratio: oneOf(f?.crop?.ratio, RATIOS, d.crop.ratio),
    },
    side: typeof f?.side === 'number' && f.side >= 16 ? int(f.side, 16, 12000, 0) : 0,
  }
}

const MAX_STROKES = 500
const MAX_POINTS = 4000

export function sanitizeStrokes(list: unknown): Stroke[] {
  if (!Array.isArray(list)) return []
  return list.slice(0, MAX_STROKES).flatMap((s: any) => {
    const pts = Array.isArray(s?.pts) ? s.pts.slice(0, MAX_POINTS * 2) : []
    if (pts.length < 2 || pts.length % 2 || !pts.every((v: unknown) => typeof v === 'number' && Number.isFinite(v))) return []
    return [{ mode: s.mode === 'restore' ? 'restore' : 'erase', r: float(s.r, 0.5, 20000, 10), hard: float(s.hard, 0, 1, 0.8), pts } as Stroke]
  })
}

export function sanitizeSettings(s: any): Settings {
  const d = DEFAULT_SETTINGS
  const path = (v: unknown) => (typeof v === 'string' && v && isAbsolute(v) ? v : null)
  return {
    defaultModel: isModelName(s?.defaultModel) ? s.defaultModel : d.defaultModel,
    outputDir: path(s?.outputDir),
    autoProcess: bool(s?.autoProcess, d.autoProcess),
    autoSave: bool(s?.autoSave, d.autoSave),
    namePattern: typeof s?.namePattern === 'string' ? s.namePattern.slice(0, 120) : d.namePattern,
    device: oneOf(s?.device, ['auto', 'cpu'] as const, d.device),
    // ate a 1.1 a correcao de cor da borda vinha desligada; quem nunca salvou um
    // acabamento ainda esta com aquele padrao
    options: sanitizeOptions(s && !s.finish ? { ...s.options, decontaminate: true } : s?.options),
    previewBg: oneOf(s?.previewBg, ['checker', 'black', 'white', 'gray'] as const, d.previewBg),
    previewMode: oneOf(s?.previewMode, ['compare', 'result', 'original'] as const, d.previewMode),
    theme: oneOf(s?.theme, ['dark', 'light', 'system'] as const, d.theme),
    pythonPath: path(s?.pythonPath),
    briaAck: bool(s?.briaAck, d.briaAck),
    finish: sanitizeFinish(s?.finish),
    exportFormat: oneOf(s?.exportFormat, EXPORT_FORMATS, d.exportFormat),
    exportQuality: int(s?.exportQuality, 40, 100, d.exportQuality),
    warmUp: bool(s?.warmUp, d.warmUp),
  }
}
