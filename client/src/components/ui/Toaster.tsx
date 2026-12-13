import { CheckCircle, XCircle, AlertCircle, Info, X } from 'lucide-react'
import { useToastStore } from '../../store/toast.store'

const ICONS = {
  success: { icon: CheckCircle, cls: 'text-[#5fe0b8]' },
  error: { icon: XCircle, cls: 'text-[#ff8f8f]' },
  warning: { icon: AlertCircle, cls: 'text-[#ffd15c]' },
  info: { icon: Info, cls: 'text-[#9cc8ff]' },
} as const

/** Toasts are dark in every theme, so the coloured icon reads the same everywhere: see .toast in theme/themes.css */
export function Toaster() {
  const { toasts, remove } = useToastStore()

  return (
    <div className="fixed bottom-4 right-4 z-[100] flex flex-col gap-2 w-80 max-w-[calc(100vw-2rem)]" role="status" aria-live="polite">
      {toasts.map((t) => {
        const { icon: Icon, cls } = ICONS[t.type]
        return (
          <div key={t.id} className="toast">
            <Icon className={`h-4 w-4 mt-0.5 shrink-0 ${cls}`} aria-hidden />
            <span className="flex-1 min-w-0 break-words">{t.message}</span>
            <button onClick={() => remove(t.id)} aria-label="Dismiss" className="shrink-0 rounded p-0.5 text-white/60 hover:text-white">
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )
      })}
    </div>
  )
}
