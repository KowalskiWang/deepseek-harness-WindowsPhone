// What a phone does to an app that is not on screen, and what the app does about
// it: before a suspension everything is written down; after one the turns whose
// connection died ask again; after the system closed the app the page, the
// drafts and the unfinished tasks come back. Leaving the app frees the memory
// other apps need, because Windows closes the largest ones first.
import { ui, navigate, toast } from './store.js'
import { t } from './i18n.js'
import { clip, debounce } from '../core/util.js'
import { clearMarkdownCache } from './markdown.jsx'
import { uiSnapshot, restorablePages } from './ui-state.js'

const STATE_FILE = '/app/ui-state.json'
const LOG_FILE = '/app/lifecycle.json'
const LOG_MAX = 60

export function isHidden() { return typeof document !== 'undefined' && (document.hidden || document.visibilityState === 'hidden') }

export function installLifecycle(rt, platform) {
  const vfs = rt.vfs
  let log = null
  let savedText = ''
  let trimTimer = null

  // ---------------------------------------------------------------- a short log, readable over Device Portal
  const writeLog = debounce(() => vfs.writeJson(LOG_FILE, { build: typeof __DSH_BUILD__ !== 'undefined' ? __DSH_BUILD__ : 'dev', events: log }).catch(() => {}), 1500)
  vfs.readJson(LOG_FILE, null).catch(() => null).then((d) => { log = ((d && d.events) || []).concat(log || []).slice(-LOG_MAX) })
  function note(event, extra) {
    const keep = platform.keepState ? platform.keepState() : null
    const entry = Object.assign({ at: new Date().toISOString(), event, memory: platform.memory ? platform.memory() : null, running: running().length }, keep ? { held: keep.kind || false } : null, extra)
    log = (log || []).concat([entry]).slice(-LOG_MAX)
    writeLog()
  }
  const running = () => Object.keys(rt.agents).map(k => rt.agents[k]).filter(a => a.running && !a.isSubagent)

  // ---------------------------------------------------------------- page and drafts
  async function saveUi() {
    const snap = uiSnapshot(ui.stack, ui.drafts)
    const text = JSON.stringify(snap)
    if (text === savedText) return
    savedText = text
    await vfs.writeJson(STATE_FILE, Object.assign({ at: Date.now() }, snap)).catch(() => { savedText = '' })
  }
  const saveSoon = debounce(saveUi, 1500)
  ui.on('change', saveSoon)
  ui.on('draft', saveSoon)

  // ---------------------------------------------------------------- memory
  async function trim(keep, why) {
    clearMarkdownCache()
    const freed = await rt.trim(keep).catch(() => 0)
    if (platform.collectGarbage) platform.collectGarbage()
    if (freed) note('trim', { freed, why })
  }
  if (platform.onMemoryPressure) platform.onMemoryPressure(() => trim(0, 'pressure'))

  // ---------------------------------------------------------------- leaving and returning
  function onVisibility() {
    if (trimTimer) { clearTimeout(trimTimer); trimTimer = null }
    if (isHidden()) {
      // work done by now is safe even if the system closes the app without a word
      saveUi()
      rt.flush().catch(() => {})
      note('hidden')
      trimTimer = setTimeout(() => { trimTimer = null; if (isHidden()) trim(1, 'hidden') }, 3000)
    } else note('visible')
  }
  document.addEventListener('visibilitychange', onVisibility)
  // sessions opened one after the other in the foreground add up too
  setInterval(() => { if (Object.keys(rt.agents).length > 6) trim(3, 'many') }, 60000)

  platform.onSuspend(async () => {
    const busy = running()
    note('suspend')
    if (busy.length && platform.notify) { try { platform.notify('paused', busy[0], { text: t('pausedBody') }) } catch (e) { /* cosmetic */ } }
    writeLog.flush()
    await Promise.all([rt.suspend(), saveUi()])
  })
  if (platform.onResume) {
    platform.onResume((since) => {
      const seconds = Math.round((Date.now() - since) / 1000)
      rt.resume(since).then((cut) => { note('resume', { seconds, cut }) }).catch(() => {})
    })
  }

  // ---------------------------------------------------------------- after a start
  return {
    note,
    /** Put back the drafts and, unless the user closed the app, the page. */
    async restore(previousState) {
      const saved = await vfs.readJson(STATE_FILE, null).catch(() => null)
      note('start', { previousState })
      if (!saved) return false
      ui.drafts = Object.assign({}, saved.drafts, ui.drafts)
      for (const id in ui.drafts) if (id.indexOf('remote:') !== 0 && !rt.sessions.getMeta(id)) delete ui.drafts[id]
      const exists = (p) => {
        const id = p.params && p.params.sessionId
        if (p.page === 'chat') return !!rt.sessions.getMeta(id)
        if (p.page === 'remote-chat') return !!(rt.remote && rt.remote.get(id))
        return true
      }
      const pages = restorablePages(saved, previousState, exists, Date.now())
      for (const p of pages) navigate(p.page, p.params)
      return pages.length > 0
    },
    /** Go on with the tasks the system cut off by closing the app. */
    async resumeTasks() {
      const found = await rt.resumeInterrupted()
      for (const { agent, resumed } of found) {
        note(resumed ? 'task-resumed' : 'task-interrupted', { session: agent.session.id })
        const open = () => navigate('chat', { sessionId: agent.session.id })
        const top = ui.stack[ui.stack.length - 1]
        if (top.page === 'chat' && top.params.sessionId === agent.session.id) continue // the chat shows it
        toast(t(resumed ? 'taskResumed' : 'taskInterrupted', { title: clip(agent.meta.title || t('untitled'), 20) }), { action: t('noticeOpen'), onAction: open, ms: 8000 })
      }
      return found
    },
  }
}
