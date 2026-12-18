window.__ModuleLoader__.load({
  id: 'reinventing-the-translation-wheel',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useRef, useCallback } = React
    const API = '/dsh-pdf-translator/api'
    const WRITE = 'x-dsh-pdf-translator-write'
    const SESSION = 'x-dsh-pdf-translator-session'

    const ui = { open: false, sessionId: '' }
    const listeners = new Set()
    function publish(patch) {
      Object.assign(ui, patch)
      for (const fn of listeners) fn()
    }
    function subscribe(fn) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    }
    const fmtNumber = (n) => Number(n || 0).toLocaleString('zh-CN')

    async function api(path, sessionId, init = {}) {
      const method = init.method || 'GET'
      const headers = new Headers(init.headers || {})
      if (sessionId) headers.set(SESSION, sessionId)
      let body = init.body
      if (method !== 'GET' && method !== 'HEAD') {
        headers.set(WRITE, '1')
        if (!headers.has('content-type')) headers.set('content-type', 'application/json')
      }
      let res
      try {
        res = await fetch(API + path, { ...init, method, headers, body })
      } catch (error) {
        if (error?.name === 'AbortError') throw error
        throw new Error(`无法连接本地翻译服务：${error?.message || String(error)}`)
      }
      const payload = await res.json().catch(() => null)
      if (!payload) throw new Error(`本地翻译服务返回非 JSON（HTTP ${res.status}）`)
      if (!payload.ok) throw new Error(payload.error?.message || '请求失败')
      return payload.data
    }

    const C = {
      text: 'var(--dsw-alias-label-primary)',
      secondary: 'var(--dsw-alias-label-secondary)',
      border: 'var(--dsw-alias-border-l1)',
      borderStrong: 'var(--dsw-alias-border-l2)',
      surface: 'var(--dsw-alias-bg-layer-1)',
      nested: 'var(--dsw-alias-bg-layer-2)',
      base: 'var(--dsw-alias-bg-base)',
      accent: 'var(--dsw-alias-brand-primary)',
      error: 'var(--dsw-alias-state-error-primary)',
      success: 'var(--dsw-alias-state-success-primary)',
      warn: 'var(--dsw-alias-state-warn-primary)',
    }
    const S = {
      launch: {
        display: 'inline-flex', alignItems: 'center', gap: '5px', height: '28px', padding: '0 9px', borderRadius: '8px',
        border: `1px solid ${C.border}`, background: C.nested, color: C.text, cursor: 'pointer', fontSize: '12px', fontWeight: 550, whiteSpace: 'nowrap', fontFamily: 'inherit',
      },
      overlay: {
        position: 'fixed', inset: 0, zIndex: 10000, background: 'rgba(0,0,0,0.48)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '16px', boxSizing: 'border-box',
      },
      modal: {
        width: 'min(820px, 100%)', maxHeight: '90vh', overflow: 'auto', background: C.surface, color: C.text,
        border: `1px solid ${C.border}`, borderRadius: '16px', boxShadow: '0 24px 70px rgba(0,0,0,0.38)', padding: '22px 24px 24px', boxSizing: 'border-box', fontSize: '13px', lineHeight: 1.55,
        fontFamily: 'inherit',
      },
      header: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: '12px', marginBottom: '14px' },
      h2: { margin: 0, fontSize: '18px', fontWeight: 650, letterSpacing: '.01em' },
      sub: { margin: '4px 0 0 0', color: C.secondary, fontSize: '12px' },
      close: { border: 'none', background: 'transparent', color: C.secondary, fontSize: '22px', lineHeight: 1, cursor: 'pointer', padding: '0 4px', fontFamily: 'inherit' },
      section: { border: `1px solid ${C.border}`, borderRadius: '12px', padding: '13px 14px', marginTop: '12px', background: C.nested },
      label: { display: 'block', fontWeight: 600, fontSize: '12px', marginBottom: '6px', color: C.text },
      help: { color: C.secondary, fontSize: '11.5px', marginTop: '5px', lineHeight: 1.5 },
      row: { display: 'flex', gap: '8px', alignItems: 'center' },
      input: {
        width: '100%', boxSizing: 'border-box', background: C.base, color: C.text, border: `1px solid ${C.border}`,
        borderRadius: '8px', padding: '8px 10px', font: 'inherit', outlineColor: C.accent,
      },
      btn: {
        display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: '5px', borderRadius: '8px', padding: '7px 13px',
        font: 'inherit', fontWeight: 550, cursor: 'pointer', border: `1px solid ${C.border}`, background: C.base, color: C.text, whiteSpace: 'nowrap',
      },
      btnPrimary: {
        display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: '6px', borderRadius: '9px', padding: '10px 18px',
        font: 'inherit', fontWeight: 650, cursor: 'pointer', border: '1px solid transparent', background: C.accent, color: C.base, whiteSpace: 'nowrap',
      },
      btnSmall: {
        border: `1px solid ${C.border}`, background: C.base, color: C.text, borderRadius: '7px', padding: '4px 9px', fontSize: '12px', cursor: 'pointer', fontFamily: 'inherit',
      },
      radioCard: (active) => ({
        display: 'flex', alignItems: 'flex-start', gap: '10px', padding: '10px 11px', borderRadius: '10px', cursor: 'pointer',
        border: `1px solid ${active ? C.accent : C.border}`, background: active ? C.base : 'transparent', marginTop: '8px',
      }),
      radioDot: (active) => ({
        width: '14px', height: '14px', borderRadius: '50%', border: `1.5px solid ${active ? C.accent : C.borderStrong}`, flex: '0 0 14px', marginTop: '3px',
        display: 'flex', alignItems: 'center', justifyContent: 'center', boxSizing: 'border-box',
      }),
      radioInner: (active) => ({ width: '7px', height: '7px', borderRadius: '50%', background: active ? C.accent : 'transparent' }),
      err: {
        marginTop: '12px', padding: '9px 11px', borderRadius: '9px', border: `1px solid ${C.error}`, color: C.error, background: C.nested, fontSize: '12px', whiteSpace: 'pre-wrap', wordBreak: 'break-word',
      },
      info: {
        marginTop: '10px', padding: '9px 11px', borderRadius: '9px', border: `1px solid ${C.border}`, color: C.secondary, background: C.nested, fontSize: '12px',
      },
      bar: { height: '8px', borderRadius: '99px', background: C.base, overflow: 'hidden', border: `1px solid ${C.border}`, marginTop: '9px' },
      barFill: (p) => ({ height: '100%', width: `${Math.max(2, Math.min(100, p))}%`, background: C.accent, transition: 'width .35s ease' }),
      mono: { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', fontSize: '11.5px', wordBreak: 'break-all' },
    }

    function ModelLine(props) {
      const { currentModel } = props
      return h('div', { style: { ...S.info, display: 'flex', justifyContent: 'space-between', gap: '12px', alignItems: 'center' } },
        h('span', null, '当前对话模型'),
        h('strong', { style: { fontWeight: 600, color: C.text } }, currentModel ? currentModel.label : '未能读取（请先在对话底部选择模型）')
      )
    }

    function RadioCard({ active, title, desc, onClick, children }) {
      const onKey = (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          onClick()
        }
      }
      return h('div', {
        role: 'radio', 'aria-checked': active, tabIndex: 0, onClick, onKeyDown: onKey,
        style: S.radioCard(active),
      },
        h('span', { style: S.radioDot(active) }, h('span', { style: S.radioInner(active) })),
        h('div', { style: { flex: 1, minWidth: 0 } },
          h('div', { style: { fontWeight: 600, fontSize: '13px' } }, title),
          h('div', { style: { color: C.secondary, fontSize: '11.5px', marginTop: '2px' } }, desc),
          active && children ? h('div', { style: { marginTop: '10px' }, onClick: (e) => e.stopPropagation() }, children) : null
        )
      )
    }

    function Modal({ sessionId }) {
      const [boot, setBoot] = useState(null)
      const [loading, setLoading] = useState(true)
      const [error, setError] = useState('')
      const [pdfPath, setPdfPath] = useState('')
      const [outputDir, setOutputDir] = useState('')
      const [engine, setEngine] = useState('session')
      const [dshProvider, setDshProvider] = useState('')
      const [dshModel, setDshModel] = useState('')
      const [apiBase, setApiBase] = useState('')
      const [apiModel, setApiModel] = useState('')
      const [apiProtocol, setApiProtocol] = useState('chat')
      const [concurrency, setConcurrency] = useState(3)
      const [reasoningPreference, setReasoningPreference] = useState('auto')
      const [apiKey, setApiKey] = useState('')
      const [hasKey, setHasKey] = useState(false)
      const [providers, setProviders] = useState([])
      const [providerLoading, setProviderLoading] = useState(false)
      const [providersLoaded, setProvidersLoaded] = useState(false)
      const [uploading, setUploading] = useState(false)
      const [picking, setPicking] = useState(false)
      const [exporting, setExporting] = useState(false)
      const [clearing, setClearing] = useState('')
      const [cacheFeedback, setCacheFeedback] = useState(null)
      const [starting, setStarting] = useState(false)
      const [job, setJob] = useState(null)
      const fileRef = useRef(null)
      const pickAbortRef = useRef(null)

      useEffect(() => {
        let cancelled = false
        setLoading(true)
        api('/bootstrap', sessionId).then((data) => {
          if (cancelled) return
          setBoot(data)
          const s = data.settings || {}
          setEngine('session')
          setDshProvider(s.dshProvider || data.currentModel?.provider || '')
          setDshModel(s.dshModel || '')
          setApiBase(s.apiBase || '')
          setApiModel(s.apiModel || '')
          setApiProtocol(s.apiProtocol === 'responses' ? 'responses' : 'chat')
          setConcurrency(Math.min(6, Math.max(1, Number(s.concurrency) || 3)))
          setReasoningPreference(String(s.reasoningPreference || 'auto'))
          setHasKey(Boolean(s.hasApiKey))
          setOutputDir(s.outputDir || data.defaultOutputRoot || '')
          if (data.activeJob) setJob(data.activeJob)
          else if (data.recentJobs?.length) setJob(data.recentJobs[0])
        }).catch((err) => { if (!cancelled) setError(String(err.message || err)) }).finally(() => { if (!cancelled) setLoading(false) })
        return () => { cancelled = true }
      }, [sessionId])

      useEffect(() => {
        if (!ui.open) return
        const onKey = (e) => { if (e.key === 'Escape') publish({ open: false }) }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [])

      // Closing the panel cancels a still-open native folder chooser.
      useEffect(() => () => {
        try { pickAbortRef.current?.abort() } catch { /* ignore */ }
      }, [])

      const loadProviders = useCallback(async () => {
        if (providersLoaded || providerLoading) return
        setProviderLoading(true)
        try {
          const data = await api('/providers', sessionId)
          const list = (data.providers || []).filter((p) => p.models && p.models.length)
          setProviders(list)
          setProvidersLoaded(true)
          const cur = data.current || {}
          const preferred = list.find((p) => p.id === dshProvider) || list.find((p) => p.id === cur.provider) || list[0]
          if (preferred) {
            setDshProvider(preferred.id)
            const saved = list.find((p) => p.id === dshProvider)?.models.find((m) => m.id === dshModel)
            const currentModel = preferred.id === cur.provider ? preferred.models.find((m) => m.id === cur.model) : null
            setDshModel(saved?.id || currentModel?.id || preferred.models[0].id)
          }
        } catch (err) {
          setError(String(err.message || err))
        } finally {
          setProviderLoading(false)
        }
      }, [providersLoaded, providerLoading, dshProvider, sessionId])

      useEffect(() => {
        if (engine === 'dsh' && !providersLoaded) void loadProviders()
      }, [engine, providersLoaded, loadProviders])

      const jobActive = Boolean(job && ['queued', 'running'].includes(job.status))
      const stopping = Boolean(job && job.status === 'cancelling')
      const running = jobActive || stopping
      useEffect(() => {
        if (!job || !['queued', 'running', 'cancelling'].includes(job.status)) return
        let stopped = false
        const tick = async () => {
          try {
            const next = await api(`/jobs/${encodeURIComponent(job.id)}`, sessionId)
            if (!stopped) setJob(next)
          } catch { /* transient poll failure */ }
        }
        const timer = setInterval(tick, 1200)
        void tick()
        return () => { stopped = true; clearInterval(timer) }
      }, [job?.id, job?.status, sessionId])

      const chooseFile = async (event) => {
        const file = event.target.files?.[0]
        event.target.value = ''
        if (!file) return
        if (!/\.pdf$/i.test(file.name)) { setError('请选择 PDF 文件'); return }
        setUploading(true)
        setError('')
        try {
          const buf = await file.arrayBuffer()
          const data = await api(`/upload?name=${encodeURIComponent(file.name)}`, sessionId, {
            method: 'POST', headers: { 'content-type': 'application/pdf' }, body: buf,
          })
          setPdfPath(data.path)
        } catch (err) {
          setError(String(err.message || err))
        } finally {
          setUploading(false)
        }
      }

      const start = async () => {
        if (!pdfPath.trim()) { setError('请先填写 PDF 路径，或点“选择 PDF…”上传一份文献。'); return }
        if (engine === 'api' && (!apiBase.trim() || !apiModel.trim())) { setError('外部 API 需要填写 Base URL 和模型名。'); return }
        if (engine === 'dsh' && (!dshProvider || !dshModel)) { setError('请选择 DSH 的 provider 和模型。'); return }
        setStarting(true)
        setError('')
        try {
          const payload = {
            pdfPath: pdfPath.trim(), outputDir: outputDir.trim(), engine,
            dshProvider, dshModel, apiBase: apiBase.trim(), apiModel: apiModel.trim(),
            apiProtocol, concurrency: Number(concurrency) || 3,
            reasoningPreference,
          }
          if (apiKey.trim()) payload.apiKey = apiKey.trim()
          const started = await api('/start', sessionId, { method: 'POST', body: JSON.stringify(payload) })
          setJob(started)
          if (apiKey.trim()) { setHasKey(true); setApiKey('') }
        } catch (err) {
          setError(String(err.message || err))
        } finally {
          setStarting(false)
        }
      }

      const pickFolder = async () => {
        if (picking) return
        setPicking(true)
        setError('')
        const controller = new AbortController()
        pickAbortRef.current = controller
        try {
          const data = await api('/pick', sessionId, { method: 'POST', body: '{}', signal: controller.signal })
          if (data?.path) setOutputDir(data.path)
        } catch (err) {
          if (err?.name === 'AbortError') return
          setError(String(err.message || err))
        } finally {
          if (pickAbortRef.current === controller) pickAbortRef.current = null
          setPicking(false)
        }
      }

      const cancel = async () => {
        if (!job) return
        try {
          const next = await api('/cancel', sessionId, { method: 'POST', body: JSON.stringify({ jobId: job.id }) })
          setJob(next)
        } catch (err) { setError(String(err.message || err)) }
      }

      const reveal = async (target) => {
        if (!job) return
        try { await api('/reveal', sessionId, { method: 'POST', body: JSON.stringify({ jobId: job.id, target }) }) }
        catch (err) { setError(String(err.message || err)) }
      }

      const exportDiagnostics = async () => {
        if (!job || exporting) return
        setExporting(true)
        setError('')
        try {
          const data = await api(`/jobs/${encodeURIComponent(job.id)}/report`, sessionId)
          const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' })
          const url = URL.createObjectURL(blob)
          const link = document.createElement('a')
          link.href = url
          link.download = `pdf-translator-${job.id}.json`
          document.body.appendChild(link)
          link.click()
          link.remove()
          setTimeout(() => { try { URL.revokeObjectURL(url) } catch { /* ignore */ } }, 1000)
        } catch (err) {
          setError(String(err.message || err))
        } finally {
          setExporting(false)
        }
      }

      const clearCaches = async (mode) => {
        if (clearing) return
        if (running || starting) {
          setCacheFeedback({ text: '有翻译任务正在运行或启动中，请等待结束后再清理缓存。', error: true })
          return
        }
        if (mode === 'current' && !job) {
          setCacheFeedback({ text: '当前没有可清理的任务。', error: true })
          return
        }
        const confirmed = window.confirm(mode === 'current'
          ? '确定清理本次翻译缓存吗？\n\n将删除该任务输出目录下的 .work 工作目录（分析/缓存/中间文件），以及若为上传副本的 PDF。\n不会删除最终翻译 PDF、Markdown、图片或原始 PDF。'
          : '确定清理既往所有翻译缓存吗？\n\n将删除插件 uploads 下的上传 PDF 副本、jobs 下的历史任务目录，以及已知输出目录中带有插件缓存的 .work 目录。\n不会删除最终翻译 PDF、Markdown、图片或原始 PDF。')
        if (!confirmed) return
        setClearing(mode)
        setCacheFeedback(null)
        try {
          const data = await api(mode === 'current' ? '/cache/clear-current' : '/cache/clear-all', sessionId, {
            method: 'POST',
            body: JSON.stringify(mode === 'current' ? { jobId: job.id } : {}),
          })
          const mb = (Number(data?.freedBytes) || 0) / (1024 * 1024)
          const skipped = Array.isArray(data?.skipped) ? data.skipped.length : 0
          const errors = Array.isArray(data?.errors) ? data.errors.length : 0
          let text = `已清理 ${fmtNumber(data?.removedFiles || 0)} 个文件，释放约 ${mb.toFixed(2)} MB。最终翻译 PDF、Markdown 与图片未删除。`
          if (mode === 'current' && data?.uploadRemoved) text += ' 上传的 PDF 副本已删除，重新翻译需重新选择 PDF。'
          if (skipped) text += ` 跳过 ${skipped} 项。`
          if (errors) text += ` ${errors} 项失败：${data.errors.slice(0, 2).join('；')}`
          setCacheFeedback({ text, error: errors > 0 })
        } catch (err) {
          setCacheFeedback({ text: `清理失败：${String(err.message || err)}`, error: true })
        } finally {
          setClearing('')
        }
      }

      if (loading) {
        return h('div', { style: S.overlay, onMouseDown: (e) => { if (e.target === e.currentTarget) publish({ open: false }) } },
          h('div', { style: S.modal, role: 'dialog', 'aria-modal': 'true', 'aria-label': 'PDF 文献翻译' }, h('div', { style: S.sub }, '正在读取当前对话模型与插件设置…'))
        )
      }

      const providerObj = providers.find((p) => p.id === dshProvider)
      const modelOptions = providerObj?.models || []
      const terminal = job && !['queued', 'running'].includes(job.status)
      const res = job?.status === 'completed' ? job.result : null
      const warnings = Array.isArray(job?.warnings) ? job.warnings : []
      const canPickFolder = boot?.canPickFolder === true

      return h('div', { style: S.overlay, onMouseDown: (e) => { if (e.target === e.currentTarget) publish({ open: false }) } },
        h('div', { style: S.modal, role: 'dialog', 'aria-modal': 'true', 'aria-label': 'PDF 文献翻译', onMouseDown: (e) => e.stopPropagation() },
          h('div', { style: S.header },
            h('div', null,
              h('h2', { style: S.h2 }, 'PDF 文献翻译'),
              h('p', { style: S.sub }, '解析正文、图表、图注 → 上下文翻译 → 原文区块内中文回填。输出 Markdown、image 文件夹与忠实排版 PDF。')
            ),
            h('button', { type: 'button', style: S.close, 'aria-label': '关闭', onClick: () => publish({ open: false }) }, '×')
          ),
          h(ModelLine, { currentModel: boot?.currentModel }),
          error ? h('div', { style: S.err, role: 'alert' }, error) : null,
          h('div', { style: S.section },
            h('label', { style: S.label, htmlFor: 'pdf-translator-path' }, '① 选择文献 PDF'),
            h('div', { style: S.row },
              h('input', { id: 'pdf-translator-path', style: { ...S.input, flex: 1 }, value: pdfPath, placeholder: '绝对路径，例如 E:\\文献\\paper.pdf', onChange: (e) => setPdfPath(e.target.value), disabled: running || uploading }),
              h('button', { type: 'button', style: S.btn, onClick: () => fileRef.current?.click(), disabled: running || uploading }, uploading ? '上传中…' : '选择 PDF…'),
              h('input', { ref: fileRef, type: 'file', accept: '.pdf,application/pdf', style: { display: 'none' }, onChange: chooseFile })
            ),
            h('div', { style: S.help }, '“选择 PDF…”会把文件副本保存到 DSH 的本机插件数据目录；也可以直接粘贴本机路径。'),
            h('label', { style: { ...S.label, marginTop: '11px' }, htmlFor: 'pdf-translator-outdir' }, '输出根目录'),
            h('div', { style: S.row },
              h('input', { id: 'pdf-translator-outdir', style: { ...S.input, flex: 1 }, value: outputDir, placeholder: boot?.defaultOutputRoot || '', onChange: (e) => setOutputDir(e.target.value), disabled: running }),
              canPickFolder ? h('button', { type: 'button', style: S.btn, onClick: pickFolder, disabled: running || picking }, picking ? '选择中…' : '选择文件夹…') : null
            ),
            h('div', { style: S.help }, '在该目录下新建以论文标题命名的子文件夹，写入解析稿、翻译稿、译文 PDF 和 image/。'),
            boot && !canPickFolder ? h('div', { style: S.help }, boot.directoryPicker === 'browse'
              ? '当前 DSH 使用内置目录浏览模式（通常为远程或无法访问本机桌面的会话），本面板无法调起系统文件夹对话框；请直接填写上面的路径。'
              : '当前 DSH 未提供本机目录选择能力；请直接填写上面的路径。') : null
          ),
          h('div', { style: S.section },
            h('div', { style: S.label }, '② 翻译模型（开始前请确认）'),
            h(RadioCard, { active: engine === 'session', title: '当前对话模型（默认）', desc: '直接使用本对话当前选中的模型，不额外填写 API Key。', onClick: () => setEngine('session') }),
            h(RadioCard, { active: engine === 'dsh', title: '其他 DSH 模型', desc: '从 DSH 已配置的 provider / model 中选择另一个模型。', onClick: () => setEngine('dsh') },
              providerLoading ? h('div', { style: S.help }, '正在读取 DSH 模型目录…') : null,
              !providerLoading && providersLoaded && providers.length === 0 ? h('div', { style: { ...S.help, color: C.warn } }, '没有读取到可用模型，请先在 DSH 设置中配置另一个模型 provider。') : null,
              providers.length ? h('div', { style: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' } },
                h('select', { style: S.input, value: dshProvider, disabled: running, onChange: (e) => {
                  const id = e.target.value
                  setDshProvider(id)
                  const p = providers.find((x) => x.id === id)
                  setDshModel(p?.models?.[0]?.id || '')
                } }, providers.map((p) => h('option', { key: p.id, value: p.id }, p.name || p.id))),
                h('select', { style: S.input, value: dshModel, disabled: running, onChange: (e) => setDshModel(e.target.value) },
                  modelOptions.map((m) => h('option', { key: m.id, value: m.id }, m.name || m.id))
                )
              ) : null,
              h('div', { style: S.help }, '自动传入本会话的 prompt_cache_key，并使用稳定长上下文前缀与并发请求以提升供应商端缓存命中；推理强度请在下方选择。')
            ),
            h(RadioCard, { active: engine === 'api', title: '外部 API（OpenAI 兼容）', desc: '对接其它平台或本地网关；Key 只保留在当前 DSH 进程内存。', onClick: () => setEngine('api') },
              h('div', { style: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' } },
                h('div', null,
                  h('label', { style: { ...S.label, fontSize: '11px' } }, 'Base URL'),
                  h('input', { style: S.input, value: apiBase, placeholder: 'https://api.deepseek.com/v1', onChange: (e) => setApiBase(e.target.value), disabled: running })
                ),
                h('div', null,
                  h('label', { style: { ...S.label, fontSize: '11px' } }, '模型名'),
                  h('input', { style: S.input, value: apiModel, placeholder: 'deepseek-chat / gpt-4o-mini …', onChange: (e) => setApiModel(e.target.value), disabled: running })
                )
              ),
              h('label', { style: { ...S.label, fontSize: '11px', marginTop: '9px' } }, 'API Key' + (hasKey ? '（已保存于本次运行，可留空沿用）' : '')),
              h('input', { style: S.input, type: 'password', autoComplete: 'off', value: apiKey, placeholder: hasKey ? '••••••••（留空沿用）' : 'sk-…', onChange: (e) => setApiKey(e.target.value), disabled: running }),
              h('label', { style: { ...S.label, fontSize: '11px', marginTop: '9px' } }, 'API 协议'),
              h('select', { style: S.input, value: apiProtocol, disabled: running, onChange: (e) => setApiProtocol(e.target.value) },
                h('option', { value: 'chat' }, 'Chat Completions（/chat/completions，兼容多数供应商）'),
                h('option', { value: 'responses' }, 'OpenAI Responses（/responses，gpt-5/6 等；直连并带 prompt_cache_key）')
              ),
              h('div', { style: S.help }, 'Base URL 可写到 /v1 或完整 endpoint。若 DSH 中的外部供应商显示为 openai-responses，建议选 Responses 直连以绕过 DSH 转发并启用缓存键；Chat 模式也使用同一稳定长前缀。')
            ),
            h('div', { style: { ...S.info, marginTop: '10px', lineHeight: 1.6 } },
              h('strong', { style: { color: C.text, fontWeight: 600 } }, '本地模型建议：'),
              '如果要用本地模型，建议先在 DSH 的「设置 → 模型」中接入本地模型，再回到本面板选择「其他 DSH 模型」，这样不必每次填写 Base URL、模型名和外部 API Key。若直接用「外部 API」对接本机或无需鉴权的模型（如本机 Ollama），API Key 可以留空。本机路由会自动启用质量优先的轻量模式：主翻译保持小批次、仅发送纯文本；主翻译完成后再用极小批次严格恢复行内格式（多 item 批量最多约 2 项/1200 字符，超长单元可单独成批，单 item 上限 4000 字符；只插标签不改字）。恢复成功则保留行内粗体/颜色/链接样式，失败则保留纯文本，忠实排版 PDF 仍会生成；云端路由保持原有格式恢复。'
            ),
            h('div', { style: { display: 'flex', alignItems: 'center', gap: '9px', flexWrap: 'wrap', marginTop: '11px', paddingTop: '10px', borderTop: `1px solid ${C.border}` } },
              h('label', { style: { fontSize: '12px', fontWeight: 600 } }, '并发请求数'),
              h('select', { style: { ...S.input, width: '76px', padding: '5px 7px' }, value: concurrency, disabled: running, onChange: (e) => setConcurrency(Number(e.target.value)) },
                [1, 2, 3, 4, 6].map((n) => h('option', { key: n, value: n }, `${n}`))
              ),
              h('label', { style: { fontSize: '12px', fontWeight: 600, marginLeft: '8px' } }, '推理强度'),
              h('select', { style: { ...S.input, width: '176px', padding: '5px 7px' }, value: reasoningPreference, disabled: running, onChange: (e) => setReasoningPreference(e.target.value) },
                h('option', { value: 'auto' }, '自动（默认：低强度）'),
                h('option', { value: 'off' }, '关闭思考（最快）'),
                h('option', { value: 'low' }, '低'),
                h('option', { value: 'medium' }, '中'),
                h('option', { value: 'high' }, '高（较慢、质量更稳）'),
                h('option', { value: 'conversation' }, '跟随当前对话设置')
              ),
              h('span', { style: S.help, marginTop: 0 }, '自动优先 low，模型不支持时回退可用档位（优先 medium/minimal/off/high）。off 最快；高密度术语/复杂图表可改中或高。外部 Chat Completions 选 off 会发送 reasoning_effort="none"（适配 Ollama Qwen3.5），不支持的服务自动回退为不带该字段。并发默认 3，遇限流可降为 1。')
            )
          ),
          h('div', { style: S.section },
            h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px', flexWrap: 'wrap' } },
              h('div', null,
                h('div', { style: S.label, marginBottom: 0 }, '③ 开始翻译'),
                h('div', { style: S.help, marginTop: '2px' }, '开始前请确认上面的 PDF、输出目录与模型设置。翻译会消耗所选模型额度。')
              ),
              h('div', { style: S.row },
              jobActive ? h('button', { type: 'button', style: { ...S.btn, color: C.error, borderColor: C.error }, onClick: cancel }, '取消任务') : stopping ? h('button', { type: 'button', style: { ...S.btn, opacity: .6, cursor: 'default' }, disabled: true }, '正在停止…') : null,
                job ? h('button', { type: 'button', style: S.btn, onClick: exportDiagnostics, disabled: exporting }, exporting ? '导出中…' : '导出诊断日志') : null,
                h('button', { type: 'button', style: { ...S.btnPrimary, opacity: running || starting || uploading ? .62 : 1, cursor: running || starting || uploading ? 'not-allowed' : 'pointer' }, disabled: running || starting || uploading, onClick: start }, starting ? '正在启动…' : stopping ? '正在停止…' : jobActive ? '翻译进行中…' : '开始翻译')
              )
            ),
            job ? h('div', { style: { marginTop: '13px', paddingTop: '12px', borderTop: `1px solid ${C.border}` } },
              h('div', { style: { display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: '10px' } },
                h('div', { style: { fontWeight: 600 } }, job.title || '翻译任务'),
                h('div', { style: { fontSize: '11.5px', color: job.status === 'failed' ? C.error : job.status === 'completed' ? C.success : C.secondary } },
                  job.status === 'completed' ? '已完成' : job.status === 'failed' ? '失败' : job.status === 'cancelled' ? '已取消' : job.status === 'cancelling' ? '正在停止…' : '运行中'
                )
              ),
              h('div', { style: S.help }, job.message || ''),
              h('div', { style: S.bar, role: 'progressbar', 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': job.progress || 0 }, h('div', { style: S.barFill(job.progress || 0) })),
              h('div', { style: { display: 'flex', justifyContent: 'space-between', marginTop: '4px', fontSize: '11px', color: C.secondary } },
                h('span', null, (job.modelLabel || job.engine || '') + (job.reasoningEffort ? ` · 推理强度 ${job.reasoningEffort}` : '') + (job.concurrency ? ` · 并发 ${job.concurrency}` : '')),
                h('span', null, `${job.progress || 0}%` + (job.totalItems ? ` · 译文项 ${job.doneItems}/${job.totalItems}` : '') + (job.totalBatches ? ` · 批次 ${job.doneBatches}/${job.totalBatches}` : ''))
              ),
              job.usage && job.usage.requests ? (() => {
                const u = job.usage
                const totalIn = (u.inputTokens || 0) + (u.cacheReadTokens || 0) + (u.cacheWriteTokens || 0)
                const hitRate = totalIn > 0 ? Math.round((u.cacheReadTokens || 0) * 100 / totalIn) : 0
                return h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '4px 14px', marginTop: '6px', fontSize: '11px', color: C.secondary } },
                  h('span', null, `请求 ${fmtNumber(u.requests)}`),
                  h('span', null, `输入 ${fmtNumber(totalIn)}（未缓存 ${fmtNumber(u.inputTokens)}）`),
                  h('span', { style: { color: (u.cacheReadTokens || 0) > 0 ? C.success : C.secondary, fontWeight: (u.cacheReadTokens || 0) > 0 ? 600 : 400 } }, `缓存命中 ${fmtNumber(u.cacheReadTokens)}${totalIn ? `（${hitRate}%）` : ''}`),
                  h('span', null, `输出 ${fmtNumber(u.outputTokens)}` + ((u.reasoningTokens || 0) > 0 ? `（含推理 ${fmtNumber(u.reasoningTokens)}）` : ''))
                )
              })() : null,
              job.status === 'completed' && res ? h('div', { style: { marginTop: '10px', display: 'flex', flexWrap: 'wrap', gap: '7px' } },
                h('button', { type: 'button', style: S.btnSmall, onClick: () => reveal('folder') }, '打开输出文件夹'),
                h('button', { type: 'button', style: S.btnSmall, onClick: () => reveal('pdf') }, '定位译文 PDF'),
                h('button', { type: 'button', style: S.btnSmall, onClick: () => reveal('markdown') }, '定位翻译稿'),
                h('button', { type: 'button', style: S.btnSmall, onClick: () => reveal('analysis') }, '定位解析稿')
              ) : null,
              res ? h('div', { style: { ...S.help, ...S.mono, marginTop: '9px', color: C.secondary } },
                h('div', null, `解析稿：${res.analysisMarkdown}`),
                h('div', null, `翻译稿：${res.translatedMarkdown}`),
                h('div', null, `译文 PDF：${res.translatedPdf}`),
                h('div', null, `图片目录：${res.imageDir}`)
              ) : null,
              terminal && job.error ? h('div', { style: S.err }, job.error) : null,
              warnings.length ? h('details', { style: { marginTop: '9px', color: C.secondary, fontSize: '12px' } },
                h('summary', { style: { cursor: 'pointer' } }, `处理说明 / 警告（${warnings.length}）`),
                h('div', { style: { marginTop: '6px', maxHeight: '170px', overflow: 'auto' } },
                  warnings.map((w, i) => h('div', { key: i, style: { padding: '2px 0', whiteSpace: 'pre-wrap', wordBreak: 'break-word' } }, `• ${w}`))
                )
              ) : null
            ) : null
          ),
          h('div', { style: S.section },
            h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px', flexWrap: 'wrap' } },
              h('div', null,
                h('div', { style: { ...S.label, marginBottom: 0 } }, '缓存清理'),
                h('div', { style: { ...S.help, marginTop: '2px' } }, '仅清理分析/翻译缓存（.work）、历史任务目录与上传副本；不会删除最终翻译 PDF、Markdown、图片或原始 PDF。')
              ),
              h('div', { style: S.row },
                h('button', { type: 'button', style: { ...S.btn, opacity: running || starting || clearing || !job ? .55 : 1, cursor: running || starting || clearing || !job ? 'not-allowed' : 'pointer' }, disabled: running || starting || !!clearing || !job, onClick: () => clearCaches('current') }, clearing === 'current' ? '清理中…' : '清理本次翻译缓存'),
                h('button', { type: 'button', style: { ...S.btn, opacity: running || starting || clearing ? .55 : 1, cursor: running || starting || clearing ? 'not-allowed' : 'pointer' }, disabled: running || starting || !!clearing, onClick: () => clearCaches('all') }, clearing === 'all' ? '清理中…' : '清理既往所有翻译缓存')
              )
            ),
            cacheFeedback ? h('div', { style: cacheFeedback.error ? S.err : S.info, role: cacheFeedback.error ? 'alert' : 'status' }, cacheFeedback.text) : null
          ),
          h('div', { style: { ...S.help, marginTop: '11px' } }, '提示：关闭面板不会中断已在运行的任务；可从输入框下方再次打开查看进度。')
        )
      )
    }

    function Overlay() {
      const [, force] = React.useReducer((x) => x + 1, 0)
      useEffect(() => subscribe(force), [])
      if (!ui.open) return null
      return h(Modal, { key: `${ui.sessionId || 'none'}`, sessionId: ui.sessionId })
    }

    function LaunchButton(props) {
      const onClick = () => {
        let sid = ui.sessionId
        try { sid = props?.sessionId || ctxSessionProvider?.() || ui.sessionId } catch { /* ignore */ }
        publish({ open: true, sessionId: sid || '' })
      }
      return h('button', {
        type: 'button', title: 'PDF 文献翻译：解析、翻译并生成忠实排版 PDF', 'aria-label': '打开 PDF 文献翻译',
        style: S.launch, onClick,
      }, h('span', { 'aria-hidden': 'true', style: { fontSize: '13px', fontWeight: 700, color: C.accent } }, '译'), h('span', null, '文献翻译'))
    }

    let ctxSessionProvider = null
    return {
      name: 'reinventing-the-translation-wheel',
      inject: ['slots'],
      apply(ctx) {
        ctxSessionProvider = () => {
          try {
            const sid = ctx.sessionId?.getSnapshot?.() || ctx.sidebarRight?.mounted?.getSnapshot?.()
            return typeof sid === 'string' ? sid : ''
          } catch { return '' }
        }
        ctx.effect(() => ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
          name: 'conversation.input.left', id: 'pdf-translator-launch', order: 35,
        }, LaunchButton)), 'dsh-pdf-translator: launch button')
        ctx.effect(() => ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay', id: 'pdf-translator-modal', order: 80,
        }, Overlay)), 'dsh-pdf-translator: modal')
      },
    }
  },
})
