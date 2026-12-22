import { Eraser, Paintbrush, Redo2, Undo2 } from 'lucide-react'
import type { Item } from '../../shared/types'
import { isEditable } from '../../shared/types'
import { clearStrokes, redo, setBrush, setFinish, undo, useStore } from '../state'
import { Group, Slider } from './common'

const NO_STROKES: never[] = []

export function RetouchPanel({ item }: { item: Item }) {
  const brush = useStore((s) => s.brush)
  const undone = useStore((s) => s.redo[item.id] ?? NO_STROKES)

  if (item.status !== 'done') return <p className="leading-snug text-muted">Remova o fundo primeiro. Depois, corrija aqui o que o modelo errou, com um pincel.</p>
  if (!isEditable(item)) {
    return (
      <p className="leading-snug text-muted">
        {item.kind === 'mask'
          ? 'Este resultado é só a máscara. Desligue “Exportar só a máscara” e reprocesse para retocar.'
          : item.kind === 'flat'
            ? 'Este arquivo já foi finalizado. Reprocesse a imagem original para retocar o recorte.'
            : 'O resultado deste modelo tem outro tamanho, por isso o pincel não está disponível.'}
      </p>
    )
  }
  const edge = (p: Partial<Item['finish']['edge']>) => void setFinish(item.id, { ...item.finish, edge: { ...item.finish.edge, ...p } })
  return (
    <>
      <Group title="Pincel">
        <div className="grid grid-cols-2 gap-1 rounded-lg border border-line p-1" role="radiogroup" aria-label="Modo do pincel">
          {([['erase', 'Apagar', Eraser], ['restore', 'Restaurar', Paintbrush]] as const).map(([m, label, Icon]) => (
            <button key={m} role="radio" aria-checked={brush.mode === m} data-testid={`brush-${m}`} onClick={() => setBrush({ mode: m })}
              className={`flex h-8 cursor-pointer items-center justify-center gap-1.5 rounded-md font-medium transition-colors ${brush.mode === m ? 'bg-accent/20 text-fg' : 'text-muted hover:text-fg'}`}>
              <Icon size={14} />{label}
            </button>
          ))}
        </div>
        <Slider label="Tamanho" min={1} max={100} value={brush.size} onChange={(size) => setBrush({ size })} testId="brush-size" />
        <Slider label="Dureza da borda" unit="%" min={0} max={100} value={Math.round(brush.hard * 100)} onChange={(v) => setBrush({ hard: v / 100 })} />
        <div className="grid grid-cols-2 gap-2">
          <button data-testid="undo" className="btn" disabled={!item.strokes.length} onClick={() => undo(item.id)} title="Ctrl+Z"><Undo2 size={14} />Desfazer</button>
          <button data-testid="redo" className="btn" disabled={!undone.length} onClick={() => redo(item.id)} title="Ctrl+Shift+Z"><Redo2 size={14} />Refazer</button>
        </div>
        {item.strokes.length > 0 && <button className="btn btn-ghost" onClick={() => clearStrokes(item.id)}>Limpar {item.strokes.length === 1 ? 'a pincelada' : `as ${item.strokes.length} pinceladas`}</button>}
        <p className="text-xs leading-relaxed text-muted"><kbd>X</kbd> troca apagar e restaurar. <kbd>[</kbd> <kbd>]</kbd> mudam o tamanho. Segure <kbd>Espaço</kbd> e arraste para mover a imagem.</p>
      </Group>
      <Group title="Borda">
        <Slider testId="edge-shift" label="Encolher ou expandir" unit=" px" min={-10} max={10} step={0.5} value={item.finish.edge.shift} onChange={(shift) => edge({ shift })} hint="Encolha 1 ou 2 px se sobrar um fio do fundo antigo." />
        <Slider label="Suavizar" unit=" px" min={0} max={30} step={0.5} value={item.finish.edge.feather} onChange={(feather) => edge({ feather })} />
        <p className="text-xs leading-snug text-muted">A borda aparece ajustada fora desta aba, em Comparar ou Resultado.</p>
      </Group>
    </>
  )
}
