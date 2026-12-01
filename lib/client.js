window.__ModuleLoader__.load({
  id: '@deepdarksorrow/dsh-openevolve',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const LOCALE_NS = 'openevolve'

    /** Named-placeholder interpolation; mirrors the host locale service ({name} params). */
    function interpolate(text, params) {
      if (!params) return text
      return String(text).replace(/\{(\w+)\}/g, (match, name) => (
        params[name] === undefined || params[name] === null ? match : String(params[name])
      ))
    }

    // The bound host translator is installed in apply(); before that (and in tests) keys pass through.
    let t = (key, params) => interpolate(String(key), params)

    /** Tagged template for copy with interpolated values: tt`iteration ${n}` -> t('iteration {0}', { 0: n }). */
    function tt(strings, ...values) {
      let key = ''
      strings.forEach((part, index) => {
        key += part
        if (index < values.length) key += `{${index}}`
      })
      const params = {}
      values.forEach((value, index) => { params[index] = value })
      return t(key, params)
    }

    const PANEL_ID = 'openevolve'
    const TAB_KIND = 'openevolve-run'
    const TAB_ID = '@deepdarksorrow/dsh-openevolve/run'
    const ROUTE = '/evolve'

    /* --------------------------------------------------------------- palette */

    // Everything goes through DSH theme tokens (the host swaps the light/dark values);
    // the fallback in parentheses applies when a token is missing, and matches the plugin's original fixed palette.
    const color = {
      text: 'var(--dsw-alias-label-primary, #1f2328)',
      muted: 'var(--dsw-alias-label-secondary, #6b7280)',
      caption: 'var(--dsw-alias-label-caption, #8b949e)',
      border: 'var(--dsw-alias-border-l2, rgba(128,128,128,.22))',
      surface: 'var(--dsw-alias-card-fill, var(--dsw-alias-bg-layer-2, rgba(128,128,128,.06)))',
      // Code block background: cards use a light gray like #fafafa, so code must sit on a whiter canvas layer to look like an editor; dark themes use a deeper canvas.
      canvas: 'var(--dsw-alias-bg-layer-1, #ffffff)',
      hover: 'var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,.12))',
      accent: 'var(--dsw-alias-state-business-primary, #247bbf)',
      onAccent: 'var(--dsw-alias-label-on-color, var(--dsw-alias-label-primary-foreground, #ffffff))',
      warn: 'var(--dsw-alias-state-warn-label, #9a6700)',
      bad: 'var(--dsw-alias-state-error-primary, #c0392b)',
      // Highlight fill: a translucent cut of accent that works in both light and dark themes
      accentSoft: 'color-mix(in srgb, var(--dsw-alias-state-business-primary, #247bbf) 12%, transparent)',
      // Warning block: fill and border are mixed from the warn text color so they follow the theme (amber in light, bright yellow in dark),
      // instead of a hard-coded rgba(154,103,0,.08) that only worked in light themes.
      warnSoft: 'color-mix(in srgb, var(--dsw-alias-state-warn-label, #9a6700) 10%, transparent)',
      warnLine: 'color-mix(in srgb, var(--dsw-alias-state-warn-label, #9a6700) 34%, transparent)',
    }

    const card = {
      border: `1px solid ${color.border}`,
      borderRadius: 10,
      padding: 12,
      background: color.surface,
      marginBottom: 12,
    }

    const mono = 'var(--dsw-alias-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace)'

    const STATUS_TEXT = {
      draft: 'Draft',
      validated: 'Self-check passed',
      awaiting_approval: 'Awaiting approval',
      running: 'Running',
      stopping: 'Stopping',
      completed: 'Completed',
      stopped: 'Stopped',
      failed: 'Failed',
    }

    const STATUS_COLOR = {
      draft: color.muted,
      validated: color.warn,
      awaiting_approval: color.warn,
      running: color.accent,
      stopping: color.warn,
      completed: color.text,
      stopped: color.muted,
      failed: color.bad,
    }

    const EVENT_TONE = {
      run_started: color.accent,
      program_evaluated: color.muted,
      new_best: color.accent,
      round_skipped: color.warn,
      checkpoint_saved: color.caption,
      run_resumed: color.accent,
      resume_pruned: color.warn,
      run_finished: color.accent,
    }

    /* ----------------------------------------------------------- shared state */

    let activeRunId = null
    const listeners = new Set()

    function setActiveRun(next) {
      if (activeRunId === next) return
      activeRunId = next
      for (const listener of listeners) listener(next)
    }

    const uiErrors = { value: null, listeners: new Set() }

    /** Record a UI-level failure so it shows in the panel instead of only in DevTools. */
    function reportUiError(message) {
      if (message === undefined || message === '') return
      uiErrors.value = message === null ? null : String(message)
      for (const listener of uiErrors.listeners) listener(uiErrors.value)
    }

    function useUiError() {
      const [value, setValue] = React.useState(uiErrors.value)
      React.useEffect(() => {
        uiErrors.listeners.add(setValue)
        setValue(uiErrors.value)
        return () => {
          uiErrors.listeners.delete(setValue)
        }
      }, [])
      return value
    }

    function useActiveRun() {
      const [value, setValue] = React.useState(activeRunId)
      React.useEffect(() => {
        const listener = next => setValue(next)
        listeners.add(listener)
        setValue(activeRunId)
        return () => {
          listeners.delete(listener)
        }
      }, [])
      return value
    }

    /* ---------------------------------------------------------------- network */

    async function request(pathname, options) {
      const response = await fetch(`${ROUTE}${pathname}`, {
        credentials: 'same-origin',
        headers: { accept: 'application/json' },
        ...(options || {}),
      })
      if (!response.ok) {
        let detail = `${response.status}`
        try {
          const body = await response.json()
          if (body && body.error) detail = body.error
        } catch {
          // keep the status code
        }
        throw new Error(detail)
      }
      return response.json()
    }

    function post(pathname, body) {
      return request(pathname, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body || {}),
      })
    }

    function usePolled(pathname, intervalMs, enabled) {
      const [tick, setTick] = React.useState(0)
      // Remember the fetched path along with the data: after switching runs the old data must stop counting immediately,
      // otherwise the page keeps the previous task's title, status and score for a moment.
      const [state, setState] = React.useState({ path: pathname, data: null, error: null, loading: Boolean(enabled) })
      React.useEffect(() => {
        if (!enabled || !pathname) {
          setState({ path: pathname, data: null, error: null, loading: false })
          return undefined
        }
        let cancelled = false
        let timer = null
        const load = async () => {
          try {
            const data = await request(pathname)
            if (!cancelled) setState({ path: pathname, data, error: null, loading: false })
          } catch (error) {
            // A polling failure on the same path keeps the previous result (a network blip should not blank the page); a new path keeps nothing.
            if (!cancelled) {
              setState(previous => ({
                path: pathname,
                data: previous.path === pathname ? previous.data : null,
                error: error.message,
                loading: false,
              }))
            }
          }
          if (!cancelled) timer = setTimeout(load, intervalMs)
        }
        load()
        return () => {
          cancelled = true
          if (timer) clearTimeout(timer)
        }
      }, [pathname, intervalMs, enabled, tick])
      const same = state.path === pathname
      return {
        data: same ? state.data : null,
        error: same ? state.error : null,
        loading: same ? state.loading : Boolean(enabled && pathname),
        refresh: () => setTick(value => value + 1),
      }
    }

    /** Fetch some JSON once (code is loaded on demand and is not polled). */
    function useFetched(pathname, enabled) {
      const [state, setState] = React.useState({ data: null, error: null, loading: Boolean(enabled) })
      const [tick, setTick] = React.useState(0)
      React.useEffect(() => {
        if (!enabled || !pathname) {
          setState({ data: null, error: null, loading: false })
          return undefined
        }
        let cancelled = false
        // Drop the old content when the path changes: switching runs must not show A's code on B (the edit button sits right next to it).
        setState({ data: null, error: null, loading: true })
        request(pathname)
          .then(data => {
            if (!cancelled) setState({ data, error: null, loading: false })
          })
          .catch(error => {
            if (!cancelled) setState({ data: null, error: error.message, loading: false })
          })
        return () => {
          cancelled = true
        }
      }, [pathname, enabled, tick])
      return { ...state, reload: () => setTick(value => value + 1) }
    }

    /* ------------------------------------------------------------- components */

    function PanelGlyph() {
      return h('svg', {
        width: 16, height: 16, viewBox: '0 0 36 36', 'aria-hidden': true, style: { display: 'block' },
      },
        h('rect', { x: 8, y: 22, width: 4.5, height: 6, rx: 2.2, fill: 'currentColor', opacity: 0.45 }),
        h('rect', { x: 15.75, y: 17, width: 4.5, height: 11, rx: 2.2, fill: 'currentColor', opacity: 0.7 }),
        h('rect', { x: 23.5, y: 12, width: 4.5, height: 16, rx: 2.2, fill: 'currentColor' }),
      )
    }

    function TrashIcon({ size = 13 }) {
      return h('svg', {
        width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true',
        style: { display: 'block' },
      },
        h('path', { d: 'M4 7h16' }),
        h('path', { d: 'M9 7V5h6v2' }),
        h('path', { d: 'M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12' }),
        h('path', { d: 'M10 11v6M14 11v6' }))
    }

    function PaneTitle({ children }) {
      return h('h2', {
        style: { fontSize: 14, fontWeight: 600, margin: 0, display: 'flex', gap: 6, alignItems: 'center' },
      },
        h('span', {
          style: { width: 6, height: 6, borderRadius: 3, background: color.accent, display: 'inline-block', flex: '0 0 auto' },
        }),
        children)
    }

    function Badge({ status }) {
      return h('span', {
        style: {
          fontSize: 11, padding: '1px 7px', borderRadius: 999,
          color: STATUS_COLOR[status] || color.muted,
          border: `1px solid ${STATUS_COLOR[status] || color.border}`,
          whiteSpace: 'nowrap',
        },
      }, status ? (STATUS_TEXT[status] ? t(STATUS_TEXT[status]) : status) : t('Unknown'))
    }

    function Chip({ children, tone, title }) {
      return h('span', {
        title: title || undefined,
        style: {
          fontSize: 10.5, padding: '1px 6px', borderRadius: 5,
          color: tone || color.muted,
          border: `1px solid ${tone || color.border}`,
          background: 'transparent',
          whiteSpace: 'nowrap',
          fontFamily: mono,
        },
      }, children)
    }

    function score(value) {
      return typeof value === 'number' ? value.toFixed(4) : '—'
    }

    function formatBytes(value) {
      const size = Number(value)
      if (!Number.isFinite(size) || size <= 0) return ''
      if (size < 1024) return `${Math.round(size)} B`
      if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`
      return `${(size / (1024 * 1024)).toFixed(1)} MB`
    }

    function shortId(value) {
      return value ? String(value).slice(0, 8) : '—'
    }

    function timeAgo(iso) {
      if (!iso) return '—'
      const delta = Date.now() - new Date(iso).getTime()
      if (!Number.isFinite(delta)) return '—'
      const seconds = Math.max(0, Math.round(delta / 1000))
      if (seconds < 60) return tt`${seconds}s ago`
      const minutes = Math.round(seconds / 60)
      if (minutes < 60) return tt`${minutes}m ago`
      const hours = Math.round(minutes / 60)
      if (hours < 24) return tt`${hours}h ago`
      return tt`${Math.round(hours / 24)}d ago`
    }

    function clockOf(value) {
      if (value === undefined || value === null) return '—'
      const date = typeof value === 'number' ? new Date(value < 1e12 ? value * 1000 : value) : new Date(value)
      if (Number.isNaN(date.getTime())) return '—'
      return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
    }

    /** Full timestamp: date + time (the evolution record must point at a specific day). */
    function dateTimeOf(value) {
      if (value === undefined || value === null) return '—'
      const date = typeof value === 'number' ? new Date(value < 1e12 ? value * 1000 : value) : new Date(value)
      if (Number.isNaN(date.getTime())) return '—'
      const pad = number => String(number).padStart(2, '0')
      return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
        + `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
    }

    function duration(seconds) {
      if (typeof seconds !== 'number' || !Number.isFinite(seconds)) return '—'
      const total = Math.max(0, Math.round(seconds))
      const minutes = Math.floor(total / 60)
      const rest = total % 60
      return minutes > 0 ? tt`${minutes}m ${rest}s` : tt`${rest}s`
    }

    /** Pasting the wrong thing (a UUID, some other ID) is more common than a dead key, so warn before saving. */
    function keyShapeWarning(value) {
      const key = String(value || '').trim()
      if (!key) return ''
      if (/^sk-[A-Za-z0-9_-]{16,}$/.test(key)) return ''
      if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(key)) {
        return t('This is a UUID, not an API key: DeepSeek keys start with sk-')
      }
      return t('DeepSeek API keys start with sk-: make sure you entered an API key, not another ID')
    }

    /** Failure reason: prefer status.json's error, then run.json's lastError.
     * Show it only when this run really failed or stopped -- lastError is persisted, and without
     * this gate a rerun would keep showing the previous round's error as its failure reason. */
    function failureMessage(run, status) {
      const state = (status && status.status) || (run && run.status) || ''
      if (state !== 'failed' && state !== 'stopped') return ''
      const error = (status && status.error) || (run && run.lastError) || null
      const message = typeof error === 'string' ? error : (error && error.message) || ''
      if (!message) return ''
      // Show it verbatim: the sidecar's error already carries the HTTP status and endpoint text, which beats a summary.
      return String(message).slice(0, 600)
    }

    function Progress({ iteration, max }) {
      const ratio = max > 0 ? Math.max(0, Math.min(1, iteration / max)) : 0
      return h('div', { style: { marginTop: 6 } },
        h('div', {
          style: { height: 6, borderRadius: 999, background: color.border, overflow: 'hidden' },
        }, h('div', {
          style: { width: `${ratio * 100}%`, height: '100%', background: color.accent, transition: 'width .4s ease' },
        })),
        h('div', { style: { ...mutedText, marginTop: 4 } }, tt`iteration ${iteration || 0} / ${max || 0} · ${Math.round(ratio * 100)}%`),
      )
    }

    const mutedText = { fontSize: 11, color: color.muted }
    function SectionHead({ children, extra }) {
      return h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, margin: '0 2px 6px' } },
        h('span', {
          style: { fontSize: 10.5, fontWeight: 600, letterSpacing: 0.4, color: color.muted, whiteSpace: 'nowrap' },
        }, children),
        h('div', { style: { flex: '1 1 auto', height: 1, background: color.border } }),
        extra || null)
    }

    /** Section title: the evolution record already had this shape (accent dot + 13px title); extracted for reuse in overview, task code and best result. */
    function SectionTitle({ children, extra }) {
      return h('div', {
        style: {
          display: 'flex', justifyContent: 'space-between', alignItems: 'center',
          gap: 8, margin: '4px 0 8px', minHeight: 22,
        },
      },
        h('h3', { style: { fontSize: 13, fontWeight: 600, margin: 0, display: 'flex', gap: 6, alignItems: 'center' } },
          h('span', { style: { width: 6, height: 6, borderRadius: 3, background: color.accent, display: 'inline-block' } }),
          children),
        extra || null)
    }

    const TUNE_COLLAPSED_KEY = 'openevolve.tuneCollapsed'

    function readTuneCollapsed() {
      // Collapsed by default: this card is a rarely used tuning entry point, and the status card above is what people read daily.
      try {
        if (typeof window === 'undefined' || !window.localStorage) return true
        const stored = window.localStorage.getItem(TUNE_COLLAPSED_KEY)
        return stored === null ? true : stored === '1'
      } catch (error) {
        return true
      }
    }

    function writeTuneCollapsed(value) {
      try {
        if (typeof window !== 'undefined' && window.localStorage) {
          window.localStorage.setItem(TUNE_COLLAPSED_KEY, value ? '1' : '0')
        }
      } catch (error) { /* When private mode blocks localStorage we simply do not remember it; collapsing still works */ }
    }

    /**
     * Collapse state is tracked per run and section.
     * Component instances are reused when switching runs and useState only computes its initial value on mount;
     * without the per-run split, run A's open state would bleed onto B (an unstarted A expanded shows B expanded too).
     */
    const openPrefs = new Map()
    function useRunOpen(key, runId, fallback) {
      const prefKey = `${runId || ''}::${key}`
      const [open, setOpen] = React.useState(() => (openPrefs.has(prefKey) ? openPrefs.get(prefKey) : fallback))
      React.useEffect(() => {
        // A manual toggle wins; otherwise follow this run's default --
        // the default arrives late (run data lands a beat after the click), so fallback must be a dependency too.
        setOpen(openPrefs.has(prefKey) ? openPrefs.get(prefKey) : fallback)
      }, [prefKey, fallback])
      const toggle = () => setOpen(value => {
        const next = !value
        openPrefs.set(prefKey, next)
        return next
      })
      return [open, toggle]
    }

    function SectionToggle({ collapsed, onClick, title }) {
      const [hover, setHover] = React.useState(false)
      return h('button', {
        type: 'button', onClick, title, 'aria-expanded': !collapsed,
        onMouseEnter: () => setHover(true),
        onMouseLeave: () => setHover(false),
        style: {
          flex: '0 0 auto', width: 20, height: 20, padding: 0, borderRadius: 6, cursor: 'pointer',
          display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
          color: hover ? color.text : color.muted,
          background: hover ? color.hover : 'transparent',
          border: `1px solid ${hover ? color.border : 'transparent'}`,
        },
      }, h('svg', {
        width: 12, height: 12, viewBox: '0 0 12 12',
        style: { display: 'block', transform: collapsed ? 'rotate(-90deg)' : 'none', transition: 'transform .15s ease' },
        'aria-hidden': 'true',
      }, h('path', {
        d: 'M3 4.5 L6 7.5 L9 4.5',
        fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round',
      })))
    }
    // Three params share one row: a single segmented box (label + value), not three separately bordered boxes.
    // The save button sits on the right; while running it becomes "stop to edit".
    const tuneBar = {
      flex: '1 1 auto', minWidth: 0, display: 'flex', alignItems: 'center', height: 30,
      borderRadius: 8, border: `1px solid ${color.border}`, background: 'rgba(127,127,127,.07)',
      overflow: 'hidden',
    }
    // grow gives long decimals like the target score more width; iterations and interval get one share each.
    const tuneCell = (first, grow = 1) => ({
      flex: `${grow} 1 0`, minWidth: 0, display: 'flex', alignItems: 'center', gap: 3, padding: '0 6px',
      height: '100%', borderLeft: first ? 'none' : `1px solid ${color.border}`,
    })
    const tuneFieldLabel = { flex: '0 0 auto', fontSize: 9, color: color.muted, whiteSpace: 'nowrap' }
    const tuneInput = {
      flex: '1 1 auto', minWidth: 0, width: '100%', height: '100%', padding: 0,
      border: 'none', background: 'transparent', outline: 'none', textAlign: 'right',
      fontSize: 11, fontFamily: mono, color: color.text, fontVariantNumeric: 'tabular-nums',
    }
    const tuneValueText = {
      flex: '1 1 auto', minWidth: 0, textAlign: 'right', fontSize: 11.5,
      color: color.text, fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap',
      overflow: 'hidden', textOverflow: 'ellipsis',
    }

    function Field({ label, children }) {
      return h('div', { style: { display: 'flex', gap: 8, marginBottom: 4, fontSize: 12 } },
        h('span', { style: { color: color.muted, minWidth: 76 } }, label),
        h('span', { style: { color: color.text, flex: 1, wordBreak: 'break-word' } }, children),
      )
    }

    function Button({ children, onClick, disabled, tone, small, title }) {
      const [hover, setHover] = React.useState(false)
      const primary = tone === 'primary'
      const danger = tone === 'danger'
      const active = hover && !disabled
      return h('button', {
        type: 'button',
        onClick,
        disabled,
        title,
        onMouseEnter: () => setHover(true),
        onMouseLeave: () => setHover(false),
        style: {
          fontSize: small ? 11 : 12,
          fontWeight: 500,
          lineHeight: '18px',
          padding: small ? '4px 10px' : '6px 14px',
          borderRadius: 8,
          cursor: disabled ? 'default' : 'pointer',
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 4,
          flex: '0 0 auto',
          whiteSpace: 'nowrap',
          border: `1px solid ${primary ? color.accent : danger ? color.bad : color.border}`,
          background: primary
            ? (active ? color.accentHover || color.accent : color.accent)
            : active ? color.hover : 'transparent',
          color: primary ? color.onAccent : danger ? color.bad : color.text,
          opacity: disabled ? 0.45 : active || primary ? 1 : 0.9,
          transition: 'background 120ms ease, opacity 120ms ease',
        },
      }, children)
    }

    /* ------------------------------------------------------------- code block */

    /** Source block with line numbers, copy and collapse. */
    function CodeBlock({ text, maxHeight = 320, label }) {
      const [copied, setCopied] = React.useState(false)
      const source = typeof text === 'string' ? text : ''
      const lines = source.split('\n')
      if (lines.length && lines[lines.length - 1] === '') lines.pop()

      const copy = async () => {
        try {
          await navigator.clipboard.writeText(source)
          setCopied(true)
          setTimeout(() => setCopied(false), 1500)
        } catch (error) {
          reportUiError(tt`Copy failed: ${(error && error.message) || error}`)
        }
      }

      return h('div', { style: { border: `1px solid ${color.border}`, borderRadius: 8, overflow: 'hidden', marginTop: 6, background: color.canvas } },
        h('div', {
          style: {
            display: 'flex', justifyContent: 'space-between', alignItems: 'center',
            padding: '4px 8px', background: color.surface, borderBottom: `1px solid ${color.border}`,
          },
        },
          h('span', { style: { ...mutedText, fontFamily: mono } }, tt`${label || t('Code')} · ${lines.length} lines`),
          h(Button, { small: true, onClick: copy }, copied ? t('Copied') : t('Copy')),
        ),
        h('div', { style: { display: 'flex', maxHeight, overflow: 'auto', background: color.canvas } },
          h('div', {
            'aria-hidden': true,
            style: {
              padding: '6px 6px 6px 8px', textAlign: 'right', color: color.muted,
              fontFamily: mono, fontSize: 10.5, lineHeight: 1.6, userSelect: 'none',
              borderRight: `1px solid ${color.border}`, background: color.canvas, minWidth: 34,
            },
          }, lines.map((_, index) => h('div', { key: `ln${index}` }, index + 1))),
          h('pre', {
            style: {
              margin: 0, padding: '6px 10px', fontFamily: mono, fontSize: 10.5, lineHeight: 1.6,
              whiteSpace: 'pre', color: color.text, background: color.canvas,
            },
          }, source),
        ),
      )
    }

    /* -------------------------------------------------------- self check view */

    /** Self-check details: one line by default; expands on failure and can be opened when there are only warnings. */
    function SelfCheck({ validation, defaultOpen, runId, validating }) {
      const checks = (validation && validation.checks) || []
      const levelOf = check => check.level || (check.ok ? 'ok' : 'fail')
      const failed = checks.filter(check => levelOf(check) === 'fail').length
      const warned = checks.filter(check => levelOf(check) === 'warn').length
      const ok = Boolean(validation && validation.ok)
      const [open, setOpen] = React.useState(Boolean(defaultOpen) && (failed > 0 || warned > 0))
      React.useEffect(() => {
        setOpen(Boolean(defaultOpen) && (failed > 0 || warned > 0))
      }, [runId, ok, failed, warned, defaultOpen])

      if (!validation) {
        return h('div', { style: { ...card, ...mutedText } },
          validating ? t('Running self-check...') : t('No self-check record yet.'))
      }

      const tone = failed > 0 ? color.bad : (warned > 0 ? color.warn : color.accent)
      const summary = failed > 0
        ? tt`✗ Self-check ${checks.length - failed}/${checks.length} passed`
        : (warned > 0 ? tt`! Self-check ${checks.length}/${checks.length} passed · ${warned} warnings` : tt`✓ Self-check ${checks.length}/${checks.length} passed`)
      const hint = failed > 0
        ? t('Fix the items marked fail below, then run the self-check again')
        : (warned > 0 ? t('You can run, but items marked warn will reduce the effective iterations of this run') : null)

      return h('div', { style: { ...card, padding: '8px 10px' } },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
          h('span', {
            style: {
              display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 11.5,
              color: tone, border: `1px solid ${tone}`, borderRadius: 999, padding: '2px 9px',
            },
          }, summary),
          hint ? h('span', { style: mutedText }, hint) : h('span', { style: mutedText }, timeAgo(validation.at)),
          validating
            ? h('span', { style: { ...mutedText, color: color.accent, whiteSpace: 'nowrap' } }, t('Re-running self-check...'))
            : null,
          h('span', { style: { flex: 1 } }),
          h(Button, { small: true, onClick: () => setOpen(value => !value) }, open ? t('Hide details') : t('Details')),
        ),
        open
          ? h('div', { style: { marginTop: 8, display: 'flex', flexDirection: 'column', gap: 3 } },
            checks.map(check => {
              const level = levelOf(check)
              const rowTone = level === 'fail' ? color.bad : (level === 'warn' ? color.warn : color.text)
              const mark = level === 'fail' ? '✗' : (level === 'warn' ? '!' : '✓')
              return h('div', {
                key: check.id,
                style: { display: 'flex', gap: 8, fontSize: 11, alignItems: 'baseline', color: rowTone },
              },
                h('span', { style: { color: rowTone, minWidth: 12 } }, mark),
                h('span', { style: { minWidth: 88, color: color.muted } }, check.label),
                h('span', { style: { flex: 1, wordBreak: 'break-word' } }, String(check.detail || '')),
              )
            }))
          : null,
      )
    }

    /** Event stream list: both columns share one style so they never look different. */
    /**
     * Previous attempts: every rerun archives the whole previous workspace to .dsh/attempts/<stamp>/.
     * Collapsed by default -- the current attempt is what people watch, digging through old ones is rare; the archive is read only when expanded.
     */
    function AttemptsSection({ runId, count }) {
      const [open, toggleOpen] = useRunOpen('attempts', runId, false)
      const [state, setState] = React.useState({ loading: false, error: null, attempts: null })
      React.useEffect(() => {
        if (!open) return undefined
        let cancelled = false
        setState(previous => ({ ...previous, loading: true, error: null }))
        request(`/runs/${encodeURIComponent(runId)}/attempts`)
          .then(result => {
            if (!cancelled) setState({ loading: false, error: null, attempts: result.attempts || [] })
          })
          .catch(error => {
            if (!cancelled) setState({ loading: false, error: error.message, attempts: null })
          })
        return () => {
          cancelled = true
        }
      }, [open, runId])

      const attempts = state.attempts || []
      const total = state.attempts === null ? (count || 0) : attempts.length
      const summary = total > 0 ? ` ${total}` : ''
      const empty = h('div', { style: { ...mutedText, padding: '8px 0 2px' } },
        t('No archived attempts yet. Clicking "Start evolution" to rerun moves the previous workspace here.'))
      return h('div', { style: { marginTop: 14 } },
        h(SectionTitle, {
          extra: h(SectionToggle, {
            collapsed: !open,
            onClick: toggleOpen,
            title: open ? t('Collapse previous attempts') : t('Expand previous attempts'),
          }),
        }, tt`Previous attempts${summary}`),
        open
          ? state.loading
            ? h('div', { style: { ...mutedText, padding: '8px 0' } }, t('Loading...'))
            : state.error
              ? h('div', { style: { padding: '8px 0', fontSize: 11.5, color: color.bad } }, tt`Cannot read archive: ${state.error}`)
              : attempts.length === 0
                ? empty
                : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6, marginTop: 8 } },
                  ...attempts.map(item => h('div', {
                    key: item.stamp,
                    style: { ...card, marginBottom: 0, padding: '8px 10px' },
                  },
                    h('div', { style: { display: 'flex', justifyContent: 'space-between', gap: 8, fontSize: 11.5 } },
                      h('span', { style: { fontWeight: 600 } },
                        item.checkpoint ? tt`iteration ${item.checkpoint.iteration} checkpoint` : t('Attempt without a checkpoint')),
                      h('span', { style: { color: color.caption } }, dateTimeOf(item.archivedAt) || item.stamp)),
                    h('div', { style: { ...mutedText, marginTop: 3 } },
                      `${item.events} events · ${item.programs} programs${item.checkpoints ? ` · ${item.checkpoints} checkpoints` : ''} · ${item.reason || 'rerun'}`),
                    h('div', {
                      style: { ...mutedText, marginTop: 2, fontFamily: mono, fontSize: 10 },
                    }, item.path))))
          : null)
    }

    function EventList({ events, limit }) {
      const all = (events || []).slice()
      if (all.length === 0) return h('div', { style: mutedText }, t('No events yet.'))
      const keep = Number(limit) > 0 ? Number(limit) : all.length
      const rows = all.slice(-keep).reverse()
      return h('div', {
        style: {
          display: 'flex', flexDirection: 'column',
          border: `1px solid ${color.border}`, borderRadius: 8, overflow: 'hidden',
        },
      }, rows.map((event, index) => {
        const tone = EVENT_TONE[event.type] || color.muted
        return h('div', {
          key: event.seq,
          style: {
            display: 'flex', gap: 8, alignItems: 'baseline', padding: '5px 9px',
            fontSize: 11,
            background: event.type === 'new_best'
              ? color.accentSoft
              : (index % 2 === 0 ? color.surface : 'transparent'),
            borderTop: index === 0 ? 'none' : `1px solid ${color.border}`,
          },
        },
          h('span', {
            style: {
              width: 6, height: 6, borderRadius: 3, flex: '0 0 auto',
              background: tone, transform: 'translateY(-1px)',
            },
          }),
          h('span', { style: { color: color.muted, minWidth: 26, fontFamily: mono } }, `#${event.seq}`),
          h('span', {
            style: { flex: 1, color: event.type === 'new_best' ? color.accent : color.text },
          }, describeEvent(event)),
          h('span', {
            style: { color: color.text, fontFamily: mono, fontSize: 10.5, whiteSpace: 'nowrap' },
          }, dateTimeOf(event.at || event.ts)),
        )
      }))
    }

    /** Small segmented control: consistent styling, the selected item gets an accent outline instead of plain text buttons. */
    function Segmented({ value, options, onChange }) {
      return h('div', {
        style: {
          display: 'inline-flex', padding: 2, borderRadius: 999, gap: 2,
          background: color.hover, border: `1px solid ${color.border}`,
        },
      }, options.map(option => {
        const selected = option.value === value
        return h('button', {
          key: option.value,
          type: 'button',
          onClick: () => onChange(option.value),
          style: {
            border: 'none', borderRadius: 999, cursor: 'pointer', padding: '3px 11px',
            fontSize: 11, fontFamily: 'inherit', lineHeight: 1.5,
            fontWeight: selected ? 600 : 400,
            color: selected ? color.accent : color.muted,
            background: selected ? color.surface : 'transparent',
            boxShadow: selected ? `0 0 0 1px ${color.accent} inset` : 'none',
            transition: 'background 120ms ease, color 120ms ease',
          },
        }, option.label)
      }))
    }

    /* ------------------------------------------------------------ best program */

    function BestBlock({ runId, best, defaultOpen }) {
      const [open, toggleOpen] = useRunOpen('best', runId, Boolean(defaultOpen))
      const code = useFetched(runId ? `/runs/${encodeURIComponent(runId)}/best` : null, Boolean(runId && open))
      if (!best) return null
      const metrics = best.metrics || {}
      const metricKeys = Object.keys(metrics).filter(key => typeof metrics[key] === 'number')
      // When evaluation fails, OpenEvolve's metrics carry error (a string reason, or its own error count),
      // and the score is usually the evaluator's failure sentinel (e.g. -1e6). Such a number explains nothing and must not be shown as a result.
      const reason = typeof metrics.error === 'string' && metrics.error.trim() ? metrics.error.trim() : ''
      const unusable = Boolean(reason) || metrics.feasible === false || typeof metrics.error === 'number'

      return h('div', { style: card },
        h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 8 } },
          h('div', null,
            h('div', { style: mutedText }, unusable ? t('Best program (evaluation failed)') : t('Current best score')),
            unusable
              ? h('div', { style: { fontSize: 16, fontWeight: 700, color: color.bad, lineHeight: 1.3 } },
                metrics.feasible === false && !reason ? t('Constraints not satisfied') : t('No usable score'))
              : h('div', { style: { fontSize: 22, fontWeight: 700, color: color.accent, fontFamily: mono, lineHeight: 1.2 } },
                score(best.score)),
          ),
          h(Button, { small: true, onClick: toggleOpen }, open ? t('Hide code') : t('Show code')),
        ),
        h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 6 } },
          best.iterationFound != null ? h(Chip, null, tt`iteration ${best.iterationFound}`) : null,
          best.generation != null ? h(Chip, null, tt`generation ${best.generation}`) : null,
          best.island != null ? h(Chip, null, tt`island ${best.island}`) : null,
          best.programId ? h(Chip, { title: best.programId }, shortId(best.programId)) : null,
        ),
        metricKeys.length
          ? h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 6 } },
            metricKeys.map(key => h(Chip, { key, title: `metrics.${key}` },
              `${key} ${typeof metrics[key] === 'number' ? metrics[key].toFixed(4) : metrics[key]}`)))
          : null,
        unusable
          ? h('div', {
            style: {
              marginTop: 8, fontSize: 11, lineHeight: 1.6, color: color.bad,
              whiteSpace: 'pre-wrap', maxHeight: 160, overflow: 'auto',
            },
          },
          reason
            ? reason.slice(0, 600)
            : t('The evaluator returned no score (OpenEvolve records it as error). This program cannot be a starting point, and it does not reflect the real quality of the task.'))
          : null,
        open
          ? (code.loading
            ? h('div', { style: mutedText }, t('Loading code...'))
            : code.error
              ? h('div', { style: { color: color.bad, fontSize: 11 } }, tt`Failed to load code: ${code.error}`)
              : code.data && code.data.code
                ? h(CodeBlock, { text: code.data.code, maxHeight: 380, label: t('Best program') })
                : h('div', { style: mutedText }, t('This run did not save the best code.')))
          : null,
      )
    }

    /* -------------------------------------------------------------- iterations */

    function metricsChips(metrics) {
      const entries = Object.entries(metrics || {}).filter(([, value]) => typeof value === 'number')
      return entries.map(([key, value]) => h(Chip, { key }, `${key} ${value.toFixed(4)}`))
    }

    function RoundCard({ runId, round, expanded, onToggle, skipReason, focusId, onFocus }) {
      const errors = round.items.filter(item => item.metrics && item.metrics.error)
      const focused = focusId && round.items.some(item => item.id === focusId)
      const multi = round.items.length > 1

      const parentChip = parentId => {
        const known = round.byId.has(parentId)
        return h(Chip, {
          tone: known ? color.accent : undefined,
          title: known ? tt`Parent ${parentId} (click to locate)` : tt`Parent ${parentId} (this run has no record of that program)`,
          onClick: known ? () => onFocus(parentId) : undefined,
          style: known ? { cursor: 'pointer' } : undefined,
        }, tt`parent #${shortId(parentId)}`)
      }

      if (round.items.length === 0) {
        return h('div', {
          style: {
            border: `1px dashed ${color.border}`, borderRadius: 8, padding: '7px 10px',
            fontSize: 11.5, color: color.muted, display: 'flex', gap: 8, alignItems: 'baseline',
          },
        },
          h('span', { style: { fontWeight: 600, minWidth: 58 } }, tt`iteration ${round.iteration}`),
          h('span', null, skipReason
            ? tt`No candidate produced -- ${explainReason(skipReason) || t('OpenEvolve skipped this iteration')} (raw record: ${skipReason})`
            : t('No valid candidate produced -- the model returned no usable code this iteration, so OpenEvolve skipped it (see the event stream for the reason).')),
        )
      }

      // Key facts (program id, score, generation, island, delta) stay on the iteration header instead of being pushed below.
      const ranked = round.items.slice().sort((a, b) => (Number(b.score) || 0) - (Number(a.score) || 0))
      const lead = ranked[0]
      const leadParentScore = lead.parentId ? round.byId.get(lead.parentId) : undefined
      const leadDelta = typeof lead.score === 'number' && typeof leadParentScore === 'number'
        ? lead.score - leadParentScore
        : null
      const leadError = Boolean(lead.metrics && (lead.metrics.error || lead.metrics.feasible === false))

      return h('div', {
        style: {
          border: `1px solid ${focused ? color.accent : color.border}`, borderRadius: 8, padding: '8px 10px',
          background: color.surface, transition: 'border-color 160ms ease',
        },
      },
        h('div', { style: { display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'baseline' } },
          h('div', { style: { display: 'flex', gap: 6, alignItems: 'baseline', flexWrap: 'wrap', minWidth: 0 } },
            h('span', { style: { fontWeight: 600, fontSize: 12, minWidth: 58 } }, tt`iteration ${round.iteration}`),
            round.iteration === 0 ? h(Chip, null, t('Seed program')) : null,
            h('span', {
              title: tt`program id ${lead.id}`,
              style: { fontFamily: mono, fontSize: 11, color: color.muted },
            }, `#${shortId(lead.id)}`),
            h(Chip, { tone: leadError ? color.bad : color.accent }, leadError ? t('Failed') : score(lead.score)),
            leadDelta !== null
              ? h(Chip, { tone: leadDelta > 0 ? color.accent : (leadDelta < 0 ? color.bad : color.muted) }, `Δ ${leadDelta > 0 ? '+' : ''}${leadDelta.toFixed(4)}`)
              : null,
            lead.parentId ? parentChip(lead.parentId) : null,
            lead.generation != null ? h(Chip, null, tt`generation ${lead.generation}`) : null,
            lead.island != null ? h(Chip, null, tt`island ${lead.island}`) : null,
            multi ? h(Chip, null, tt`${round.items.length} programs`) : null,
            errors.length ? h(Chip, { tone: color.bad }, tt`${errors.length} failed`) : null,
          ),
          h(Button, { small: true, onClick: onToggle }, expanded ? t('Collapse') : t('Expand')),
        ),
        round.items.map(item => {
          const error = item.metrics && (
            item.metrics.error || (item.metrics.feasible === false ? t('Constraints not satisfied (feasible = false)') : '')
          )
          const parentScore = item.parentId ? round.byId.get(item.parentId) : undefined
          const delta = typeof item.score === 'number' && typeof parentScore === 'number'
            ? item.score - parentScore
            : null
          return h('div', {
            key: item.id,
            id: `oe-prog-${item.id}`,
            style: { marginTop: 6, borderTop: `1px solid ${color.border}`, paddingTop: 6 },
          },
            // The per-program info for single-program rounds is already on the header row; do not repeat it here.
            multi
              ? h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' } },
                h('span', {
                  title: tt`program id ${item.id}`,
                  style: { fontFamily: mono, fontSize: 11, color: color.muted },
                }, `#${shortId(item.id)}`),
                h(Chip, { tone: error ? color.bad : color.text }, error ? t('Failed') : score(item.score)),
                item.generation != null ? h(Chip, null, tt`generation ${item.generation}`) : null,
                item.island != null ? h(Chip, null, tt`island ${item.island}`) : null,
                item.parentId ? parentChip(item.parentId) : null,
                delta !== null ? h(Chip, { tone: delta > 0 ? color.accent : (delta < 0 ? color.bad : color.muted) }, `Δ ${delta > 0 ? '+' : ''}${delta.toFixed(4)}`) : null,
                h('span', { style: { fontFamily: mono, color: color.text } }, dateTimeOf(item.timestamp)),
              )
              : null,
            error
              ? h('div', { style: { fontSize: 11, marginTop: 4, color: color.bad, wordBreak: 'break-word' } },
                String(error).slice(0, 400))
              : null,
            h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: multi ? 4 : 0, alignItems: 'center' } },
              multi ? null : h('span', { style: { fontFamily: mono, color: color.text } }, dateTimeOf(item.timestamp)),
              metricsChips(item.metrics)),
            expanded
              ? (item.fromEvents || !item.codeBytes
                ? h('div', { style: { ...mutedText, marginTop: 6 } }, t('This run did not record the code for that program.'))
                : h(RoundCode, { runId, programId: item.id, codeBytes: item.codeBytes }))
              : null,
          )
        }),
      )
    }

    function RoundCode({ runId, programId, codeBytes }) {
      const record = useFetched(`/runs/${encodeURIComponent(runId)}/programs/${encodeURIComponent(programId)}`, true)
      if (record.loading) return h('div', { style: { ...mutedText, marginTop: 6 } }, t('Loading code...'))
      if (record.error) return h('div', { style: { color: color.bad, fontSize: 11, marginTop: 6 } }, tt`Failed to load code: ${record.error}`)
      if (!record.data || !record.data.code) {
        return h('div', { style: { ...mutedText, marginTop: 6 } },
          codeBytes ? t('The code for this program was not written to disk (older run).') : t('This run did not record the code for that program.'))
      }
      return h(CodeBlock, { text: record.data.code, maxHeight: 300, label: tt`iteration ${record.data.iteration} · generation ${record.data.generation}` })
    }

    /**
     * Program list: prefer programs.jsonl (it has code); fall back to the event stream when older runs did not write it
     * (scores and lineage per iteration still show, just without code).
     */
    function buildProgramList(programs, events) {
      const recorded = programs || []
      if (recorded.length > 0) return recorded
      return (events || [])
        .filter(event => event && event.type === 'program_evaluated')
        .map(event => ({
          id: event.programId,
          parentId: event.parentId,
          iteration: event.iteration,
          generation: event.generation,
          island: event.island,
          score: event.score,
          metrics: event.metrics,
          changes: event.changes,
          timestamp: event.at || event.ts,
          codeBytes: 0,
          fromEvents: true,
        }))
    }

    /** One piece of task code (seed program / evaluator): expandable, editable; saving voids approval and reruns the self-check. */
    function CodeSection({ runId, name, label, hint, started, live, onSaved, first, validating }) {
      const file = useFetched(
        runId ? `/runs/${encodeURIComponent(runId)}/file?name=${encodeURIComponent(name)}` : null,
        Boolean(runId),
      )
      const text = file.data && typeof file.data.text === 'string' ? file.data.text : ''
      // Collapsed by default for runs that already started (people read results); expanded before the first run, when the code most needs checking.
      const [open, toggleOpen] = useRunOpen(`code:${name}`, runId, !started)
      const [draft, setDraft] = React.useState(null)
      const [confirming, setConfirming] = React.useState(false)
      const [saving, setSaving] = React.useState(false)
      const [error, setError] = React.useState(null)
      React.useEffect(() => {
        // Switching runs or a changed file after saving exits editing, so A's draft cannot be saved onto B.
        setDraft(null)
        setConfirming(false)
        setError(null)
      }, [runId, name, text])
      const body = text.endsWith('\n') ? text.slice(0, -1) : text
      const lines = body ? body.split('\n').length : 0
      const editing = draft !== null
      const beginEdit = () => {
        if (started) setConfirming(true)
        else setDraft(text)
      }
      const leaveEdit = () => setDraft(null)
      const save = async () => {
        setSaving(true)
        setError(null)
        try {
          const result = await post(`/runs/${encodeURIComponent(runId)}/file`, { name, text: draft })
          setDraft(null)
          if (onSaved) onSaved(result)
        } catch (problem) {
          setError(problem.message)
        } finally {
          setSaving(false)
        }
      }
      return h('div', { style: { marginTop: first ? 2 : 10 } },
        h(SectionHead, {
          extra: h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flex: '0 0 auto' } },
            file.error
              ? h('span', { style: { fontSize: 10, color: color.bad, whiteSpace: 'nowrap' } }, t('Unreadable'))
              : (file.loading && !text
                ? h('span', { style: { fontSize: 10, color: color.muted, whiteSpace: 'nowrap' } }, t('Loading...'))
                : null),
            live
              ? h('span', { style: { fontSize: 10, color: color.muted, whiteSpace: 'nowrap' } }, t('Read-only while running'))
              : h(Button, {
                small: true,
                disabled: !editing && (file.loading || !text),
                onClick: () => {
                  if (editing) leaveEdit()
                  else beginEdit()
                },
                title: started ? t('Editing the code archives the current workspace to "Previous attempts"') : t('Saving requires a new self-check and approval'),
              }, editing ? t('Cancel edit') : (started ? t('Edit...') : t('Edit'))),
            h(SectionToggle, {
              collapsed: !open,
              onClick: toggleOpen,
              title: open ? tt`Collapse ${label}` : tt`Expand ${label}`,
            })),
        }, label),
        confirming && !editing
          ? h('div', {
            style: {
              marginTop: 6, padding: '9px 11px', borderRadius: 8,
              border: `1px solid ${color.warnLine}`, background: color.warnSoft,
              fontSize: 11.5, lineHeight: 1.65, color: color.text,
            },
          },
            h('div', { style: { fontWeight: 600, color: color.warn, marginBottom: 2 } }, t('This run has already started')),
            h('div', null,
              t('Editing the code starts a new attempt: the current checkpoints, event stream, program records and logs are archived to "Previous attempts", old checkpoints can no longer be resumed, and the approval and self-check result are both voided. After saving you must run the self-check and approve again.')),
            h('div', { style: { display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 8 } },
              h(Button, { small: true, onClick: () => setConfirming(false) }, t('Cancel')),
              h(Button, {
                small: true, tone: 'primary',
                onClick: () => {
                  setConfirming(false)
                  setDraft(text)
                },
              }, t('Continue editing'))))
          : null,
        open
          ? (editing
            ? h('div', null,
              h('textarea', {
                value: draft,
                spellCheck: false,
                onChange: event => setDraft(event.target.value),
                style: {
                  width: '100%', boxSizing: 'border-box', minHeight: 320, resize: 'vertical', tabSize: 4,
                  fontFamily: mono, fontSize: 11.5, lineHeight: 1.65, color: color.text, background: color.canvas,
                  border: `1px solid ${color.accent}`, borderRadius: 8, padding: '8px 10px', outline: 'none',
                },
              }),
              h('div', { style: { display: 'flex', alignItems: 'flex-start', gap: 10, marginTop: 6 } },
                h('div', { style: { ...mutedText, lineHeight: 1.55, flex: '1 1 auto' } },
                  error
                    ? h('span', { style: { color: color.bad } }, error)
                    : (validating ? t('Saved, re-running self-check...') : hint)),
                h('div', { style: { display: 'flex', gap: 8, flex: '0 0 auto' } },
                  h(Button, { small: true, onClick: () => { leaveEdit(); setError(null) } }, t('Cancel')),
                  h(Button, { small: true, tone: 'primary', disabled: saving, onClick: save },
                    saving ? t('Saving...') : t('Save and re-run self-check')))))
            : (file.error
              ? h('div', { style: { ...card, padding: '8px 10px', color: color.bad, fontSize: 11.5 } }, tt`Cannot read ${label}: ${file.error}`)
              : h(CodeBlock, { text, maxHeight: 320, label: name })))
          : null)
    }

    /** Task code: seed program and evaluator. They belong to the task definition, so they follow the task page instead of the run monitor in the right pane. */
    function TaskCode({ runId, run, status, live, onSaved, validating }) {
      const started = Boolean(run && run.lastRun)
        || Boolean(status && (Number(status.iteration) > 0 || (status.skipped && status.skipped.length)))
      return h('div', null,
        h(SectionTitle, {
          extra: h('span', { style: { ...mutedText, whiteSpace: 'nowrap' } },
            live ? t('Read-only while running') : (started ? t('Editing archives the current attempt') : t('Editable before start'))),
        }, t('Task code')),
        h('div', { style: { ...card, padding: '8px 12px 12px' } },
          h(CodeSection, {
            runId, name: 'initial_program.py', label: t('Seed program'), live, started, onSaved, first: true, validating,
            hint: t('Only the region between EVOLVE-BLOCK-START and EVOLVE-BLOCK-END is rewritten by OpenEvolve, so both markers must stay.'),
          }),
          h(CodeSection, {
            runId, name: 'evaluator.py', label: t('Evaluator'), live, started, onSaved, validating,
            hint: t('The evaluator defines how the score is computed; after editing it, earlier scores are no longer comparable.'),
          })))
    }

    /** Per-iteration evolution record: 0..current, missing iterations are marked explicitly. */
    function Timeline({ runId, overview, programs, events, hasRecords, limit }) {
      const [openIds, setOpenIds] = React.useState(() => new Set())
      const [focusId, setFocusId] = React.useState(null)
      React.useEffect(() => {
        // Iteration numbers only mean something within one run: switching runs drops the expanded rounds and highlights.
        setOpenIds(new Set())
        setFocusId(null)
      }, [runId])
      const list = buildProgramList(programs, events)
      const lastIteration = Math.max(
        (overview && overview.iteration) || 0,
        ...list.map(item => Number(item.iteration) || 0),
      )
      const byIteration = new Map()
      for (const item of list) {
        const key = Number(item.iteration) || 0
        if (!byIteration.has(key)) byIteration.set(key, [])
        byIteration.get(key).push(item)
      }
      const byId = new Map(list.map(item => [item.id, item.score]))
      const roundOfId = new Map(list.map(item => [item.id, Number(item.iteration) || 0]))
      const skipReasons = new Map()
      for (const event of events || []) {
        if (event && event.type === 'round_skipped' && event.iteration != null) {
          skipReasons.set(Number(event.iteration), event.reason || '')
        }
      }
      const phase = overview && overview.status
      if (!phase) {
        return h('div', { style: mutedText }, t('Loading...'))
      }
      if (phase === 'draft' || phase === 'validated' || phase === 'awaiting_approval') {
        return h('div', { style: mutedText },
          t('Evolution has not started yet: after approval, every program, metric and piece of code will be listed here by iteration.'))
      }
      const rounds = []
      for (let index = 0; index <= lastIteration; index += 1) {
        rounds.push({ iteration: index, items: byIteration.get(index) || [], byId })
      }
      rounds.reverse()

      const toggle = id => {
        setOpenIds(previous => {
          const next = new Set(previous)
          if (next.has(id)) next.delete(id)
          else next.add(id)
          return next
        })
      }

      // A parent may live in another iteration: locating it expands that iteration, scrolls to the program and highlights it.
      const focus = programId => {
        const iteration = roundOfId.get(programId)
        setFocusId(programId)
        if (iteration === undefined) return
        setOpenIds(previous => {
          const next = new Set(previous)
          next.add(iteration)
          return next
        })
        setTimeout(() => {
          const node = document.getElementById(`oe-prog-${programId}`)
          if (node && node.scrollIntoView) node.scrollIntoView({ block: 'center', behavior: 'smooth' })
        }, 60)
      }

      // The right pane only shows the latest iterations; the full history is under "Evolution history" in the left column.
      const keep = Number(limit) > 0 ? Number(limit) : rounds.length
      const shown = rounds.slice(0, keep)
      const hidden = rounds.length - shown.length

      return h('div', null,
        !hasRecords && list.length > 0
          ? h('div', { style: { ...mutedText, marginBottom: 8 } },
            t('This run predates per-iteration records: rounds and metrics come from the event stream, and only the best code was kept; new runs save code for every iteration.'))
          : null,
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
          shown.map(round => h(RoundCard, {
            key: round.iteration,
            runId,
            round,
            skipReason: skipReasons.get(round.iteration) || null,
            expanded: openIds.has(round.iteration),
            onToggle: () => toggle(round.iteration),
            focusId,
            onFocus: focus,
          }))),
        hidden > 0
          ? h('div', { style: { ...mutedText, marginTop: 8 } },
            tt`Only the latest ${shown.length} of ${rounds.length} iterations are shown here; earlier ones are under "Evolution history" in the left column.`)
          : null,
      )
    }

    /**
     * Horizontal evolution tree: root on the left, children grow to the right. Each node shows iteration / program id / score;
     * parents and children are joined with bezier curves, and siblings of the same parent are ordered by iteration.
     */
    function EvolutionTree({ list, hasRecords }) {
      const nodes = (list || []).filter(item => item && item.id)
      if (nodes.length === 0) {
        return h('div', { style: mutedText }, t('No programs to draw a tree from yet.'))
      }

      const byId = new Map(nodes.map(item => [item.id, item]))
      const childrenOf = new Map()
      const roots = []
      for (const item of nodes) {
        const parent = item.parentId && byId.get(item.parentId)
        if (parent) {
          if (!childrenOf.has(parent.id)) childrenOf.set(parent.id, [])
          childrenOf.get(parent.id).push(item)
        } else {
          roots.push(item)
        }
      }
      const byOrder = (a, b) => (Number(a.iteration) || 0) - (Number(b.iteration) || 0)
        || (Number(b.score) || 0) - (Number(a.score) || 0)

      const CARD_H = 40
      const ROW_GAP = 54
      const NODE_W = 158
      const COL_SPACE = 32

      const textWidth = (text, size) => {
        let total = 0
        for (const ch of String(text ?? '')) {
          total += /[\u2e80-\u9fff\uff00-\uffef]/.test(ch) ? size : size * 0.56
        }
        return total
      }
      const labelOf = node => `iteration ${node.iteration}${node.island != null ? ` · island ${node.island}` : ''}`
      // Node width adapts to content: "iteration 1234", longer scores and bigger island numbers no longer wrap.
      const NODE_WIDTH = Math.max(NODE_W, ...nodes.map(node => Math.ceil(Math.max(
        textWidth(labelOf(node), 10) + 6 + textWidth(score(node.score), 11.5),
        textWidth(`#${shortId(node.id)}`, 10.5),
      ) + 18)))
      const COL_GAP = NODE_WIDTH + COL_SPACE

      const placed = new Set()
      const layout = []
      let rows = 0
      let maxDepth = 0
      const visit = (node, depth) => {
        if (placed.has(node.id)) return null
        placed.add(node.id)
        if (depth > maxDepth) maxDepth = depth
        const kids = (childrenOf.get(node.id) || []).slice().sort(byOrder)
        const kidRows = kids.map(kid => visit(kid, depth + 1)).filter(row => row !== null)
        let row
        if (kidRows.length === 0) {
          row = rows
          rows += 1
        } else {
          row = (kidRows[0] + kidRows[kidRows.length - 1]) / 2
        }
        layout.push({ node, depth, row })
        return row
      }
      for (const root of roots.slice().sort(byOrder)) visit(root, 0)
      for (const item of nodes.slice().sort(byOrder)) if (!placed.has(item.id)) visit(item, 0)

      const width = (maxDepth + 1) * COL_GAP
      const height = Math.max(rows * ROW_GAP, CARD_H + 8)
      const bestScore = Math.max(...nodes.map(item => (
        typeof item.score === 'number' && !(item.metrics && (item.metrics.error || item.metrics.feasible === false))
          ? item.score
          : -Infinity
      )))
      const positionOf = new Map(layout.map(entry => [entry.node.id, entry]))
      const centerY = entry => entry.row * ROW_GAP + ROW_GAP / 2

      const edges = []
      for (const entry of layout) {
        const parent = entry.node.parentId && positionOf.get(entry.node.parentId)
        if (!parent) continue
        const x1 = parent.depth * COL_GAP + NODE_WIDTH
        const y1 = centerY(parent)
        const x2 = entry.depth * COL_GAP
        const y2 = centerY(entry)
        const bend = Math.max(18, (x2 - x1) / 2)
        edges.push({ key: `${parent.node.id}-${entry.node.id}`, d: `M ${x1} ${y1} C ${x1 + bend} ${y1}, ${x2 - bend} ${y2}, ${x2} ${y2}` })
      }

      return h('div', { style: { border: `1px solid ${color.border}`, borderRadius: 10, background: color.surface, padding: 10 } },
        h('div', { style: { overflow: 'auto', maxHeight: 340 } },
          h('div', { style: { position: 'relative', width, height, minWidth: '100%' } },
            h('svg', {
              width, height,
              style: { position: 'absolute', inset: 0, pointerEvents: 'none' },
            }, edges.map(edge => h('path', {
              key: edge.key,
              d: edge.d,
              fill: 'none',
              stroke: color.border,
              strokeWidth: 1.2,
            }))),
            layout.map(entry => {
              const node = entry.node
              const failed = Boolean(node.metrics && (node.metrics.error || node.metrics.feasible === false))
              const isBest = typeof node.score === 'number' && node.score === bestScore
              const tone = failed ? color.bad : (isBest ? color.accent : color.border)
              const title = [
                tt`program ${node.id}`,
                tt`iteration ${node.iteration} · generation ${node.generation ?? '-'} · island ${node.island ?? '-'}`,
                tt`score ${score(node.score)}`,
                node.parentId ? tt`parent ${node.parentId}` : t('root (seed program)'),
              ].join('\n')
              return h('div', {
                key: node.id,
                title,
                style: {
                  position: 'absolute',
                  left: entry.depth * COL_GAP,
                  top: centerY(entry) - CARD_H / 2,
                  width: NODE_WIDTH,
                  height: CARD_H,
                  boxSizing: 'border-box',
                  display: 'flex', flexDirection: 'column', justifyContent: 'center', gap: 1,
                  padding: '3px 8px', borderRadius: 8,
                  border: `1px solid ${isBest ? color.accent : color.border}`,
                  borderLeft: `3px solid ${tone}`,
                  background: isBest ? color.accentSoft : 'transparent',
                },
              },
                h('div', { style: { display: 'flex', justifyContent: 'space-between', gap: 6, alignItems: 'baseline' } },
                  h('span', { style: { fontSize: 10, color: color.muted, whiteSpace: 'nowrap' } },
                    labelOf(node)),
                  h('span', { style: { fontFamily: mono, fontSize: 11.5, fontWeight: 700, color: tone } }, score(node.score))),
                h('span', { style: { fontFamily: mono, fontSize: 10.5, color: color.text } }, `#${shortId(node.id)}`),
              )
            }),
          ),
        ),
        hasRecords ? null : h('div', { style: { ...mutedText, marginTop: 8 } },
          t('This run has no per-iteration code; nodes come from the event stream only.')),
      )
    }

    function usePrograms(runId, intervalMs) {
      return usePolled(runId ? `/runs/${encodeURIComponent(runId)}/programs` : null, intervalMs, Boolean(runId))
    }

    /* -------------------------------------------------------------- left page */

    /* ---------------------------------------------------------------- settings */

    const inputStyle = {
      width: '100%', boxSizing: 'border-box', height: 30, padding: '0 9px', fontSize: 12,
      fontFamily: mono, color: color.text, background: color.surface,
      border: `1px solid ${color.border}`, borderRadius: 7, outline: 'none',
    }

    function SettingRow({ label, extra, children }) {
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 5, minWidth: 0 } },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, minHeight: 15 } },
          h('span', { style: { fontSize: 11, color: color.muted } }, label),
          extra || null),
        children)
    }

    function SettingsPage() {
      const [loaded, setLoaded] = React.useState(null)
      const [draft, setDraft] = React.useState(null)
      const [envs, setEnvs] = React.useState(null)
      const [busy, setBusy] = React.useState(null)
      const [notice, setNotice] = React.useState(null)

      const toDraft = settings => ({
        apiBase: settings.llm.apiBase || '',
        apiKey: '',
        primaryModel: settings.llm.primaryModel || '',
        temperature: String(settings.llm.temperature ?? 0.7),
        maxTokens: String(settings.llm.maxTokens ?? 65536),
        reasoningEffort: settings.llm.reasoningEffort || '',
        pythonPath: settings.pythonPath || '',
        numIslands: String(settings.evolution.numIslands ?? 4),
        populationSize: String(settings.evolution.populationSize ?? 60),
        parallelEvaluations: String(settings.evolution.parallelEvaluations ?? 4),
        evaluatorTimeout: String(settings.evolution.evaluatorTimeout ?? 60),
        maxCodeLength: String(settings.evolution.maxCodeLength ?? 100000),
        diffBased: settings.evolution.diffBased ? 'true' : 'false',
      })

      const adopt = settings => {
        setLoaded(settings)
        setDraft(toDraft(settings))
      }

      React.useEffect(() => {
        let cancelled = false
        request('/settings')
          .then(payload => {
            if (!cancelled) adopt(payload.settings)
          })
          .catch(error => {
            if (!cancelled) setNotice(tt`Failed to load settings: ${error.message}`)
          })
        return () => { cancelled = true }
      }, [])

      React.useEffect(() => {
        if (!notice) return undefined
        const timer = setTimeout(() => setNotice(null), 6000)
        return () => clearTimeout(timer)
      }, [notice])

      if (!draft || !loaded) {
        return h('div', { style: { ...mutedText, padding: '18px 16px' } }, t('Loading settings...'))
      }

      const edit = key => event => setDraft({ ...draft, [key]: event.target.value })

      const save = async () => {
        setBusy('save')
        try {
          const patch = {
            pythonPath: draft.pythonPath.trim(),
            llm: {
              apiBase: draft.apiBase.trim(),
              primaryModel: draft.primaryModel.trim(),
              temperature: draft.temperature,
              maxTokens: draft.maxTokens,
              reasoningEffort: draft.reasoningEffort,
            },
          }
          patch.evolution = {
            numIslands: draft.numIslands,
            populationSize: draft.populationSize,
            parallelEvaluations: draft.parallelEvaluations,
            evaluatorTimeout: draft.evaluatorTimeout,
            maxCodeLength: draft.maxCodeLength,
            diffBased: draft.diffBased === 'true',
          }
          if (draft.apiKey.trim()) patch.llm.apiKey = draft.apiKey.trim()
          const result = await post('/settings', patch)
          adopt(result.settings)
          setNotice(t('Saved'))
        } catch (error) {
          setNotice(tt`Save failed: ${error.message}`)
        } finally {
          setBusy(null)
        }
      }

      const clearKey = async () => {
        setBusy('clear')
        try {
          const result = await post('/settings', { llm: { apiKey: '' } })
          adopt(result.settings)
          setNotice(t('Cleared'))
        } catch (error) {
          setNotice(tt`Clear failed: ${error.message}`)
        } finally {
          setBusy(null)
        }
      }

      const probe = async () => {
        setBusy('probe')
        try {
          const payload = await request('/environments')
          const list = (payload.environments || []).slice().sort((a, b) => {
            if (a.ok !== b.ok) return a.ok ? -1 : 1
            if ((a.label === 'llm') !== (b.label === 'llm')) return a.label === 'llm' ? -1 : 1
            return String(a.label).localeCompare(String(b.label))
          })
          setEnvs(list)
          if (list.length === 0) setNotice(t('No usable interpreter found'))
        } catch (error) {
          setNotice(tt`Probe failed: ${error.message}`)
        } finally {
          setBusy(null)
        }
      }

      const section = (title, body) => h('section', {
        style: {
          border: `1px solid ${color.border}`, borderRadius: 12,
          padding: '13px 14px 15px', marginBottom: 12, background: 'transparent',
        },
      },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 7, marginBottom: 12 } },
          h('span', {
            style: { width: 3, height: 12, borderRadius: 2, background: color.accent, display: 'inline-block' },
          }),
          h('span', { style: { fontSize: 12, fontWeight: 600 } }, title)),
        h('div', { style: { display: 'grid', gap: 12 } }, body))

      return h('div', { style: { flex: 1, minHeight: 0, overflow: 'auto', padding: '14px 16px 20px' } },
        h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 } },
          h(PaneTitle, null, t('Settings')),
          h('span', {
            style: {
              ...mutedText, fontFamily: mono, fontSize: 10, textAlign: 'right',
              flex: '1 1 auto', minWidth: 0, marginLeft: 12, wordBreak: 'break-all', lineHeight: 1.4,
            },
            title: loaded.path || '',
          }, loaded.path || '')),

        notice
          ? h('div', {
            style: {
              marginBottom: 12, padding: '7px 10px', borderRadius: 8, fontSize: 11.5,
              border: `1px solid ${color.border}`, background: color.surface,
              color: /failed/i.test(notice) ? color.bad : color.text,
            },
          }, notice)
          : null,

        section(t('Model access'), [
          h(SettingRow, { key: 'base', label: t('API Base') },
            h('input', {
              style: inputStyle, value: draft.apiBase, onChange: edit('apiBase'),
              placeholder: 'https://api.deepseek.com',
            })),
          h(SettingRow, {
            key: 'key',
            label: t('API Key'),
            extra: loaded.llm.apiKeySet
              ? h(Chip, { tone: color.accent }, tt`Saved ${loaded.llm.apiKeyHint}`)
              : h(Chip, null, t('Using workspace .env')),
          },
            h('div', { style: { display: 'flex', gap: 6, alignItems: 'center' } },
              h('div', { style: { flex: '1 1 auto', minWidth: 0 } },
                h('input', {
                  style: inputStyle, type: 'password', value: draft.apiKey, onChange: edit('apiKey'),
                  placeholder: loaded.llm.apiKeySet ? t('Leave blank to keep current') : 'DEEPSEEK_API_KEY',
                })),
              h(Button, { onClick: clearKey, disabled: busy === 'clear', small: true, title: t('Clear the saved key') }, t('Clear'))),
            keyShapeWarning(draft.apiKey)
              ? h('div', { style: { ...mutedText, color: color.warn, marginTop: 4 } }, keyShapeWarning(draft.apiKey))
              : null),
          h(SettingRow, { key: 'model', label: t('Model') },
            h('input', {
              style: inputStyle, value: draft.primaryModel, onChange: edit('primaryModel'),
              placeholder: 'deepseek-flash',
            })),
          h('div', { key: 'sampling', style: { display: 'flex', gap: 10, minWidth: 0 } },
            h('div', { style: { flex: '1 1 0', minWidth: 0 } },
              h(SettingRow, { label: 'temperature' },
                h('input', { style: inputStyle, value: draft.temperature, onChange: edit('temperature') }))),
            h('div', { style: { flex: '1 1 0', minWidth: 0 } },
              h(SettingRow, { label: 'max_tokens' },
                h('input', { style: inputStyle, value: draft.maxTokens, onChange: edit('maxTokens') })))),
          h(SettingRow, { key: 'effort', label: 'reasoning_effort' },
            h('select', { style: inputStyle, value: draft.reasoningEffort, onChange: edit('reasoningEffort') },
              h('option', { value: '' }, t('Not set')),
              h('option', { value: 'low' }, 'low'),
              h('option', { value: 'medium' }, 'medium'),
              h('option', { value: 'high' }, 'high'))),
        ]),

        section(t('Evolution settings'), [
          // Iterations and checkpoint interval are deliberately absent here: they vary per task (5 for a toy, hundreds for a hard metric),
          // so pinning a global default would mean editing settings every time. They live per run in the right pane's "Current evolution".
          h('div', { key: 'tuning-hint', style: { ...mutedText, marginBottom: 8 } },
            t('Iterations, checkpoint interval and stop target are adjusted per run in the right pane under "Current evolution"; only settings shared across tasks live here.')),
          h('div', { key: 'pop', style: { display: 'flex', gap: 10, minWidth: 0 } },
            h('div', { style: { flex: '1 1 0', minWidth: 0 } },
              h(SettingRow, { label: t('Islands') },
                h('input', { style: inputStyle, value: draft.numIslands, onChange: edit('numIslands') }))),
            h('div', { style: { flex: '1 1 0', minWidth: 0 } },
              h(SettingRow, { label: t('Population limit') },
                h('input', { style: inputStyle, value: draft.populationSize, onChange: edit('populationSize') })))),
          h('div', { key: 'eval', style: { display: 'flex', gap: 10, minWidth: 0 } },
            h('div', { style: { flex: '1 1 0', minWidth: 0 } },
              h(SettingRow, { label: t('Parallel evaluations') },
                h('input', { style: inputStyle, value: draft.parallelEvaluations, onChange: edit('parallelEvaluations') }))),
            h('div', { style: { flex: '1 1 0', minWidth: 0 } },
              h(SettingRow, { label: t('Evaluation timeout (s)') },
                h('input', { style: inputStyle, value: draft.evaluatorTimeout, onChange: edit('evaluatorTimeout') })))),
          h(SettingRow, { key: 'code', label: t('Max code length') },
            h('input', { style: inputStyle, value: draft.maxCodeLength, onChange: edit('maxCodeLength') })),
          h(SettingRow, { key: 'diff', label: t('diff mode') },
            h('select', { style: inputStyle, value: draft.diffBased, onChange: edit('diffBased') },
              h('option', { value: 'true' }, t('On (edit only the EVOLVE block, saves tokens)')),
              h('option', { value: 'false' }, t('Off (rewrite the whole file, more stable)')))),
        ]),

        section(t('Python environment'), [
          h(SettingRow, { key: 'python', label: t('Interpreter') },
            h('div', { style: { display: 'flex', gap: 6, alignItems: 'center' } },
              h('div', { style: { flex: '1 1 auto', minWidth: 0 } },
                h('input', {
                  style: inputStyle, value: draft.pythonPath, onChange: edit('pythonPath'),
                  placeholder: '/path/to/conda/envs/llm/bin/python',
                })),
              h(Button, { onClick: probe, disabled: busy === 'probe', small: true }, busy === 'probe' ? t('Probing') : t('Probe')))),
          envs === null
            ? null
            : h('div', { key: 'envs', style: { display: 'flex', flexDirection: 'column', gap: 6 } },
              envs.length === 0
                ? h('div', { style: mutedText }, t('No interpreter found'))
                : envs.map(item => {
                  const chosen = item.pythonPath === draft.pythonPath
                  return h('button', {
                    key: item.pythonPath,
                    type: 'button',
                    onClick: () => setDraft({ ...draft, pythonPath: item.pythonPath }),
                    style: {
                      textAlign: 'left', cursor: 'pointer', padding: '8px 10px', borderRadius: 9,
                      border: `1px solid ${chosen ? color.accent : color.border}`,
                      background: chosen ? color.surface : 'transparent',
                      color: color.text, fontSize: 11.5, minWidth: 0,
                      transition: 'border-color 140ms ease, background 140ms ease',
                    },
                  },
                    h('div', { style: { display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'baseline' } },
                      h('span', { style: { fontWeight: 600 } },
                        `${item.label}${item.pythonVersion ? ` · ${item.pythonVersion}` : ''}`),
                      h('span', {
                        style: { color: item.ok ? color.accent : color.muted, fontSize: 10.5, fontWeight: 600, whiteSpace: 'nowrap' },
                      }, item.ok ? t('Available') : (item.missing || []).length ? tt`Missing ${item.missing.join(',')}` : t('Unavailable'))),
                    h('div', {
                      style: { ...mutedText, fontFamily: mono, fontSize: 10, marginTop: 3, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' },
                    }, item.pythonPath),
                    h('div', { style: { ...mutedText, fontSize: 10, marginTop: 2 } },
                      item.openevolveVersion ? `OpenEvolve ${item.openevolveVersion}` : t('OpenEvolve not installed')))
                })),
        ]),

        h('div', { style: { display: 'flex', justifyContent: 'flex-end', paddingTop: 2 } },
          h(Button, { tone: 'primary', onClick: save, disabled: busy === 'save' }, busy === 'save' ? t('Saving') : t('Save settings'))),
      )
    }

    function HistoryPage() {
      const runs = usePolled('/runs', 3000, true)
      const active = useActiveRun()
      const uiError = useUiError()
      const items = (runs.data && runs.data.runs) || []
      const selected = items.find(item => item.runId === active) || null
      const overview = usePolled(active ? `/runs/${encodeURIComponent(active)}` : null, 2000, Boolean(active))
      const programs = usePrograms(active, 4000)
      // Two sections at the top of the left column: evolution history (history + details) / settings (model access and interpreter).
      const [section, setSection] = React.useState('runs')
      // Deleting takes two clicks: the first swaps the icon for "Delete?", and a second click within four seconds really deletes.
      const [confirmDelete, setConfirmDelete] = React.useState(null)
      const [notice, setNotice] = React.useState('')
      // The title is a human-readable label (it takes no part in approval or hashing) and can be changed anytime: null = not editing.
      const [titleEdit, setTitleEdit] = React.useState(null)
      const titleAborted = React.useRef(false)
      // The left column holds the full history: iterations by default (all of them), with the event stream and evolution tree switched by the same segmented control.
      const [view, setView] = React.useState('rounds')

      React.useEffect(() => {
        if (!confirmDelete) return undefined
        const timer = setTimeout(() => setConfirmDelete(null), 4000)
        return () => clearTimeout(timer)
      }, [confirmDelete])

      React.useEffect(() => {
        if (!notice) return undefined
        const timer = setTimeout(() => setNotice(''), 6000)
        return () => clearTimeout(timer)
      }, [notice])

      // Titles save by default: Enter or blur commits, Esc aborts. Empty and duplicate names are blocked locally first,
      // while real validation (duplicates, length) still falls back to the host -- other clients or agents may rename too.
      const saveTitle = async (runId, next) => {
        const title = String(next == null ? '' : next).trim()
        setTitleEdit(null)
        if (!title) {
          setNotice(t('Title cannot be empty; kept the original name'))
          return
        }
        if (title === run.title) return
        const clash = ((runs.data && runs.data.runs) || [])
          .some(item => item.runId !== runId && String(item.title || '').trim() === title)
        if (clash) {
          setNotice(tt`A task named "${title}" already exists; choose another name`)
          return
        }
        try {
          await post(`/runs/${encodeURIComponent(runId)}/action`, { action: 'rename', title })
          setNotice(t('Title updated'))
          runs.refresh()
          overview.refresh()
        } catch (error) {
          setNotice(tt`Rename failed: ${error.message}`)
        }
      }

      const deleteRun = async runId => {
        try {
          const result = await post(`/runs/${encodeURIComponent(runId)}/action`, { action: 'delete' })
          if (active === runId) setActiveRun(null)
          if (result && Array.isArray(result.notes) && result.notes.length > 0) {
            setNotice(tt`Deleted: ${result.notes.join('; ')}`)
          }
          runs.refresh()
        } catch (error) {
          reportUiError(tt`Delete failed: ${error.message}`)
        } finally {
          setConfirmDelete(null)
        }
      }

      const openMonitor = () => {
        setActiveRun(active)
        try {
          globalThis.__dshOpenevolveOpenMonitor && globalThis.__dshOpenevolveOpenMonitor()
        } catch (error) {
          reportUiError(tt`Failed to open monitor: ${(error && error.message) || error}`)
        }
      }

      const data = overview.data
      // Only accept data that really belongs to the selected run: never fill in the previous task's content for a moment after switching.
      const run = data && data.run && (!active || data.run.runId === active) ? data.run : null
      const status = (data && data.status) || null
      const titleClash = titleEdit != null && Boolean(String(titleEdit).trim())
        && ((runs.data && runs.data.runs) || []).some(item =>
          item.runId !== active && String(item.title || '').trim() === String(titleEdit).trim())
      const programList = buildProgramList(
        programs.data ? programs.data.programs : [],
        (data && data.events) || [],
      )

      const statTile = (label, value, tone) => h('div', {
        style: {
          flex: '1 1 92px', minWidth: 92, border: `1px solid ${color.border}`, borderRadius: 10,
          padding: '8px 11px', background: color.surface,
        },
      },
        h('div', { style: { fontSize: 10.5, color: color.muted } }, label),
        h('div', {
          style: {
            fontSize: 16.5, fontWeight: 700, fontFamily: mono, lineHeight: 1.35,
            color: tone || color.text, whiteSpace: 'nowrap',
          },
        }, value))

      const runsView = h('div', { style: { display: 'flex', flex: 1, minHeight: 0, fontSize: 13, color: color.text } },
        h('div', {
          style: {
            width: 236, flex: '0 0 236px', borderRight: `1px solid ${color.border}`,
            padding: '16px 12px', overflow: 'auto',
          },
        },
          h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', marginBottom: 10 } },
            h(PaneTitle, null, t('Evolution history')),
            h('span', { style: { ...mutedText, fontFamily: mono } }, tt`${items.length} runs`),
          ),
          uiError ? h('div', { style: { color: color.bad, fontSize: 11, marginBottom: 8 } }, uiError) : null,
          notice ? h('div', { style: { ...mutedText, fontSize: 11, marginBottom: 8, lineHeight: 1.5 } }, notice) : null,
          items.length === 0
            ? h('div', { style: { ...mutedText, lineHeight: 1.6 } },
              t('No runs yet. In the conversation, ask the agent to call the openevolve tool to prepare an evolution.'))
            : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } }, items.map(item => {
              const tone = STATUS_COLOR[item.status] || color.muted
              const isActive = item.runId === active
              const confirming = confirmDelete === item.runId
              return h('div', {
                key: item.runId,
                onClick: () => setActiveRun(item.runId),
                style: {
                  cursor: 'pointer', padding: '9px 8px 9px 13px', borderRadius: 10,
                  border: `1px solid ${isActive ? tone : color.border}`,
                  background: isActive ? color.surface : 'transparent',
                  color: color.text, fontSize: 12, position: 'relative', overflow: 'hidden',
                  display: 'flex', gap: 6, alignItems: 'flex-start',
                  transition: 'border-color 140ms ease, background 140ms ease',
                },
              },
                h('span', {
                  style: {
                    position: 'absolute', left: 0, top: 0, bottom: 0, width: 3,
                    background: tone, opacity: isActive ? 1 : 0.5,
                  },
                }),
                h('div', { style: { flex: '1 1 auto', minWidth: 0 } },
                  h('div', { style: { fontWeight: 600, marginBottom: 4, wordBreak: 'break-word', lineHeight: 1.35 } },
                    item.title || item.runId),
                  h('div', { style: { display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' } },
                    h(Badge, { status: item.status }),
                    item.bestUsable === false || item.bestError
                      ? h('span', {
                        style: { fontFamily: mono, fontSize: 12, fontWeight: 600, color: color.bad },
                        title: item.bestError || t('The latest best program did not pass evaluation'),
                      }, t('Evaluation failed'))
                      : typeof item.bestScore === 'number'
                        ? h('span', {
                          style: { fontFamily: mono, fontSize: 12, fontWeight: 600, color: color.accent },
                        }, score(item.bestScore))
                        : h('span', { style: { ...mutedText, fontSize: 11 } }, t('No best yet')),
                  ),
                  h('div', { style: { fontSize: 10.5, color: color.caption, marginTop: 3 } }, timeAgo(item.updatedAt)),
                ),
                h('button', {
                  type: 'button',
                  title: confirming ? t('Click again to delete this run') : t('Delete this run'),
                  onClick: event => {
                    event.stopPropagation()
                    if (confirmDelete === item.runId) deleteRun(item.runId)
                    else setConfirmDelete(item.runId)
                  },
                  style: {
                    flex: '0 0 auto', display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
                    height: 24, minWidth: 24, padding: confirming ? '0 7px' : 0,
                    borderRadius: 7, cursor: 'pointer',
                    border: `1px solid ${confirming ? color.accent : 'transparent'}`,
                    background: confirming ? color.accentSoft : 'transparent',
                    color: confirming ? color.accent : color.muted,
                    fontSize: 10.5, fontWeight: 600, whiteSpace: 'nowrap',
                    transition: 'color 120ms ease, border-color 120ms ease, background 120ms ease',
                  },
                }, confirming ? t('Delete?') : h(TrashIcon)),
              )
            })),
        ),

        h('div', { style: { flex: 1, minWidth: 0, padding: '16px 20px', overflow: 'auto' } },
          !selected
            ? h('div', { style: { ...mutedText, fontSize: 12 } }, t('Select a run on the left to see its full evolution record here.'))
            : !run
              ? h('div', { style: mutedText }, overview.error || t('Loading...'))
              : h('div', null,
                h('div', { style: { display: 'flex', justifyContent: 'space-between', gap: 12, alignItems: 'flex-start', marginBottom: 12 } },
                  h('div', { style: { minWidth: 0, flex: '1 1 auto' } },
                    h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
                      titleEdit == null
                        ? h('h1', { style: { fontSize: 16, fontWeight: 600, margin: 0, wordBreak: 'break-word' } }, run.title)
                        : h('input', {
                          value: titleEdit,
                          autoFocus: true,
                          'aria-label': t('Task title'),
                          onChange: event => setTitleEdit(event.target.value),
                          onKeyDown: event => {
                            if (event.key === 'Enter') {
                              event.preventDefault()
                              event.currentTarget.blur()
                            }
                            if (event.key === 'Escape') {
                              titleAborted.current = true
                              setTitleEdit(null)
                            }
                          },
                          onBlur: event => {
                            if (titleAborted.current) {
                              titleAborted.current = false
                              return
                            }
                            saveTitle(active, event.target.value)
                          },
                          style: {
                            fontSize: 16, fontWeight: 600, fontFamily: 'inherit', color: color.text,
                            background: color.canvas,
                            border: `1px solid ${titleClash ? color.bad : color.accent}`,
                            borderRadius: 8, padding: '3px 9px', minWidth: 240, maxWidth: 520, outline: 'none',
                          },
                        }),
                      titleEdit == null
                        ? h('button', {
                          type: 'button',
                          onClick: () => setTitleEdit(run.title),
                          title: t('Rename task (display only; does not affect code, budget or approval)'),
                          'aria-label': t('Rename task'),
                          style: {
                            width: 22, height: 22, padding: 0, flex: '0 0 auto', display: 'inline-flex',
                            alignItems: 'center', justifyContent: 'center', cursor: 'pointer',
                            border: '1px solid transparent', borderRadius: 6,
                            background: 'transparent', color: color.muted,
                          },
                          onMouseEnter: event => {
                            event.currentTarget.style.background = color.hover
                            event.currentTarget.style.color = color.text
                          },
                          onMouseLeave: event => {
                            event.currentTarget.style.background = 'transparent'
                            event.currentTarget.style.color = color.muted
                          },
                        }, h('svg', {
                          width: 13, height: 13, viewBox: '0 0 16 16', fill: 'none',
                          stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round',
                        },
                          h('path', { d: 'M11.3 2.7a1.7 1.7 0 0 1 2.4 2.4L5.6 13.2l-3.1.7.7-3.1z' }),
                          h('path', { d: 'M9.9 4.2l1.9 1.9' })))
                        : null,
                      h(Badge, { status: run.status }),
                      titleEdit != null && titleClash
                        ? h('span', { style: { fontSize: 10.5, color: color.bad, whiteSpace: 'nowrap' } }, t('A task with this name already exists'))
                        : null),
                    h('div', { style: { ...mutedText, marginTop: 3, fontFamily: mono } }, run.runId),
                  ),
                  h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexShrink: 0 } },
                    h(Button, { small: true, tone: 'primary', onClick: openMonitor }, t('Monitor in right pane')),
                    h(Button, { small: true, onClick: () => { runs.refresh(); overview.refresh(); programs.refresh() } }, t('Refresh')),
                  ),
                ),

                h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 14 } },
                  statTile(t('Iterations'), `${(status && status.iteration) || 0} / ${run.budget.maxIterations}`),
                  statTile(t('Evaluated'), tt`${(status && status.progress && status.progress.evaluated) || 0} programs`),
                  statTile(t('Elapsed'), duration(status && status.progress && status.progress.elapsedSec))),

                failureMessage(run, status)
                  ? h('div', {
                    style: { ...card, marginBottom: 10, borderColor: color.bad, color: color.bad, fontSize: 11.5, lineHeight: 1.6 },
                  }, tt`Failure reason: ${failureMessage(run, status)}`)
                  : null,

                h(SectionTitle, null, t('Task overview')),
                h('div', { style: card },
                  h(Field, { label: t('Goal') }, run.goal.statement || t('(this run recorded no task description)')),
                  h(Field, { label: t('Metric') }, run.goal.metricLabel || 'combined_score'),
                  h(Field, { label: t('Stop target') }, run.goal.targetScore != null
                    ? tt`${run.goal.targetScore} (stops early once reached)`
                    : t('Not set (run until the budget is exhausted)')),
                  h(Field, { label: t('Budget') }, `${run.budget.maxIterations} iterations · checkpoint every ${
                    run.tuning && Number(run.tuning.checkpointInterval) > 0
                      ? tt`${run.tuning.checkpointInterval} iterations`
                      : 'auto'}`),
                  h(Field, { label: t('Interpreter') },
                    [run.environment && run.environment.label, run.environment && run.environment.pythonPath]
                      .filter(Boolean).join(' · ') || t('(not recorded)')),
                  h(Field, { label: t('Directory') }, h('code', { style: { fontFamily: mono, fontSize: 10.5 } }, run.runDir)),
                  data.checkpoint
                    ? h(Field, { label: t('Checkpoint') }, tt`iteration ${data.checkpoint.iteration} (can resume from the right pane)`)
                    : null,
                  run.lastArchive
                    ? h(Field, { label: t('Last archive') }, h('code', { style: { fontFamily: mono, fontSize: 10.5 } }, run.lastArchive))
                    : null,
                  h(Progress, { iteration: (status && status.iteration) || 0, max: run.budget.maxIterations }),
                ),

                h(TaskCode, {
                  runId: active,
                  run,
                  status,
                  live: Boolean(data && data.pid),
                  validating: Boolean(data && data.validating),
                  onSaved: result => {
                    setNotice(result.archived
                      ? tt`Code saved; the previous attempt was archived to ${result.archived}, re-running self-check`
                      : t('Code saved, re-running self-check'))
                    overview.refresh()
                    runs.refresh()
                    programs.refresh()
                  },
                }),

                h(SectionTitle, {
                  extra: data.best && data.best.iterationFound != null
                    ? h('span', { style: { ...mutedText, whiteSpace: 'nowrap' } }, tt`first appeared at iteration ${data.best.iterationFound}`)
                    : null,
                }, t('Best result')),
                data.best
                  ? h(BestBlock, { runId: active, best: data.best, defaultOpen: false })
                  : h('div', { style: { ...card, ...mutedText, lineHeight: 1.6 } },
                    t('No best program yet: once the first iteration produces an evaluable candidate, its score, lineage and code appear here.')),

                h(SectionTitle, {
                  extra: h(Segmented, {
                    value: view,
                    onChange: setView,
                    options: [
                      { value: 'events', label: t('Event stream') },
                      { value: 'rounds', label: t('Iterations') },
                      { value: 'tree', label: t('Evolution tree') },
                    ],
                  }),
                }, t('Evolution record')),
                programs.data ? null : h('div', { style: { ...mutedText, marginBottom: 8 } }, t('Loading...')),
                view === 'events'
                  ? h(EventList, { events: (data && data.events) || [] })
                  : view === 'rounds'
                    ? h(Timeline, {
                      runId: active,
                      overview: status,
                      programs: programs.data ? programs.data.programs : [],
                      events: (data && data.events) || [],
                      hasRecords: Boolean(programs.data && programs.data.hasRecords),
                    })
                    : h(EvolutionTree, {
                      list: programList,
                      hasRecords: Boolean(programs.data && programs.data.hasRecords),
                    }),
                h(AttemptsSection, { runId: active, count: (data && data.attempts) || 0 }),
              ),
        ),
      )

      return h('div', {
        style: { display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, fontSize: 13, color: color.text },
      },
        h('div', { style: { padding: '12px 14px 0' } },
          h(Segmented, {
            value: section,
            onChange: setSection,
            options: [{ value: 'runs', label: t('Evolution history') }, { value: 'config', label: t('Settings') }],
          })),
        h('div', { style: { flex: 1, minHeight: 0, display: 'flex' } },
          section === 'config' ? h(SettingsPage) : runsView),
      )
    }

    /* ------------------------------------------------------------- right tab */

    function RunMonitor() {
      const active = useActiveRun()
      const runs = usePolled('/runs', 5000, true)
      const items = (runs.data && runs.data.runs) || []
      const runId = active || (items[0] && items[0].runId) || null
      const overview = usePolled(runId ? `/runs/${encodeURIComponent(runId)}` : null, 1500, Boolean(runId))
      const programs = usePrograms(runId, 2000)
      const [busy, setBusy] = React.useState(null)
      const [notice, setNotice] = React.useState(null)
      // Three views: event stream (default, shows the order things happened) / iterations / evolution tree.
      const [view, setView] = React.useState('events')
      // Iterations and checkpoint interval for this run: null = the input has not been touched, show run.json values as is.
      const [tune, setTune] = React.useState(null)
      // "Start over" is a destructive action when a checkpoint exists, so spell out the cost and ask for confirmation first.
      const [freshConfirm, setFreshConfirm] = React.useState(false)
      const [tuneCollapsed, setTuneCollapsed] = React.useState(readTuneCollapsed)

      // Switching runs: the previous notice and the "start over" confirmation do not belong to this run.
      React.useEffect(() => {
        setNotice(null)
        setFreshConfirm(false)
      }, [runId])

      // Only failures raise a notice, and it disappears after a few seconds instead of occupying space.
      React.useEffect(() => {
        if (!notice) return undefined
        const timer = setTimeout(() => setNotice(null), 6000)
        return () => clearTimeout(timer)
      }, [notice])

      const act = async (action, extra) => {
        setBusy(action)
        setNotice(null)
        try {
          const result = await post(`/runs/${encodeURIComponent(runId)}/action`, { action, ...(extra || {}) })
          // No notice on success: the status badge and progress bar are feedback enough; a persistent banner would only get in the way.
          overview.refresh()
          runs.refresh()
          programs.refresh()
          return result
        } catch (error) {
          setNotice(tt`${action} failed: ${error.message}`)
          return null
        } finally {
          setBusy(null)
        }
      }

      if (!runId) {
        return h('div', { style: { padding: 16, fontSize: 13, color: color.muted } },
          h('p', { style: { color: color.text, fontWeight: 600, margin: '0 0 6px' } }, t('Current evolution')),
          t('No runs yet. Ask the agent in the conversation to prepare an evolution, or check history under "Evolution" in the left column.'),
        )
      }

      const data = overview.data
      // Same as above: if the path changed but the data came from the previous request, do not treat it as this run's status.
      const run = data && data.run && data.run.runId === runId ? data.run : null
      const status = (data && data.status) || null
      const iteration = (status && status.iteration) || 0
      const maxIterations = run ? run.budget.maxIterations : 0
      const progressRatio = maxIterations > 0 ? Math.max(0, Math.min(1, iteration / maxIterations)) : 0
      // A settled run should not report an ETA: it will not move forward again.
      const settled = Boolean(status && (status.status === 'completed' || status.status === 'failed'
        || status.status === 'stopped'))
      const events = (data && data.events) || []
      const recent = events.slice(-40).reverse()
      const programList = buildProgramList(programs.data ? programs.data.programs : [], events)
      const canApprove = run && run.validation && run.validation.ok && !run.approval
      const canStart = run && run.approval && (!data || !data.pid)
      const canStop = Boolean(data && data.pid)
      // Checkpoints: failed/stopped can resume, and so can completed -- a run that finished early at its target score
      // is often exactly the one you want to push a bit further, and the checkpoint is right there.
      const checkpoint = (data && data.checkpoint) || null
      const lifecycle = (status && status.status) || (run && run.status)
      const canResume = Boolean(checkpoint && run && run.approval && !(data && data.pid)
        && (lifecycle === 'failed' || lifecycle === 'stopped' || lifecycle === 'completed'))
      // When the budget already sits at the checkpoint's iteration, resuming would end at once: keep the button but explain why.
      const resumeShort = Boolean(canResume && checkpoint
        && Number(run.budget.maxIterations) - checkpoint.iteration <= 0)
      // Params can only be changed while not running: editing config.yaml mid-run does not affect the copy already in memory.
      const canTune = Boolean(run) && !(data && data.pid) && lifecycle !== 'running' && lifecycle !== 'stopping'
      const tuneDraft = tune && tune.runId === runId ? tune : null
      // Do not use Number(x) for emptiness checks: Number(null) is 0, which would render "no target" as
      // "stop target 0", while the input (see the check below) shows the placeholder "not set".
      const rawTarget = run && run.goal ? run.goal.targetScore : null
      const hasTarget = rawTarget !== null && rawTarget !== undefined && rawTarget !== ''
        && Number.isFinite(Number(rawTarget))
      const tuneTarget = hasTarget ? Number(rawTarget) : null
      const targetValue = tuneDraft
        ? tuneDraft.target
        : (hasTarget ? String(rawTarget) : '')
      const tuneIntervalValue = run && run.tuning ? Number(run.tuning.checkpointInterval) || 0 : 0
      const tuneInterval = tuneIntervalValue ? tt`${tuneIntervalValue} iterations` : 'auto'
      // The collapsed summary lists only params that were really set: auto interval and no target are the defaults, and printing them is just noise.
      const tuneSummary = [
        tt`${maxIterations} iterations`,
        tuneIntervalValue ? tt`checkpoint every ${tuneIntervalValue} iterations` : null,
        tuneTarget === null ? null : tt`stop target ${tuneTarget}`,
      ].filter(Boolean).join(' · ')
      const iterationValue = tuneDraft ? tuneDraft.iterations : String(run ? run.budget.maxIterations : '')
      const intervalValue = tuneDraft
        ? tuneDraft.checkpoint
        : String(run && run.tuning ? run.tuning.checkpointInterval : 0)
      // Nothing changed means nothing to save: the button greys out so users do not expect a click to do something else.
      const tuneDirty = Boolean(run && canTune) && (
        Number(iterationValue) !== run.budget.maxIterations
        || Number(intervalValue) !== (run.tuning ? run.tuning.checkpointInterval : 0)
        || (targetValue.trim() === '' ? tuneTarget !== null : Number(targetValue) !== tuneTarget)
      )
      const saveTuning = async () => {
        const target = targetValue.trim()
        const result = await act('configure', {
          maxIterations: Number(iterationValue),
          checkpointInterval: Number(intervalValue),
          // An empty string means "no target": pass null explicitly so the backend knows to clear it rather than keep it.
          targetScore: target === '' ? null : Number(target),
        })
        // No notice on success: the param card itself shows the new iterations / interval / stop target,
        // and a "this run was changed to ..." banner would only repeat it.
        if (!result) return
        setTune(null)
      }

      // The panel is a flex column: header + progress overview + action row are fixed, and only the area below them scrolls.
      // The progress bar is "see it at a glance" information and does not scroll away with the history.
      return h('div', {
        style: {
          height: '100%', minHeight: 0, display: 'flex', flexDirection: 'column',
          fontSize: 12.5, color: color.text, lineHeight: 1.55,
        },
      },
        h('div', { style: { padding: '12px 14px 8px', flex: '0 0 auto' } },
          h('div', { style: { display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'flex-start' } },
            h('div', { style: { minWidth: 0 } },
              h('div', { style: { fontWeight: 600, fontSize: 13, wordBreak: 'break-word' } }, run ? run.title : runId),
              h('div', { style: mutedText }, `${timeAgo(run && run.updatedAt)}`),
            ),
            h(Badge, { status: run && run.status }),
          ),
        ),

        h('div', { style: { padding: '0 14px 0', flex: '0 0 auto' } },
          run
            ? h('div', null,
              h(SectionHead, null, t('Task status overview')),
              h('div', { style: { ...card, padding: '10px 12px', marginBottom: 0 } },
                h('div', { style: { display: 'flex', alignItems: 'center', gap: 10 } },
                  h('div', { style: { flex: '1 1 auto', minWidth: 0, height: 6, borderRadius: 999, background: color.border, overflow: 'hidden' } },
                    h('div', { style: { width: `${progressRatio * 100}%`, height: '100%', background: color.accent, transition: 'width .4s ease' } })),
                  h('span', {
                    style: { ...mutedText, flex: '0 0 auto', fontVariantNumeric: 'tabular-nums' },
                  }, tt`${iteration} / ${maxIterations} iterations · ${Math.round(progressRatio * 100)}%`)),
                status && status.progress
                  ? h('div', { style: { ...mutedText, marginTop: 6 } },
                    `Evaluated ${status.progress.evaluated} · new best ${status.progress.newBest} times · ${status.progress.ratePerMin ? status.progress.ratePerMin.toFixed(1) : '—'} iterations/min · ran ${duration(status.progress.elapsedSec)}${status.progress.etaSec && !settled ? ` · about ${duration(status.progress.etaSec)} remaining` : ''}`)
                  : null,
                status && status.skipped && status.skipped.length
                  ? h('div', { style: { ...mutedText, marginTop: 2 } },
                    `Skipped iterations: ${status.skipped.map(item => `iteration ${item.iteration}`).join(', ')}`)
                  : null,
                status && status.resumedFrom
                  ? h('div', { style: { ...mutedText, marginTop: 2 } },
                    tt`Resumed from the checkpoint at iteration ${status.resumedFrom.iteration}`)
                  : checkpoint
                    ? h('div', { style: { ...mutedText, marginTop: 2 } }, tt`Checkpoint: iteration ${checkpoint.iteration}`)
                    : null,
                status && status.islands && status.islands.length
                  ? h('div', { style: { ...mutedText, marginTop: 2 } },
                    `Islands: ${status.islands.map(island => `#${island.id} ${island.programs} programs/${score(island.bestScore)}`).join(' · ')}`)
                  : null,
              ))
            : (overview.error ? h('div', { style: { ...card, color: color.bad } }, overview.error) : null),
        ),

        run
          ? h('div', { style: { padding: '8px 14px 0', flex: '0 0 auto' } },
            h(SectionHead, {
              extra: h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, flex: '0 0 auto' } },
                tuneCollapsed
                  ? h('span', { style: { fontSize: 10, color: color.muted, whiteSpace: 'nowrap' } },
                    tuneSummary)
                  : null,
                h(SectionToggle, {
                  collapsed: tuneCollapsed,
                  onClick: () => setTuneCollapsed(value => {
                    const next = !value
                    writeTuneCollapsed(next)
                    return next
                  }),
                  title: tuneCollapsed ? t('Expand run-specific settings') : t('Collapse run-specific settings'),
                })),
            }, t('Run-specific settings')),
            tuneCollapsed ? null : h('div', {
              style: { ...card, padding: '8px', marginBottom: 0, display: 'flex', alignItems: 'center', gap: 8 },
            },
              h('div', { style: tuneBar },
                canTune
                  ? h('label', { style: tuneCell(true, 0.9), title: t('Maximum iterations for this run') },
                    h('span', { style: tuneFieldLabel }, t('Iterations')),
                    h('input', {
                      style: tuneInput, type: 'number', min: 1, max: 5000,
                      value: iterationValue,
                      onChange: event => setTune({ runId, iterations: event.target.value, checkpoint: intervalValue, target: targetValue }),
                    }))
                  : h('div', { style: tuneCell(true, 0.9) },
                    h('span', { style: tuneFieldLabel }, t('Iterations')),
                    h('span', { style: tuneValueText }, `${maxIterations}`)),

                canTune
                  ? h('label', { style: tuneCell(false, 1.2), title: t('Blank = auto (half the budget)') },
                    h('span', { style: tuneFieldLabel }, t('Checkpoint every')),
                    h('input', {
                      style: tuneInput, type: 'number', min: 0, max: 10000,
                      placeholder: 'auto',
                      value: Number(intervalValue) === 0 ? '' : intervalValue,
                      onChange: event => setTune({ runId, iterations: iterationValue, checkpoint: event.target.value, target: targetValue }),
                    }))
                  : h('div', { style: tuneCell(false, 1) },
                    h('span', { style: tuneFieldLabel }, t('Checkpoint every')),
                    h('span', { style: tuneValueText },
                      run.tuning && run.tuning.checkpointInterval ? `${run.tuning.checkpointInterval}` : 'auto')),

                canTune
                  ? h('label', { style: tuneCell(false, 1.4), title: t('Finish early once this score is reached; blank = run the full budget') },
                    h('span', { style: tuneFieldLabel }, t('Stop target')),
                    h('input', {
                      style: tuneInput, type: 'number', step: 'any',
                      placeholder: t('Not set'),
                      value: targetValue,
                      onChange: event => setTune({ runId, iterations: iterationValue, checkpoint: intervalValue, target: event.target.value }),
                    }))
                  : h('div', { style: tuneCell(false, 1.4) },
                    h('span', { style: tuneFieldLabel }, t('Stop target')),
                    h('span', { style: tuneValueText }, tuneTarget === null ? t('Not set') : `${tuneTarget}`))),

              canTune
                ? h('div', { style: { flex: '0 0 auto', display: 'flex', alignItems: 'center', gap: 8 } },
                  data && data.validating
                    ? h('span', { style: { fontSize: 10, color: color.accent, whiteSpace: 'nowrap' } }, t('Re-running self-check...'))
                    : null,
                  h(Button, {
                    small: true,
                    disabled: busy === 'configure' || !tuneDirty,
                    title: tuneDirty ? t('Write to config.yaml and run.json; a self-check runs in the background after saving') : t('No changes'),
                    onClick: saveTuning,
                  }, busy === 'configure' ? t('Saving...') : t('Save')))
                : h('span', { style: { flex: '0 0 auto', fontSize: 10, color: color.muted, whiteSpace: 'nowrap' } }, t('Editable after stopping'))))
          : null,

        run && failureMessage(run, status)
          ? h('div', { style: { padding: '8px 14px 0', flex: '0 0 auto' } },
            h('div', {
              style: { ...card, marginBottom: 0, borderColor: color.bad, color: color.bad, fontSize: 11.5, lineHeight: 1.6 },
            }, tt`Failure reason: ${failureMessage(run, status)}`))
          : null,

        freshConfirm && checkpoint
          ? h('div', {
            style: {
              margin: '10px 14px 0', padding: '9px 11px', borderRadius: 8,
              border: `1px solid ${color.warnLine}`, background: color.warnSoft,
              fontSize: 11.5, lineHeight: 1.65, color: color.text, flex: '0 0 auto',
            },
          },
            h('div', { style: { fontWeight: 600, color: color.warn, marginBottom: 2 } }, t('Start over archives the current progress')),
            h('div', null,
              tt`The checkpoint at iteration ${checkpoint.iteration}, the event stream, program records and logs are all moved to .dsh/attempts/; once archived it cannot be resumed from here. To continue instead, click "Resume from iteration ${checkpoint.iteration}".`),
            h('div', { style: { display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 8 } },
              h(Button, { small: true, onClick: () => setFreshConfirm(false) }, t('Cancel')),
              h(Button, {
                small: true, tone: 'primary',
                onClick: async () => {
                  setFreshConfirm(false)
                  const result = await act('start')
                  if (result) setNotice(t('The previous attempt was archived to .dsh/attempts/ and the run restarted'))
                },
              }, t('Archive and start over'))))
          : null,

        h('div', {
          style: {
            display: 'flex', flexWrap: 'wrap', gap: 8, padding: '10px 14px 12px',
            justifyContent: 'flex-end', flex: '0 0 auto',
          },
        },
          canResume
            ? h(Button, {
              tone: 'primary', disabled: busy === 'resume' || resumeShort,
              title: resumeShort ? t('The budget is used up; raise "iterations" above first') : null,
              onClick: () => act('resume'),
            }, busy === 'resume' ? t('Resuming...') : tt`Resume from iteration ${checkpoint.iteration}`)
            : null,
          canApprove
            ? h(Button, { tone: 'primary', disabled: busy === 'approve', onClick: () => act('approve') },
              busy === 'approve' ? t('Starting...') : t('Approve and start'))
            : null,
          canStart && !canApprove
            ? h(Button, {
              tone: 'primary', disabled: busy === 'start',
              onClick: () => {
                // With a checkpoint, "start over" archives that save point too, so a misclick cannot be undone by resuming;
                // expand the confirmation bar first so the cost is clear before deciding.
                if (checkpoint) setFreshConfirm(true)
                else act('start')
              },
            }, t('Start evolution'))
            : null,
          canStop
            ? h(Button, { tone: 'danger', disabled: busy === 'stop', onClick: () => act('stop') }, busy === 'stop' ? t('Stopping...') : t('Stop'))
            : null,
          h(Button, { disabled: busy === 'validate', onClick: () => act('validate') }, busy === 'validate' ? t('Checking...') : t('Re-run self-check')),
        ),

        h('div', {
          style: {
            flex: 1, minHeight: 0, overflowY: 'auto', overflowX: 'hidden',
            padding: '10px 14px 16px', borderTop: `1px solid ${color.border}`,
          },
        },
          notice ? h('div', { style: { fontSize: 11, color: notice.includes('failed') ? color.bad : color.text, marginBottom: 8 } }, notice) : null,

          run
            ? h(SelfCheck, {
              runId,
              validation: run.validation,
              validating: Boolean(data && data.validating),
              defaultOpen: false,
            })
            : null,
          data ? h(BestBlock, { runId, best: data.best, defaultOpen: false }) : null,

          h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', margin: '10px 0 8px' } },
            h('h3', { style: { fontSize: 12.5, fontWeight: 600, margin: 0, display: 'flex', gap: 6, alignItems: 'center' } },
              h('span', {
                style: { width: 6, height: 6, borderRadius: 3, background: color.accent, display: 'inline-block' },
              }),
              t('Evolution log')),
            h(Segmented, {
              value: view,
              onChange: setView,
              options: [
                { value: 'events', label: t('Event stream') },
                { value: 'rounds', label: t('Iterations') },
                { value: 'tree', label: t('Evolution tree') },
              ],
            }),
          ),
          view === 'events'
            ? h(EventList, { events, limit: 40 })
            : view === 'rounds'
              ? h(Timeline, {
                runId,
                overview: status,
                programs: programs.data ? programs.data.programs : [],
                events: (data && data.events) || [],
                hasRecords: Boolean(programs.data && programs.data.hasRecords),
                limit: 5,
              })
              : h(EvolutionTree, {
                list: programList,
                hasRecords: Boolean(programs.data && programs.data.hasRecords),
              }),

          h('div', { style: { display: 'flex', justifyContent: 'flex-end', marginTop: 14 } },
            h(Button, {
              tone: 'primary',
              onClick: () => {
                setActiveRun(runId)
                try {
                  globalThis.__dshOpenevolveOpenHistory()
                } catch (error) {
                  reportUiError(tt`Failed to open history: ${(error && error.message) || error}`)
                }
              },
            }, t('View full history →')),
          ),
        ),
      )
    }

    /** Turn OpenEvolve's English errors into one sentence that tells the user what to do. */
    function explainReason(reason) {
      const text = String(reason || '')
      if (!text) return ''
      // Authentication errors first: otherwise the 'LLM generation failed' branch below swallows them into a useless "model call failed".
      if (/HTTP\s*(401|403)|Authentication Fails|invalid[_ ]api[_ ]key|Incorrect API key/i.test(text)) {
        return t('Model call rejected: the API key is invalid or expired; replace it with a valid key under "Settings"')
      }
      if (text.includes('No valid code found')) {
        return t('The model returned no usable code this iteration (most common when the output budget is spent on reasoning)')
      }
      if (text.includes('No valid diffs found')) return t('The model returned no applicable diff')
      if (text.includes('exceeds maximum length')) return t('The generated code exceeded max_code_length')
      if (text.includes('LLM generation failed')) return t('Model call failed')
      return ''
    }

    function describeEvent(event) {
      if (!event || !event.type) return t('Unknown event')
      if (event.type === 'program_evaluated') {
        const delta = typeof event.delta === 'number' ? ` (${event.delta >= 0 ? '+' : ''}${event.delta.toFixed(4)})` : ''
        return tt`iteration ${event.iteration} evaluated new program ${shortId(event.programId)} → ${score(event.score)}${delta}`
      }
      if (event.type === 'new_best') {
        return tt`New best program ${shortId(event.programId)} → ${score(event.score)}`
      }
      if (event.type === 'round_skipped') {
        const hint = explainReason(event.reason)
        return tt`Iteration ${event.iteration} skipped: ${hint || event.reason || t('no usable candidate')}`
      }
      if (event.type === 'checkpoint_saved') {
        const size = formatBytes(event.bytes)
        const where = event.iteration != null ? tt` at iteration ${event.iteration}` : ''
        return tt`Checkpoint saved${where}${size ? ` (${size})` : ''}`
      }
      if (event.type === 'run_resumed') {
        const left = event.remainingIterations ? tt`, ${event.remainingIterations} iterations left` : ''
        const aim = event.targetIgnored ? t(' (target score was already reached last time, ignored here)') : ''
        return tt`Resumed from the checkpoint at iteration ${event.iteration}${left}${aim}`
      }
      if (event.type === 'resume_pruned') {
        const rounds = Array.isArray(event.iterations) && event.iterations.length
          ? tt`iterations ${event.iterations.join(', ')}`
          : t('some iterations')
        return tt`Resume dropped ${event.programs || 0} results that were not in the checkpoint (${rounds}); moved to previous attempts`
      }
      if (event.type === 'run_started') return t('Evolution started')
      if (event.type === 'run_finished') return tt`Evolution finished: ${event.stopReason || event.status || ''}`
      return event.type
    }

    /* -------------------------------------------------------------- boundary */

    class PaneBoundary extends React.Component {
      constructor(props) {
        super(props)
        this.state = { error: null }
      }

      static getDerivedStateFromError(error) {
        return { error }
      }

      componentDidCatch(error, info) {
        console.error('openevolve: panel crashed', error, info)
      }

      render() {
        if (this.state.error) {
          const message = (this.state.error && (this.state.error.stack || this.state.error.message)) || String(this.state.error)
          return h('div', { style: { padding: 12, fontSize: 11.5, color: color.bad, fontFamily: mono, whiteSpace: 'pre-wrap' } },
            t('Panel render error (send this to the agent to locate it):\n'),
            String(message).slice(0, 1200),
          )
        }
        return this.props.children
      }
    }

    function withBoundary(Component) {
      return function Boundary({ ...props }) {
        return h(PaneBoundary, null, h(Component, props))
      }
    }

    // Runtime UI copy registered under the openevolve namespace; English keys fall through to themselves.
    const ZH_DICTIONARY = {
      "Draft": "草稿",
      "Self-check passed": "自检通过",
      "Awaiting approval": "待批准",
      "Running": "运行中",
      "Stopping": "收尾中",
      "Completed": "已完成",
      "Stopped": "已停止",
      "Failed": "失败",
      "Evolution": "进化",
      "Unknown": "未知",
      "This is a UUID, not an API key: DeepSeek keys start with sk-": "这串是 UUID，不是 API key：DeepSeek 的 key 以 sk- 开头",
      "DeepSeek API keys start with sk-: make sure you entered an API key, not another ID": "DeepSeek 的 API key 以 sk- 开头：请确认填写的是 API key，而非其他 ID",
      "Copied": "已复制",
      "Copy": "复制",
      "Running self-check...": "正在自检…",
      "No self-check record yet.": "还没有自检记录。",
      "Fix the items marked fail below, then run the self-check again": "修复下方标记为 fail 的项后重新自检",
      "You can run, but items marked warn will reduce the effective iterations of this run": "可以运行，但标记为 warn 的项会降低本次运行的有效轮次",
      "Re-running self-check...": "重新自检中…",
      "Hide details": "收起明细",
      "Details": "明细",
      "No archived attempts yet. Clicking \"Start evolution\" to rerun moves the previous workspace here.": "还没有归档的尝试。点「启动进化」重新运行时，上一份现场会被挪到这里。",
      "Collapse previous attempts": "收起过往尝试",
      "Expand previous attempts": "展开过往尝试",
      "Loading...": "加载中…",
      "Attempt without a checkpoint": "没有检查点的尝试",
      "No events yet.": "还没有事件。",
      "Best program (evaluation failed)": "最优个体（评估未通过）",
      "Current best score": "当前最优目标",
      "Constraints not satisfied": "不满足约束",
      "No usable score": "没有可用的分数",
      "Hide code": "收起代码",
      "Show code": "查看代码",
      "The evaluator returned no score (OpenEvolve records it as error). This program cannot be a starting point, and it does not reflect the real quality of the task.": "评估器没有给出分数（OpenEvolve 记为 error）。这个个体不能作为起点，也不代表任务的真实水平。",
      "Loading code...": "加载代码…",
      "Best program": "最优个体",
      "This run did not save the best code.": "这个运行没有保存最优代码。",
      "No valid candidate produced -- the model returned no usable code this iteration, so OpenEvolve skipped it (see the event stream for the reason).": "未产出有效候选 —— 模型这一轮没有返回可用的代码，OpenEvolve 跳过了该轮（原因见事件流）。",
      "Seed program": "初始解",
      "Collapse": "收起",
      "Expand": "展开",
      "Constraints not satisfied (feasible = false)": "不满足约束（feasible = false）",
      "This run did not record the code for that program.": "这个运行没有记录该个体的代码。",
      "The code for this program was not written to disk (older run).": "这个个体的代码没有落盘（旧版本运行）。",
      "Unreadable": "读不到",
      "Read-only while running": "运行中只读",
      "Editing the code archives the current workspace to \"Previous attempts\"": "修改代码会将当前现场归档到「过往尝试」",
      "Saving requires a new self-check and approval": "保存后需要重新自检并批准",
      "Cancel edit": "取消编辑",
      "Edit...": "修改…",
      "Edit": "编辑",
      "This run has already started": "此运行已启动过",
      "Editing the code starts a new attempt: the current checkpoints, event stream, program records and logs are archived to \"Previous attempts\", old checkpoints can no longer be resumed, and the approval and self-check result are both voided. After saving you must run the self-check and approve again.": "修改代码等于换了一次尝试：当前的检查点、事件流、个体记录与日志会整体归档到「过往尝试」，旧检查点不能再续跑；批准与自检结论一并作废，保存后需要重新自检并批准。",
      "Cancel": "取消",
      "Continue editing": "继续修改",
      "Saved, re-running self-check...": "已保存，正在重新自检…",
      "Saving...": "保存中…",
      "Save and re-run self-check": "保存并重新自检",
      "Editing archives the current attempt": "修改代码会归档当前尝试",
      "Editable before start": "启动前可修改",
      "Task code": "任务代码",
      "Only the region between EVOLVE-BLOCK-START and EVOLVE-BLOCK-END is rewritten by OpenEvolve, so both markers must stay.": "只有 EVOLVE-BLOCK-START 与 EVOLVE-BLOCK-END 之间的部分会被 OpenEvolve 反复改写，这两个标记必须保留。",
      "Evaluator": "评估器",
      "The evaluator defines how the score is computed; after editing it, earlier scores are no longer comparable.": "评估器决定分数的计算方式；修改后，此前的分数不再可比。",
      "Evolution has not started yet: after approval, every program, metric and piece of code will be listed here by iteration.": "还没有开始进化：批准之后，这里会按轮次列出每个个体、指标与代码。",
      "This run predates per-iteration records: rounds and metrics come from the event stream, and only the best code was kept; new runs save code for every iteration.": "这次运行发生在逐轮记录上线之前：轮次与指标来自事件流，代码只保留了最优个体；新运行会保存每轮代码。",
      "No programs to draw a tree from yet.": "还没有个体可以画成树。",
      "root (seed program)": "根节点（初始解）",
      "This run has no per-iteration code; nodes come from the event stream only.": "这次运行没有逐轮代码，节点只来自事件流。",
      "Loading settings...": "正在读取配置…",
      "Saved": "已保存",
      "Cleared": "已清除",
      "No usable interpreter found": "没有找到可用的解释器",
      "Settings": "配置",
      "Model access": "模型接入",
      "Using workspace .env": "使用工作区 .env",
      "Leave blank to keep current": "留空则不修改",
      "Clear the saved key": "清除已保存的 Key",
      "Clear": "清除",
      "Model": "模型",
      "Not set": "不设",
      "Evolution settings": "进化配置",
      "Iterations, checkpoint interval and stop target are adjusted per run in the right pane under \"Current evolution\"; only settings shared across tasks live here.": "轮数、存储间隔与停止目标按「每次运行」在右栏「当前进化」里调整；这里只放跨任务一致的设置。",
      "Islands": "岛屿数",
      "Population limit": "种群上限",
      "Parallel evaluations": "并行评估",
      "Evaluation timeout (s)": "评估超时（秒）",
      "Max code length": "代码长度上限",
      "diff mode": "diff 模式",
      "On (edit only the EVOLVE block, saves tokens)": "开（只改 EVOLVE 块，省 token）",
      "Off (rewrite the whole file, more stable)": "关（整份重写，结果更稳）",
      "Python environment": "Python 环境",
      "Interpreter": "解释器",
      "Probing": "探测中",
      "Probe": "探测",
      "No interpreter found": "没有找到解释器",
      "Available": "可用",
      "Unavailable": "不可用",
      "OpenEvolve not installed": "未安装 OpenEvolve",
      "Saving": "保存中",
      "Save settings": "保存配置",
      "Title cannot be empty; kept the original name": "标题不能为空，已恢复原名",
      "Title updated": "标题已更新",
      "Evolution history": "进化历史",
      "No runs yet. In the conversation, ask the agent to call the openevolve tool to prepare an evolution.": "还没有任何运行。在对话里让 agent 调用 openevolve 工具准备一次进化即可。",
      "The latest best program did not pass evaluation": "最近一次最优个体未通过评估",
      "Evaluation failed": "评估失败",
      "No best yet": "暂无最优",
      "Click again to delete this run": "再点一次就删除这次运行",
      "Delete this run": "删除这次运行",
      "Delete?": "删除?",
      "Select a run on the left to see its full evolution record here.": "从左侧选一次运行，这里显示它的完整演化记录。",
      "Task title": "任务标题",
      "Rename task (display only; does not affect code, budget or approval)": "重命名任务（只影响显示，不影响代码、预算与批准）",
      "Rename task": "重命名任务",
      "A task with this name already exists": "已有同名任务",
      "Monitor in right pane": "在右栏监控",
      "Refresh": "刷新",
      "Iterations": "轮次",
      "Evaluated": "已评估",
      "Elapsed": "用时",
      "Task overview": "任务概述",
      "Goal": "目标",
      "(this run recorded no task description)": "（这次运行没有记录任务描述）",
      "Metric": "指标",
      "Stop target": "停止目标",
      "Not set (run until the budget is exhausted)": "不设（跑满预算为止）",
      "auto": "自动",
      "(not recorded)": "（未记录）",
      "Directory": "目录",
      "Checkpoint": "检查点",
      "Last archive": "上次归档",
      "Code saved, re-running self-check": "代码已保存，正在重新自检",
      "Best result": "最优结果",
      "No best program yet: once the first iteration produces an evaluable candidate, its score, lineage and code appear here.": "还没有最优个体：第一轮产出一个可评估的候选之后，这里会显示它的分数、来源与代码。",
      "Event stream": "事件流",
      "Evolution tree": "进化树",
      "Evolution record": "演化记录",
      "Current evolution": "当前进化",
      "No runs yet. Ask the agent in the conversation to prepare an evolution, or check history under \"Evolution\" in the left column.": "还没有运行。先在对话里让 agent 准备一次进化，或用左栏「进化」查看历史。",
      "Task status overview": "任务状态总览",
      "Expand run-specific settings": "展开任务独立配置",
      "Collapse run-specific settings": "收起任务独立配置",
      "Run-specific settings": "任务独立配置",
      "Maximum iterations for this run": "这次运行最多跑几轮",
      "Blank = auto (half the budget)": "留空 = 自动（预算的一半）",
      "Checkpoint every": "存储间隔",
      "Finish early once this score is reached; blank = run the full budget": "达到这个分数就提前结束；留空 = 跑满轮数",
      "Write to config.yaml and run.json; a self-check runs in the background after saving": "写入 config.yaml 与 run.json；保存后在后台重新自检",
      "No changes": "没有改动",
      "Save": "保存",
      "Editable after stopping": "停止后可修改",
      "Start over archives the current progress": "重新开始会归档现有进度",
      "The previous attempt was archived to .dsh/attempts/ and the run restarted": "上一次尝试已归档到 .dsh/attempts/，已重新开始",
      "Archive and start over": "归档并重新开始",
      "The budget is used up; raise \"iterations\" above first": "预算已经跑完，先把上面的「轮数」调大",
      "Resuming...": "续跑中…",
      "Starting...": "启动中…",
      "Approve and start": "批准并启动",
      "Start evolution": "启动进化",
      "Stopping...": "停止中…",
      "Stop": "停止",
      "Checking...": "自检中…",
      "Re-run self-check": "重新自检",
      "failed": "失败",
      "Evolution log": "进化记录",
      "View full history →": "查看全部历史 →",
      "Model call rejected: the API key is invalid or expired; replace it with a valid key under \"Settings\"": "模型调用被拒绝：API key 无效或已过期，请在「配置」里换成有效的 key",
      "The model returned no usable code this iteration (most common when the output budget is spent on reasoning)": "模型这一轮没有返回可用的代码（输出预算被推理耗尽时最常见）",
      "The model returned no applicable diff": "模型没有返回可应用的 diff",
      "The generated code exceeded max_code_length": "生成的代码超过了 max_code_length",
      "Model call failed": "调用模型失败",
      "Unknown event": "未知事件",
      " (target score was already reached last time, ignored here)": "（目标分数上次已达成，本次忽略）",
      "some iterations": "部分轮次",
      "Evolution started": "进化开始",
      "Evolution": "进化",
      "Unknown": "未知"
    }

    // Copy that interpolates values, keyed with {0}, {1}, ... placeholders.
    const ZH_TEMPLATE_DICTIONARY = {
      "{0}s ago": "{0} 秒前",
      "{0}m ago": "{0} 分钟前",
      "{0}h ago": "{0} 小时前",
      "{0}d ago": "{0} 天前",
      "{0}m {1}s": "{0} 分 {1} 秒",
      "{0}s": "{0} 秒",
      "iteration {0} / {1} · {2}%": "第 {0} / {1} 轮 · {2}%",
      "Copy failed: {0}": "复制失败：{0}",
      "{0} · {1} lines": "{0} · {1} 行",
      "✗ Self-check {0}/{1} passed": "✗ 自检 {0}/{1} 通过",
      "! Self-check {0}/{1} passed · {2} warnings": "! 自检 {0}/{1} 通过 · {2} 项提醒",
      "✓ Self-check {0}/{1} passed": "✓ 自检 {0}/{1} 通过",
      "Previous attempts{0}": "过往尝试{0}",
      "Cannot read archive: {0}": "读不到归档：{0}",
      "iteration {0} checkpoint": "第 {0} 轮检查点",
      "iteration {0}": "第 {0} 轮",
      "generation {0}": "第 {0} 代",
      "island {0}": "岛屿 {0}",
      "Failed to load code: {0}": "读取代码失败：{0}",
      "Parent {0} (click to locate)": "父代 {0}（点击定位）",
      "Parent {0} (this run has no record of that program)": "父代 {0}（这次运行没有记录该个体）",
      "parent #{0}": "父 #{0}",
      "No candidate produced -- {0} (raw record: {1})": "未产出候选 —— {0}（原始记录：{1}）",
      "program id {0}": "个体 id {0}",
      "{0} programs": "{0} 个",
      "{0} failed": "{0} 个失败",
      "iteration {0} · generation {1}": "第 {0} 轮 · 第 {1} 代",
      "Collapse {0}": "收起{0}",
      "Expand {0}": "展开{0}",
      "Cannot read {0}: {1}": "读不到{0}：{1}",
      "Only the latest {0} of {1} iterations are shown here; earlier ones are under \"Evolution history\" in the left column.": "这里只显示最近 {0} 轮（共 {1} 轮），更早的轮次在左栏「进化历史」里查看。",
      "program {0}": "个体 {0}",
      "iteration {0} · generation {1} · island {2}": "第 {0} 轮 · 第 {1} 代 · 岛屿 {2}",
      "score {0}": "分数 {0}",
      "parent {0}": "父代 {0}",
      "Failed to load settings: {0}": "读取配置失败：{0}",
      "Save failed: {0}": "保存失败：{0}",
      "Clear failed: {0}": "清除失败：{0}",
      "Probe failed: {0}": "探测失败：{0}",
      "Saved {0}": "已保存 {0}",
      "Missing {0}": "缺 {0}",
      "A task named \"{0}\" already exists; choose another name": "已有同名任务「{0}」，请换一个名字",
      "Rename failed: {0}": "重命名失败：{0}",
      "Deleted: {0}": "已删除：{0}",
      "Delete failed: {0}": "删除失败：{0}",
      "Failed to open monitor: {0}": "打开监控失败：{0}",
      "{0} runs": "{0} 次",
      "Failure reason: {0}": "失败原因：{0}",
      "{0} (stops early once reached)": "{0}（达到即提前结束）",
      "{0} iterations": "{0} 轮",
      "iteration {0} (can resume from the right pane)": "第 {0} 轮（可从右栏继续）",
      "Code saved; the previous attempt was archived to {0}, re-running self-check": "代码已保存；上一次尝试已归档到 {0}，正在重新自检",
      "first appeared at iteration {0}": "出现在第 {0} 轮",
      "{0} failed: {1}": "{0} 失败：{1}",
      "checkpoint every {0} iterations": "存储间隔 {0} 轮",
      "stop target {0}": "停止目标 {0}",
      "{0} / {1} iterations · {2}%": "{0} / {1} 轮 · {2}%",
      "Resumed from the checkpoint at iteration {0}": "从第 {0} 轮的检查点继续",
      "Checkpoint: iteration {0}": "检查点：第 {0} 轮",
      "Checkpoint saved{0}{1}": "已保存检查点{0}{1}",
      "The checkpoint at iteration {0}, the event stream, program records and logs are all moved to .dsh/attempts/; once archived it cannot be resumed from here. To continue instead, click \"Resume from iteration {1}\".": "第 {0} 轮的检查点、事件流、个体记录和日志会整体挪进 .dsh/attempts/，归档后不能再从这里续跑；要接着跑请点「从第 {1} 轮继续」。",
      "Resume from iteration {0}": "从第 {0} 轮继续",
      "Failed to open history: {0}": "打开历史失败：{0}",
      "iteration {0} evaluated new program {1} → {2}{3}": "第 {0} 轮评估新个体 {1} → {2}{3}",
      "New best program {0} → {1}": "新的最优个体 {0} → {1}",
      "Iteration {0} skipped: {1}": "第 {0} 轮跳过：{1}",
      " at iteration {0}": "第 {0} 轮",
      ", {0} iterations left": "，剩余 {0} 轮",
      "Resumed from the checkpoint at iteration {0}{1}{2}": "从第 {0} 轮的检查点继续{1}{2}",
      "iterations {0}": "第 {0} 轮",
      "Resume dropped {0} results that were not in the checkpoint ({1}); moved to previous attempts": "续跑舍弃了不在检查点里的 {0} 条结果（{1}），已移到过往尝试",
      "Evolution finished: {0}": "进化结束：{0}",
      "Failed to open right-pane tab: {0}": "打开右栏标签失败：{0}"
    }

    const ZH_EXTRA = {
      "API Base": "API 地址",
      "API Key": "API Key",
      "Budget": "预算",
      "Code": "代码",
      "OpenEvolve skipped this iteration": "OpenEvolve 跳过了这一轮",
      "no usable candidate": "没有可用的候选",
      "Editing the code archives the current workspace to \"Previous attempts\"": "修改代码会将当前现场归档到「过往尝试」",
      "Editing the code starts a new attempt: the current checkpoints, event stream, program records and logs are archived to \"Previous attempts\", old checkpoints can no longer be resumed, and the approval and self-check result are both voided. After saving you must run the self-check and approve again.": "修改代码等于换了一次尝试：当前的检查点、事件流、个体记录与日志会整体归档到「过往尝试」，旧检查点不能再续跑；批准与自检结论一并作废，保存后需要重新自检并批准。",
      "Iterations, checkpoint interval and stop target are adjusted per run in the right pane under \"Current evolution\"; only settings shared across tasks live here.": "轮数、存储间隔与停止目标按「每次运行」在右栏「当前进化」里调整；这里只放跨任务一致的设置。",
      "Model call rejected: the API key is invalid or expired; replace it with a valid key under \"Settings\"": "模型调用被拒绝：API key 无效或已过期，请在「配置」里换成有效的 key",
      "No archived attempts yet. Clicking \"Start evolution\" to rerun moves the previous workspace here.": "还没有归档的尝试。点「启动进化」重新运行时，上一份现场会被挪到这里。",
      "No runs yet. Ask the agent in the conversation to prepare an evolution, or check history under \"Evolution\" in the left column.": "还没有运行。先在对话里让 agent 准备一次进化，或用左栏「进化」查看历史。",
      "Panel render error (send this to the agent to locate it):\n": "面板渲染出错（把这段发给 agent 即可定位）：\n",
      "The budget is used up; raise \"iterations\" above first": "预算已经跑完，先把上面的「轮数」调大"
    }
    const ZH_EXTRA_TEMPLATES = {
      "A task named \"{0}\" already exists; choose another name": "已有同名任务「{0}」，请换一个名字",
      "Only the latest {0} of {1} iterations are shown here; earlier ones are under \"Evolution history\" in the left column.": "这里只显示最近 {0} 轮（共 {1} 轮），更早的轮次在左栏「进化历史」里查看。",
      "The checkpoint at iteration {0}, the event stream, program records and logs are all moved to .dsh/attempts/; once archived it cannot be resumed from here. To continue instead, click \"Resume from iteration {1}\".": "第 {0} 轮的检查点、事件流、个体记录和日志会整体挪进 .dsh/attempts/，归档后不能再从这里续跑；要接着跑请点「从第 {1} 轮继续」。"
    }

    /* ------------------------------------------------------------------ apply */

    return {
      inject: ['slots', 'layout', 'sidebarRightTabs', 'sidebarRight', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(LOCALE_NS, {
          zh: { ...ZH_DICTIONARY, ...ZH_TEMPLATE_DICTIONARY, ...ZH_EXTRA, ...ZH_EXTRA_TEMPLATES },
          en: Object.fromEntries(Object.keys({ ...ZH_DICTIONARY, ...ZH_TEMPLATE_DICTIONARY, ...ZH_EXTRA, ...ZH_EXTRA_TEMPLATES }).map(key => [key, key])),
        }), 'openevolve: locale dictionary')
        t = ctx.locale.bind(LOCALE_NS)
        // The right pane is a session-level seat: when the global panel occupies main there is no session surface, and openTab throws
        // "no session surface is mounted". So switch back to the conversation first, then retry a few times.
        const openMonitor = (attempt = 0) => {
          try {
            ctx.sidebarRight.openTab(TAB_KIND)
            reportUiError(null)
            return
          } catch (error) {
            const message = (error && error.message) || String(error)
            if (message.includes('no session surface is mounted') && attempt < 12) {
              try {
                // selectPanel(null) is what returns to the conversation; passing 'conversation' is treated as an unregistered panel.
                ctx.layout.selectPanel(null)
              } catch {
                // If switching back fails, show the error; better than silence.
              }
              setTimeout(() => openMonitor(attempt + 1), attempt === 0 ? 60 : 120)
              return
            }
            console.warn('openevolve: sidebarRight.openTab failed', error)
            reportUiError(tt`Failed to open right-pane tab: ${message}`)
          }
        }
        globalThis.__dshOpenevolveOpenHistory = () => {
          try {
            ctx.layout.selectPanel(PANEL_ID)
          } catch {
            // The layout seat is optional; the right pane still shows the run.
          }
        }
        globalThis.__dshOpenevolveOpenMonitor = openMonitor

        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist', id: PANEL_ID, order: 40, label: () => t('Evolution'),
        }, PanelGlyph))

        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main', key: PANEL_ID,
        }, withBoundary(HistoryPage)))

        ctx.effect(() => ctx.sidebarRightTabs.register({
          id: TAB_ID,
          kind: TAB_KIND,
          title: () => t('Evolution'),
        }))

        ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab', key: TAB_ID,
        }, withBoundary(RunMonitor)))
      },
    }
  },
})
