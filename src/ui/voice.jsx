// Talking to DSH. The microphone button of an input box writes what is said into
// the box, like any dictation. The wake word works in every app while DSH stays
// in the background: the words appear in a banner at the top of the screen, and
// the command goes to the agent after a moment in which it can be taken back.
import { h } from 'preact'
import { useState, useEffect, useRef } from 'preact/hooks'
import { ui, navigate, current, toast, useForce } from './store.js'
import { t } from './i18n.js'
import { Icon } from './icons.jsx'
import { Section, Toggle } from './components.jsx'
import { WakeWatcher, tidy, isNeverMind, append } from '../core/voice.js'

const TAP_MS = 500 // a shorter press is a tap: the pause after the sentence ends it, not the finger
const PAUSE = 1.6 // seconds of silence that end the dictation
const WAIT_MS = 8000 // nothing said for this long: stop
const GRACE_MS = 1800 // to take a command back before it is sent
const SENT_MS = 8000 // how long the banner stays, to be tapped, after the command was sent
const LOG_FILE = '/app/voice.json'

let rt = null
let platform = null
let mic = null
let dictation = null // {stage: 'starting'|'listening'|'working', held, session, onText, …}
let turn = null // a command after the wake word: {stage: 'listening'|'confirm'|'sending'|'sent'|'error', text}
let wake = null // {session, watcher, stats} while the wake word is listened for
let wakeWanted = false
let wakeError = null
let retryTimer = null
let log = []

const hidden = () => document.hidden || document.visibilityState === 'hidden'

/** Counts and errors for diagnosis; never what was said. */
function note(event, extra) {
  log = log.concat([Object.assign({ at: new Date().toISOString(), event, hidden: hidden() }, extra)]).slice(-60)
  rt.vfs.writeJson(LOG_FILE, { events: log, stats: wake && wake.stats }).catch(() => {})
}

// ---------------------------------------------------------------- dictation into an input box

async function dictate(onText, held) {
  const me = { stage: 'starting', held, onText, at: Date.now(), text: '' }
  dictation = me
  ui.emit('voice')
  try {
    await stopWake()
    const session = await mic.listen({ open: true, silence: 60, limit: 120, every: 150, onError: e => dictationFailed(me, e) }, (s) => {
      if (dictation !== me || me.stage !== 'listening') return
      const text = tidy(s.partial)
      if (text && text !== me.text) { me.text = text; onText(text) }
      if (s.heard > session.from || (!me.held && (s.pause >= PAUSE || (s.phase !== 'speech' && !me.text && Date.now() - me.since > WAIT_MS)))) finishDictation(me)
    })
    if (dictation !== me) { await session.cancel(); syncWake(); return } // stopped meanwhile
    me.session = session
    me.stage = 'listening'
    me.since = Date.now()
    if (platform.vibrate) platform.vibrate(20)
    ui.emit('voice')
    if (me.released) release()
  } catch (e) { dictationFailed(me, e) }
}

function dictationOver(me) {
  if (dictation === me) dictation = null
  ui.emit('voice')
  syncWake()
}

async function finishDictation(me) {
  const session = me.session
  if (dictation !== me || !session) return
  me.session = null
  me.stage = 'working'
  ui.emit('voice')
  try {
    const text = tidy((await session.finish()).text) || me.text
    if (dictation === me) { if (text) me.onText(text); else toast(t('voiceEmpty'), { kind: 'warn' }) }
  } catch (e) { dictationFailed(me, e); return }
  dictationOver(me)
}

function dictationFailed(me, e) {
  note('failed', { code: e.code, error: e.message })
  if (dictation === me) {
    if (e.code === 'MIC_DENIED') toast(t('voiceDenied'), { kind: 'error', ms: 8000, action: t('settings'), onAction: () => platform.openMicSettings() })
    else toast(t('voiceFailed') + '：' + e.message, { kind: 'error' })
  }
  dictationOver(me)
}

/** The box was edited, sent or left: what is in it stays as it is. */
export function dropDictation() {
  const me = dictation
  if (!me) return
  if (me.session) me.session.cancel()
  dictationOver(me)
}

/** The finger left the button. */
function release() {
  const me = dictation
  if (!me || !me.held) return
  me.released = me.released || Date.now()
  if (me.stage === 'starting') return // dictate() comes back here
  if (me.released - me.at < TAP_MS || me.released <= me.since) { me.held = false; return }
  // the finger is often faster than the last word
  setTimeout(() => { me.held = false; finishDictation(me) }, 200)
}

