// Retoque com pincel. O que se ve aqui e desenhado por cima do recorte, sem ler
// pixels de volta; o resultado de verdade e refeito em resolucao cheia pelo Python.
import { useEffect, useRef, useState } from 'react'
import type { Item, Stroke } from '../../shared/types'
import { segmentBox, stampSegment, strokeCoverage, type Box } from '../brush'
import { brushRadius, commitStroke, useStore } from '../state'

const MAX_SIDE = 2048
const MAX_POINTS = 3000

type Layer = { x: number; y: number; canvas: HTMLCanvasElement }

const makeCanvas = (w: number, h: number) => Object.assign(document.createElement('canvas'), { width: w, height: h })
const strokeKey = (s: Stroke, k: number) => [k, s.mode, s.r, s.hard, s.pts.length, ...s.pts.slice(0, 6), ...s.pts.slice(-6)].join()

function toLayer(box: Box, cov: Float32Array, stride: number, ox: number, oy: number): Layer {
  const w = box.x1 - box.x0
  const h = box.y1 - box.y0
  const canvas = makeCanvas(w, h)
  const data = new ImageData(w, h)
  for (let y = 0; y < h; y++) {
    let i = (y + box.y0 - oy) * stride + (box.x0 - ox)
    for (let x = 0; x < w; x++, i++) data.data[(y * w + x) * 4 + 3] = cov[i] * 255 + 0.5
  }
  canvas.getContext('2d')!.putImageData(data, 0, 0)
  return { x: box.x0, y: box.y0, canvas }
}

function paint(ctx: CanvasRenderingContext2D, layer: Layer, mode: Stroke['mode'], original: HTMLImageElement) {
  if (mode === 'erase') {
    ctx.globalCompositeOperation = 'destination-out'
    ctx.drawImage(layer.canvas, layer.x, layer.y)
  } else {
    const { width: w, height: h } = layer.canvas
    const piece = makeCanvas(w, h)
    const p = piece.getContext('2d')!
    p.drawImage(original, -layer.x, -layer.y, ctx.canvas.width, ctx.canvas.height)
    p.globalCompositeOperation = 'destination-in'
    p.drawImage(layer.canvas, 0, 0)
    ctx.globalCompositeOperation = 'source-over'
    ctx.drawImage(piece, layer.x, layer.y)
  }
  ctx.globalCompositeOperation = 'source-over'
}

const loadImage = async (src: string) => {
  const img = new Image()
  img.src = src
  await img.decode()
  return img
}

