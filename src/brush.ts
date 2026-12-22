// Conta da pincelada: distancia ate a linha, com borda macia. A mesma formula
// roda em python/worker.py (stroke_coverage); mude as duas juntas, para o
// arquivo salvo sair igual ao que aparece na tela.

export interface Box {
  x0: number
  y0: number
  x1: number
  y1: number
}

/** Area da imagem que um trecho pode tocar, ja limitada ao tamanho dela. */
export function segmentBox(ax: number, ay: number, bx: number, by: number, r: number, w: number, h: number): Box | null {
  const pad = r + 1
  const b = {
    x0: Math.max(0, Math.floor(Math.min(ax, bx) - pad)),
    y0: Math.max(0, Math.floor(Math.min(ay, by) - pad)),
    x1: Math.min(w, Math.ceil(Math.max(ax, bx) + pad) + 1),
    y1: Math.min(h, Math.ceil(Math.max(ay, by) + pad) + 1),
  }
  return b.x0 < b.x1 && b.y0 < b.y1 ? b : null
}

/** Soma (pelo maximo) um trecho a cobertura; `cov` tem `stride` colunas e comeca em (ox, oy). */
export function stampSegment(
  cov: Float32Array, stride: number, ox: number, oy: number, box: Box,
  ax: number, ay: number, bx: number, by: number, r: number, hard: number,
) {
  const soft = Math.max(1, r * (1 - hard))
  const dx = bx - ax
  const dy = by - ay
  const len = dx * dx + dy * dy
  for (let y = box.y0; y < box.y1; y++) {
    const py = y + 0.5 - ay
    let i = (y - oy) * stride + (box.x0 - ox)
    for (let x = box.x0; x < box.x1; x++, i++) {
      const px = x + 0.5 - ax
      const t = len > 0 ? Math.min(1, Math.max(0, (px * dx + py * dy) / len)) : 0
      const ex = px - t * dx
      const ey = py - t * dy
      let c = (r + 0.5 - Math.sqrt(ex * ex + ey * ey)) / soft
      if (c <= 0) continue
      if (c > 1) c = 1
      c = c * c * (3 - 2 * c)
      if (c > cov[i]) cov[i] = c
    }
  }
}

/** Cobertura de uma pincelada inteira (pontos ja na escala do quadro w x h). */
export function strokeCoverage(pts: number[], r: number, hard: number, w: number, h: number): (Box & { cov: Float32Array }) | null {
  let box: Box | null = null
  const segments: [number, number, number, number, Box][] = []
  for (let i = 0; i < Math.max(2, pts.length - 2); i += 2) {
    const last = i + 2 >= pts.length
    const [ax, ay] = [pts[i], pts[i + 1]]
    const [bx, by] = last ? [ax, ay] : [pts[i + 2], pts[i + 3]]
    const b = segmentBox(ax, ay, bx, by, r, w, h)
    if (!b) continue
    segments.push([ax, ay, bx, by, b])
    box = box ? { x0: Math.min(box.x0, b.x0), y0: Math.min(box.y0, b.y0), x1: Math.max(box.x1, b.x1), y1: Math.max(box.y1, b.y1) } : b
  }
  if (!box) return null
  const stride = box.x1 - box.x0
  const cov = new Float32Array(stride * (box.y1 - box.y0))
  for (const [ax, ay, bx, by, b] of segments) stampSegment(cov, stride, box.x0, box.y0, b, ax, ay, bx, by, r, hard)
  return { ...box, cov }
}