/** value: the text in the box; onChange gets it with the spoken words added. */
export function MicButton({ value, onChange }) {
  const [mine, setMine] = useState(null)
  const now = useRef(null)
  now.current = { value, onChange }
  useVoice()
  useEffect(() => dropDictation, [])
  if (!mic) return null
  const on = dictation && dictation === mine
  const press = (e) => {
    e.preventDefault()
    if (dictation) { if (dictation.stage === 'listening') finishDictation(dictation); return }
    if (platform.hideKeyboard) platform.hideKeyboard()
    const before = now.current.value
    dictate(text => now.current.onChange(append(before, text)), true)
    setMine(dictation)
  }
  return (
    <button className={'icon-btn mic-btn' + (on ? ' mic-' + dictation.stage : '')} aria-label={t(on ? 'voiceStop' : 'voice')} onContextMenu={e => e.preventDefault()} onPointerDown={press}>
      <Icon name="mic" size={20} />
    </button>
  )
}

// ---------------------------------------------------------------- one command after the wake word

function change(me, patch) {
  if (turn !== me) return
  Object.assign(me, patch)
  platform.banner.update(bannerValues(me))
}

function begin(props) {
  if (turn) end(turn, true)
  const me = Object.assign({ stage: 'listening', text: '' }, props)
  turn = me
  platform.banner.show(Object.assign({ launch: JSON.stringify({ voice: 'session' }), cancel: t('cancel'), onCancel: () => { if (turn === me) { note('taken back'); end(me) } } }, bannerValues(me)))
  return me
}

/** Over, whatever it was doing: nothing more is sent. next: another command takes its place. */
function end(me, next) {
  if (me.timer) clearTimeout(me.timer)
  if (turn === me) turn = null
  platform.banner.hide()
  if (wake && !next) wake.watcher.reset()
}

function bannerValues(me) {
  const title = { listening: 'voiceListening', confirm: 'voiceSending', sending: 'voiceSending', sent: hidden() ? 'voiceSentOpen' : 'voiceSent', error: 'voiceFailed' }[me.stage]
  return {
    title: t(title),
    text: me.error || me.text || t('voiceSay'),
    value: me.stage === 'sent' || me.stage === 'error' ? '1' : 'indeterminate',
    status: ' ',
  }
}

/** The command is complete. */
function complete(me, text) {
  if (isNeverMind(text)) { end(me); return }
  change(me, { stage: 'confirm', text })
  me.timer = setTimeout(async () => {
    change(me, { stage: 'sending' })
    try {
      await deliver(me.text)
      note('sent')
      change(me, { stage: 'sent' })
    } catch (e) {
      note('not sent', { error: e.message })
      change(me, { stage: 'error', error: e.message })
    }
    me.timer = setTimeout(() => { if (turn === me) end(me, true) }, hidden() ? SENT_MS : 2500)
  }, GRACE_MS)
}

/** Every spoken command is a task of its own, in a new session, which is then on screen. */
async function deliver(text) {
  if (!rt.hasUsableModel()) throw new Error(t('modelSelectionMissing'))
  const agent = await rt.newSession({ voice: true })
  const id = agent.session.id
  rt.settings.update({ voice: { sessionId: id } })
  await rt.send(agent, { text, images: [], mode: 'queue' })
  openSpoken(id)
}

function openSpoken(id) {
  const top = current()
  if (rt.sessions.getMeta(id) && !(top.page === 'chat' && top.params.sessionId === id)) navigate('chat', { sessionId: id })
}

// ---------------------------------------------------------------- the wake word

/** Whether the system lets the app go on when it is not in front. */
const inBackground = () => !!(platform.keepState && platform.keepState().held)

async function startWake() {
  if (wake || !mic) return
  const me = { watcher: new WakeWatcher(), stats: { since: new Date().toISOString(), sentences: 0, wakes: 0, longestGap: 0 }, last: Date.now() }
  wake = me
  if (platform.keepRunning) await platform.keepRunning(true, 'voice')
  if (wake !== me) return
  try {
    const session = await mic.listen({ silence: 0.9, limit: 20, every: 250, onError: e => wakeFailed(me, e) }, s => hear(me, s))
    if (wake !== me) { await session.cancel(); return }
    me.session = session
    note('wake on', { background: inBackground() })
  } catch (e) { wakeFailed(me, e) }
  ui.emit('voice')
}

async function stopWake() {
  if (retryTimer) { clearTimeout(retryTimer); retryTimer = null }
  const me = wake
  wake = null
  if (me && !me.session) mic.giveUp()
  if (me && me.session) await me.session.cancel()
  if (!wakeWanted && platform.keepRunning) platform.keepRunning(false, 'voice')
  if (me) ui.emit('voice')
}

/**
 * The microphone is lost during a call or when another app takes it. The system
 * gives it back only to an app in front, so in the background the user is told.
 */
