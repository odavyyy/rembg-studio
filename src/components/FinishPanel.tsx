import { Ban, Blend, Check, Copy, Image as ImageIcon, PaintBucket, Focus } from 'lucide-react'
import { useEffect, useState } from 'react'
import { DEFAULT_FINISH, isPlainFinish, type BackgroundType, type ExportFormat, type Finish, type Item, type Ratio } from '../../shared/types'
import { api, saveSettings, setFinish, toast, useStore } from '../state'
import { fmtRes, Group, Slider, Toggle } from './common'

const D = DEFAULT_FINISH

/** cada estilo parte do zero, mas preserva o ajuste de borda e o tamanho */
const PRESETS: { id: string; label: string; tile: string; image?: string; make: Partial<Finish> }[] = [
  { id: 'none', label: 'Transparente', tile: 'checker', make: {} },
  {
    id: 'product', label: 'Produto', tile: 'bg-white',
    make: { background: { ...D.background, type: 'color', color: '#ffffff' }, crop: { mode: 'subject', margin: 8, ratio: '1:1' }, shadow: { ...D.shadow, opacity: 22, blur: 22, y: 8 } },
  },
  {
    id: 'studio', label: 'Estúdio', tile: 'bg-linear-to-b from-[#f5f6f8] to-[#c3cbd9]',
    make: { background: { ...D.background, type: 'gradient', color: '#f5f6f8', color2: '#c3cbd9', angle: 0 }, crop: { mode: 'subject', margin: 12, ratio: '4:5' }, shadow: { ...D.shadow, opacity: 35, blur: 30, y: 12 } },
  },
  { id: 'blur', label: 'Desfocado', tile: '', make: { background: { ...D.background, type: 'blur', blur: 30 } } },
  {
    id: 'sticker', label: 'Adesivo', tile: 'checker', image: 'drop-shadow(1px 0 #fff) drop-shadow(-1px 0 #fff) drop-shadow(0 1px #fff) drop-shadow(0 -1px #fff)',
    make: { outline: { width: 22, color: '#ffffff' }, shadow: { ...D.shadow, opacity: 35, blur: 10, y: 6 }, crop: { mode: 'subject', margin: 5, ratio: 'free' } },
  },
]
const BACKGROUNDS: [BackgroundType, string, typeof Ban][] = [
  ['none', 'Sem fundo', Ban], ['color', 'Cor', PaintBucket], ['gradient', 'Degradê', Blend], ['image', 'Imagem', ImageIcon], ['blur', 'Desfocar o original', Focus],
]
const SWATCHES = ['#ffffff', '#f1f2f4', '#111318', '#e5484d', '#f5a524', '#2f9e6e', '#2b6cde', '#7c6cff']
const RATIO_LABELS: [Ratio, string][] = [
  ['free', 'Livre'], ['1:1', '1:1 quadrado'], ['4:5', '4:5 feed'], ['9:16', '9:16 stories'], ['16:9', '16:9 vídeo'],
  ['3:4', '3:4 retrato'], ['4:3', '4:3'], ['2:3', '2:3'], ['3:2', '3:2'], ['5:4', '5:4'],
]
export const FORMAT_LABEL: Record<ExportFormat, string> = { png: 'PNG', webp: 'WebP', jpg: 'JPG' }