export function BrushCanvas({ item, scale, panning }: { item: Item; scale: number; panning: boolean }) {
  const mode = useStore((s) => s.brush.mode)
  const hard = useStore((s) => s.brush.hard)
  const size = useStore((s) => s.brush.size)
  const canvas = useRef<HTMLCanvasElement>(null)
  const ring = useRef<HTMLDivElement>(null)
  const work = useRef<{ url: string; base: HTMLCanvasElement; result: HTMLImageElement; original: HTMLImageElement } | null>(null)
  const layers = useRef(new Map<string, Layer | null>())
  const drawn = useRef<string[]>([])
  const live = useRef(false)
  const [ready, setReady] = useState(0)

  const w = item.width!
  const h = item.height!
  const k = Math.min(1, MAX_SIDE / Math.max(w, h))
  const cw = Math.max(1, Math.round(w * k))
  const ch = Math.max(1, Math.round(h * k))
  const radius = brushRadius(size, w, h)

  useEffect(() => {
    let alive = true
    work.current = null
    layers.current.clear()
    void Promise.all([loadImage(item.resultUrl!), loadImage(item.originalUrl!)]).then(
      ([result, original]) => {
        if (!alive) return
        work.current = { url: item.resultUrl!, base: makeCanvas(cw, ch), result, original }
        drawn.current = ['novo']
        setReady((n) => n + 1)
      },
      () => {},
    )
    return () => {
      alive = false
    }
  }, [item.id, item.resultUrl, item.originalUrl, cw, ch])

  // refaz o quadro quando a lista de pinceladas muda (novo traco, desfazer, refazer)
  useEffect(() => {
    const wk = work.current
    if (!wk || live.current) return
    const keys = item.strokes.map((s) => strokeKey(s, k))
    const ctx = wk.base.getContext('2d')!
    let from = drawn.current.length
    if (drawn.current.some((d, i) => d !== keys[i])) {
      ctx.clearRect(0, 0, cw, ch)
      ctx.drawImage(wk.result, 0, 0, cw, ch)
      from = 0
    }
    for (let i = from; i < keys.length; i++) {
      const s = item.strokes[i]
      if (!layers.current.has(keys[i])) {
        const c = strokeCoverage(s.pts.map((v) => v * k), s.r * k, s.hard, cw, ch)
        layers.current.set(keys[i], c && toLayer(c, c.cov, c.x1 - c.x0, c.x0, c.y0))
      }
      const layer = layers.current.get(keys[i])
      if (layer) paint(ctx, layer, s.mode, wk.original)
    }
    drawn.current = keys
    const view = canvas.current!.getContext('2d')!
    view.clearRect(0, 0, cw, ch)
    view.drawImage(wk.base, 0, 0)
  }, [item.strokes, ready, k, cw, ch])

  const moveRing = (e: { clientX: number; clientY: number }) => {
    const r = canvas.current!.getBoundingClientRect()
    ring.current!.style.transform = `translate(${e.clientX - r.left}px, ${e.clientY - r.top}px) translate(-50%, -50%)`
  }

  const start = (e: React.PointerEvent) => {
    const wk = work.current
    if (e.button !== 0 || panning || !wk) return
    e.preventDefault()
    e.stopPropagation()
    const el = canvas.current!
    el.setPointerCapture(e.pointerId)
    live.current = true
    const round = (v: number) => Math.round(v * 10) / 10
    const r = Math.max(0.5, Math.round(radius * 100) / 100)
    const at = (ev: { clientX: number; clientY: number }) => {
      const b = el.getBoundingClientRect()
      return [round(((ev.clientX - b.left) / b.width) * w), round(((ev.clientY - b.top) / b.height) * h)] as const
    }
    const pts: number[] = []
    const cov = new Float32Array(cw * ch)
    const view = el.getContext('2d')!
    const step = Math.max(0.5 / k, r * 0.08)

    const add = (x: number, y: number) => {
      const n = pts.length
      const [px, py] = n ? [pts[n - 2], pts[n - 1]] : [x, y]
      if (n && Math.hypot(x - px, y - py) < step) return
      pts.push(x, y)
      const seg = [px * k, py * k, x * k, y * k] as const
      const box = segmentBox(...seg, r * k, cw, ch)
      if (!box) return
      stampSegment(cov, cw, 0, 0, box, ...seg, r * k, hard)
      // so o pedaco tocado e redesenhado
      const [bw, bh] = [box.x1 - box.x0, box.y1 - box.y0]
      view.clearRect(box.x0, box.y0, bw, bh)
      view.drawImage(wk.base, box.x0, box.y0, bw, bh, box.x0, box.y0, bw, bh)
      paint(view, toLayer(box, cov, cw, 0, 0), mode, wk.original)
    }
    const move = (ev: PointerEvent) => {
      moveRing(ev)
      for (const c of ev.getCoalescedEvents?.() ?? [ev]) add(...at(c))
      if (pts.length >= MAX_POINTS * 2) end()
    }
    const end = () => {
      el.removeEventListener('pointermove', move)
      el.removeEventListener('pointerup', end)
      el.removeEventListener('pointercancel', end)
      live.current = false
      commitStroke(item.id, { mode, r, hard, pts })
    }
    add(...at(e))
    el.addEventListener('pointermove', move)
    el.addEventListener('pointerup', end)
    el.addEventListener('pointercancel', end)
  }

  return (
    <>
      {/* no modo restaurar, a foto original aparece fraca para mostrar o que da para trazer de volta */}
      <img src={item.originalUrl!} alt="" className="pointer-events-none absolute inset-0 h-full w-full transition-opacity" style={{ opacity: mode === 'restore' ? 0.35 : 0 }} />
      <canvas
        ref={canvas}
        data-testid="brush-canvas"
        data-ready={ready > 0}
        width={cw}
        height={ch}
        className="peer absolute inset-0 h-full w-full touch-none"
        style={{ cursor: panning ? 'grab' : 'none', imageRendering: scale > 4 ? 'pixelated' : undefined }}
        onPointerDown={start}
        onPointerMove={moveRing}
        onDoubleClick={(e) => e.stopPropagation()}
      />
      <div
        ref={ring}
        className={`pointer-events-none absolute left-0 top-0 rounded-full border border-white opacity-0 mix-blend-difference ${panning ? '' : 'peer-hover:opacity-100'}`}
        style={{ width: radius * 2 * scale, height: radius * 2 * scale }}
      />
    </>
  )
}