function wakeFailed(me, e) {
  if (wake !== me) return
  note('wake failed', { code: e.code, error: e.message, stats: me.stats })
  wake = null
  wakeError = e
  if (turn && turn.stage === 'listening') end(turn)
  ui.emit('voice')
  if (e.code === 'MIC_DENIED') return
  if (!hidden()) { retryTimer = setTimeout(syncWake, 5000); return }
  platform.banner.show({ title: t('voiceStopped'), text: t('voiceStoppedHint'), value: '1', cancel: t('close'), launch: '{}' })
}

/** Listen for the wake word exactly when it is switched on and nothing else needs the microphone. */
function syncWake() {
  const on = !!(mic && platform.banner && rt.settings.get().voice.wake)
  if (on !== wakeWanted) wakeError = null
  wakeWanted = on
  if (retryTimer) { clearTimeout(retryTimer); retryTimer = null }
  if (!on) { stopWake(); return }
  if (!wake && !dictation) startWake()
}

function hear(me, s) {
  if (wake !== me) return
  const now = Date.now()
  if (now - me.last > me.stats.longestGap) me.stats.longestGap = now - me.last // the system held the app up
  me.last = now
  if (s.heard !== me.heard) { if (me.heard !== undefined) me.stats.sentences++; me.heard = s.heard }
  const mine = turn && turn.stage === 'listening' ? turn : null // not one that is complete already
  const e = me.watcher.tick(s, now)
  if (!e) return
  if (e.type === 'wake' || (e.type === 'command' && !mine)) {
    me.stats.wakes++
    note('wake', { behind: s.behind })
    if (platform.vibrate) platform.vibrate(40)
    const next = begin({ text: e.text })
    if (e.type === 'command') complete(next, e.text)
  } else if (!mine) return
  else if (e.type === 'text') change(mine, { text: e.text })
  else if (e.type === 'command') complete(mine, e.text)
  else { note('cancel', { why: e.why }); end(mine) }
}

// ---------------------------------------------------------------- start

export function installVoice(runtime, plat) {
  rt = runtime
  platform = plat
  mic = plat.voice || null
  if (!mic) return
  for (const name of ['pointerup', 'pointercancel']) window.addEventListener(name, release)
  rt.on('settings', syncWake)
  // the system opens the microphone only for an app in front
  document.addEventListener('visibilitychange', async () => {
    if (hidden() || !wakeWanted || dictation) return
    if (wake && !wake.session && Date.now() - wake.last > 3000) await stopWake() // it was opened too late and hangs
    syncWake()
  })
  rt.vfs.readJson(LOG_FILE, null).then((d) => { log = ((d && d.events) || []).concat(log).slice(-60) }, () => {})
  setTimeout(syncWake, 1500)
}

/** A tap on the banner ({"voice": "session"}) opens the session the command went to. */
export function voiceLaunch(args) {
  let what = null
  try { what = JSON.parse(args).voice } catch (e) { return false }
  if (!what) return false
  openSpoken(rt.settings.get().voice.sessionId)
  return true
}

/** For the self-test: the wake word path with a recording in place of the microphone. */
export async function rehearse(file, seconds) {
  await stopWake()
  const watcher = new WakeWatcher()
  const out = { events: [], started: Date.now() }
  const session = await mic.listen({ silence: 0.9, limit: 20, every: 250, file }, (s) => {
    const e = watcher.tick(s, Date.now())
    if (e) out.events.push([Date.now() - out.started, e.type, e.why || e.text])
    out.behind = Math.max(out.behind || 0, s.behind)
  })
  const until = Date.now() + seconds * 1000
  while (Date.now() < until && !out.events.some(e => e[1] === 'command')) await new Promise(r => setTimeout(r, 200))
  await session.cancel()
  syncWake()
  return out
}

/** Redraw when the state changes, also for a change that came before this began to watch (an error at once). */
function useVoice() {
  const force = useForce()
  useEffect(() => { const off = ui.on('voice', force); force(); return off }, [])
}

export function VoiceSettings() {
  useVoice()
  if (!mic || !platform.banner) return null
  const v = rt.settings.get().voice
  const status = wake && wake.session ? (inBackground() ? t('voiceStateOn') : t('voiceStateBackground'))
    : !v.wake ? null : wakeError ? (wakeError.code === 'MIC_DENIED' ? t('voiceDenied') : t('voiceFailed') + '：' + wakeError.message) : wake ? t('voiceStarting') : t('voiceStateOff')
  return (
    <Section title={t('voice')}>
      <Toggle label={t('voiceWake')} hint={t('voiceWakeHint')} value={!!v.wake} onChange={on => rt.settings.update({ voice: { wake: on } })} />
      {status ? <div className="help">{status}</div> : null}
    </Section>
  )
}