function ColorField({ label, value, onChange, testId }: { label: string; value: string; onChange: (v: string) => void; testId?: string }) {
  const [text, setText] = useState(value)
  useEffect(() => setText(value), [value])
  const type = (v: string) => {
    setText(v)
    const hex = v.trim().replace(/^#?/, '#')
    if (/^#[0-9a-f]{6}$/i.test(hex)) onChange(hex.toLowerCase())
  }
  return (
    <div className="flex items-center gap-2">
      <span className="flex-1 font-medium">{label}</span>
      <input type="color" aria-label={label} value={value} onChange={(e) => onChange(e.target.value)} className="h-8 w-9 cursor-pointer rounded-lg border border-line bg-bg p-1" />
      <input type="text" data-testid={testId} aria-label={`${label}, código`} value={text} maxLength={7} onChange={(e) => type(e.target.value)} onBlur={() => setText(value)} className="field !w-24 tabular-nums" />
    </div>
  )
}

function SizeField({ value, onChange }: { value: number; onChange: (v: number) => void }) {
  const [text, setText] = useState(value ? String(value) : '')
  useEffect(() => setText(value ? String(value) : ''), [value])
  const commit = () => {
    const n = Math.round(Number(text))
    if (!text.trim() || !Number.isFinite(n) || n < 16) return void (setText(''), value && onChange(0))
    onChange(Math.min(12000, n))
  }
  return (
    <label className="flex items-center gap-2">
      <span className="flex-1 font-medium">Lado maior</span>
      <input type="text" inputMode="numeric" data-testid="final-side" className="field !w-24 text-right tabular-nums" placeholder="natural" value={text}
        onChange={(e) => setText(e.target.value.replace(/\D/g, ''))} onBlur={commit} onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()} />
      <span className="text-muted">px</span>
    </label>
  )
}

export function FinishPanel({ item }: { item: Item }) {
  const format = useStore((s) => s.settings.exportFormat)
  const quality = useStore((s) => s.settings.exportQuality)
  const count = useStore((s) => s.items.length)
  const asDefault = useStore((s) => JSON.stringify(s.settings.finish) === JSON.stringify(item.finish))
  const f = item.finish
  const up = (p: Partial<Finish>) => void setFinish(item.id, { ...f, ...p })
  const bg = (p: Partial<Finish['background']>) => up({ background: { ...f.background, ...p } })
  const crop = (p: Partial<Finish['crop']>) => up({ crop: { ...f.crop, ...p } })
  const shadow = (p: Partial<Finish['shadow']>) => up({ shadow: { ...f.shadow, ...p } })
  const outline = (p: Partial<Finish['outline']>) => up({ outline: { ...f.outline, ...p } })
  const thumb = item.versions.find((v) => v.id === item.versionId)?.thumbUrl ?? item.thumbUrl

  const pickImage = async () => {
    const image = await api().chooseBackground()
    if (image) bg({ type: 'image', image })
  }
  const applyAll = async () => {
    const n = await api().applyFinishToAll(item.id)
    toast('success', n ? `Acabamento aplicado a mais ${n} ${n === 1 ? 'imagem' : 'imagens'} e às próximas.` : 'As próximas imagens vão usar este acabamento.')
  }

  const fileGroup = (
    <Group title="Arquivo final">
      <div className="grid grid-cols-3 gap-1 rounded-lg border border-line p-1" role="radiogroup" aria-label="Formato do arquivo">
        {(['png', 'webp', 'jpg'] as ExportFormat[]).map((x) => (
          <button key={x} role="radio" aria-checked={format === x} data-testid={`format-${x}`} onClick={() => void saveSettings({ exportFormat: x })}
            className={`h-8 cursor-pointer rounded-md font-medium transition-colors ${format === x ? 'bg-accent/20 text-fg' : 'text-muted hover:text-fg'}`}>{FORMAT_LABEL[x]}</button>
        ))}
      </div>
      {format === 'jpg' && f.background.type === 'none' && <p className="text-xs leading-snug text-warn">JPG não tem transparência: o fundo sai branco.</p>}
      {format !== 'png' && <Slider label="Qualidade" min={40} max={100} value={quality} onChange={(v) => void saveSettings({ exportQuality: v })} hint={format === 'webp' && quality === 100 ? 'Em 100 o WebP é gravado sem perdas.' : undefined} />}
      {item.kind !== 'flat' && item.kind !== 'mask' && <SizeField value={f.side} onChange={(side) => up({ side })} />}
      {item.status === 'done' && <div className="flex justify-between text-muted"><span>Tamanho final</span><span className="tabular-nums text-fg" data-testid="final-size">{fmtRes(item.finalWidth ?? item.resultWidth, item.finalHeight ?? item.resultHeight)}</span></div>}
    </Group>
  )

  if (item.kind === 'flat' || item.kind === 'mask') {
    return (
      <>
        <p className="leading-snug text-muted">{item.kind === 'mask' ? 'Este resultado é só a máscara, então o acabamento não se aplica.' : 'Este arquivo já foi finalizado. Reprocesse a imagem original para mudar o acabamento.'}</p>
        {fileGroup}
      </>
    )
  }
  return (
    <>
      <Group title="Estilos prontos">
        <div className="grid grid-cols-3 gap-2">
          {PRESETS.map((p) => {
            const next: Finish = { ...D, ...p.make, edge: f.edge, side: f.side }
            const on = JSON.stringify(next) === JSON.stringify(f)
            return (
              <button key={p.id} data-testid={`preset-${p.id}`} aria-pressed={on} onClick={() => up(next)} className="group flex cursor-pointer flex-col gap-1 text-left text-xs font-medium">
                <span className={`relative block h-16 w-full overflow-hidden rounded-lg border transition-colors ${p.tile} ${on ? 'border-accent ring-2 ring-accent/50' : 'border-line group-hover:border-muted'}`}>
                  {p.id === 'blur' && item.thumbUrl && <img src={item.thumbUrl} alt="" className="absolute inset-0 h-full w-full scale-110 object-cover blur-[3px]" />}
                  {thumb && <img src={thumb} alt="" className="absolute inset-0 h-full w-full object-contain p-1" style={{ filter: p.image }} />}
                </span>
                <span className={on ? 'text-fg' : 'text-muted'}>{p.label}</span>
              </button>
            )
          })}
        </div>
      </Group>

      <Group title="Fundo">
        <div className="grid grid-cols-5 gap-1 rounded-lg border border-line p-1" role="radiogroup" aria-label="Tipo de fundo">
          {BACKGROUNDS.map(([type, label, Icon]) => (
            <button key={type} role="radio" aria-checked={f.background.type === type} aria-label={label} title={label} data-testid={`background-${type}`}
              onClick={() => (type === 'image' && !f.background.image ? void pickImage() : bg({ type }))}
              className={`flex h-8 cursor-pointer items-center justify-center rounded-md transition-colors ${f.background.type === type ? 'bg-accent/20 text-fg' : 'text-muted hover:text-fg'}`}><Icon size={16} /></button>
          ))}
        </div>
        {f.background.type === 'color' && (
          <>
            <ColorField testId="background-color" label="Cor do fundo" value={f.background.color} onChange={(color) => bg({ color })} />
            <div className="flex justify-between">
              {SWATCHES.map((c) => (
                <button key={c} aria-label={`Usar ${c}`} title={c} onClick={() => bg({ color: c })} className={`h-6 w-6 cursor-pointer rounded-full border ${f.background.color === c ? 'border-accent ring-2 ring-accent/50' : 'border-line'}`} style={{ background: c }} />
              ))}
            </div>
          </>
        )}
        {f.background.type === 'gradient' && (
          <>
            <ColorField label="Início" value={f.background.color} onChange={(color) => bg({ color })} />
            <ColorField label="Fim" value={f.background.color2} onChange={(color2) => bg({ color2 })} />
            <Slider label="Direção" unit="°" min={0} max={360} step={5} value={f.background.angle} onChange={(angle) => bg({ angle })} />
          </>
        )}
        {f.background.type === 'image' && (
          <button className="btn min-w-0" onClick={() => void pickImage()} title={f.background.image ?? ''}><ImageIcon size={14} className="shrink-0" /><span className="truncate">{f.background.image?.split(/[\\/]/).pop() ?? 'Escolher imagem'}</span></button>
        )}
        {f.background.type === 'blur' && <Slider label="Desfoque" min={0} max={100} value={f.background.blur} onChange={(blur) => bg({ blur })} />}
      </Group>

      <Group title="Enquadramento">
        <Toggle testId="crop-subject" title="Cortar rente ao objeto" checked={f.crop.mode === 'subject'} onChange={(v) => crop({ mode: v ? 'subject' : 'original' })} />
        <label className="flex items-center gap-2">
          <span className="flex-1 font-medium">Proporção</span>
          <select data-testid="ratio" className="field !w-40" value={f.crop.ratio} onChange={(e) => crop({ ratio: e.target.value as Ratio })}>
            {RATIO_LABELS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
          </select>
        </label>
        <Slider label="Margem" unit="%" min={0} max={50} value={f.crop.margin} onChange={(margin) => crop({ margin })} testId="margin" />
      </Group>

      <Group title="Sombra e contorno">
        <Toggle testId="shadow" title="Sombra" checked={f.shadow.opacity > 0} onChange={(v) => shadow({ opacity: v ? 40 : 0 })} />
        {f.shadow.opacity > 0 && (
          <>
            <Slider label="Intensidade" unit="%" min={1} max={100} value={f.shadow.opacity} onChange={(opacity) => shadow({ opacity })} />
            <Slider label="Desfoque da sombra" min={0} max={100} value={f.shadow.blur} onChange={(blur) => shadow({ blur })} />
            <Slider label="Posição horizontal" min={-100} max={100} value={f.shadow.x} onChange={(x) => shadow({ x })} />
            <Slider label="Posição vertical" min={-100} max={100} value={f.shadow.y} onChange={(y) => shadow({ y })} hint={f.crop.mode === 'subject' && f.crop.margin < 4 ? 'Dê alguma margem no enquadramento para a sombra não ser cortada.' : undefined} />
            <ColorField label="Cor da sombra" value={f.shadow.color} onChange={(color) => shadow({ color })} />
          </>
        )}
        <Toggle testId="outline" title="Contorno" checked={f.outline.width > 0} onChange={(v) => outline({ width: v ? 20 : 0 })} />
        {f.outline.width > 0 && (
          <>
            <Slider label="Espessura" min={1} max={100} value={f.outline.width} onChange={(width) => outline({ width })} />
            <ColorField label="Cor do contorno" value={f.outline.color} onChange={(color) => outline({ color })} />
          </>
        )}
      </Group>

      {fileGroup}

      <div className="flex flex-col gap-2">
        <button data-testid="finish-all" className="btn" disabled={asDefault && count < 2} onClick={() => void applyAll()}>{asDefault ? <Check size={14} /> : <Copy size={14} />}{count > 1 ? 'Usar em todas as imagens' : 'Usar nas próximas imagens'}</button>
        {!isPlainFinish(f) && <button className="btn btn-ghost" onClick={() => up(D)}>Tirar todo o acabamento</button>}
      </div>
    </>
  )
}
