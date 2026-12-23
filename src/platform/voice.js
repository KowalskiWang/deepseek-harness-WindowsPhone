/* global Windows, Voice */
// The microphone and the speech recogniser (voice/engine: a Windows Runtime
// component in the ARM package). Sound stays in memory: it is read from the
// recording as it grows and handed to the engine, and dropped with the recording.
import { makeError } from '../core/util.js'
import { speller } from '../core/voice.js'
import words from '../../voice/words.txt'

const MODEL = 'zh-en'
const THREADS = '1@big' // measured on a Lumia 950: one big core is fastest, a small one cannot keep up
const ROTATE = 8 * 1024 * 1024 // start a new recording after about four minutes, in a silence

const wrap = op => new Promise((resolve, reject) => { op.then(resolve, reject) })
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function micError(e) {
  if (e && (e.number >>> 0) === 0x80070005) return makeError('MIC_DENIED', 'no access to the microphone')
  return makeError('MIC_FAILED', String((e && (e.message || e.description)) || e || 'microphone').trim() + (e && e.number ? ' (0x' + (e.number >>> 0).toString(16) + ')' : ''))
}

/** The microphone as a WAV stream that is read while it grows. */
function microphone() {
  let capture = null
  let stream = null
  let at = 0
  let broken = null
  async function begin() {
    const P = Windows.Media.MediaProperties
    const profile = P.MediaEncodingProfile.createWav(P.AudioEncodingQuality.low)
    profile.audio = P.AudioEncodingProperties.createPcm(16000, 1, 16)
    stream = new Windows.Storage.Streams.InMemoryRandomAccessStream()
    at = 0
    await wrap(capture.startRecordToStreamAsync(profile, stream))
  }
  const source = {
    async start() {
      const C = Windows.Media.Capture
      const s = new C.MediaCaptureInitializationSettings()
      s.streamingCaptureMode = C.StreamingCaptureMode.audio
      s.mediaCategory = C.MediaCategory.speech
      const c = new C.MediaCapture()
      capture = c
      c.addEventListener('failed', (e) => { broken = makeError('MIC_FAILED', (e && e.message) || 'the recording stopped') })
      try {
        await wrap(c.initializeAsync(s)) // asks the user the first time
        if (capture !== c) throw new Error('closed') // given up meanwhile
        await begin()
      } catch (e) { source.close(); throw micError(e) }
    },
    async read() {
      if (broken) throw broken
      const size = stream ? stream.size : 0
      if (size - at < 1024) return null
      const reader = new Windows.Storage.Streams.DataReader(stream.getInputStreamAt(at))
      const n = await wrap(reader.loadAsync(size - at))
      const bytes = new Uint8Array(n)
      reader.readBytes(bytes)
      reader.close()
      at += n
      return bytes
    },
    full: () => at > ROTATE,
    async stop() { if (capture && !broken) await wrap(capture.stopRecordAsync()) },
    async restart() { stream.close(); stream = null; await begin() },
    close() {
      try { if (capture) capture.close() } catch (e) { /* closed */ }
      try { if (stream) stream.close() } catch (e) { /* closed */ }
      capture = stream = null
    },
  }
  return source
}

/** A WAV file of the package played as if it were spoken now (self-test). */
function recording(name) {
  let bytes = null
  let at = 0
  let from = 0
  return {
    async start() {
      const file = await wrap(Windows.Storage.StorageFile.getFileFromApplicationUriAsync(new Windows.Foundation.Uri('ms-appx:///' + name)))
      const buffer = await wrap(Windows.Storage.FileIO.readBufferAsync(file))
      bytes = new Uint8Array(buffer.length)
      const reader = Windows.Storage.Streams.DataReader.fromBuffer(buffer)
      reader.readBytes(bytes)
      reader.close()
      from = Date.now()
    },
    async read() {
      const to = Math.min(bytes.length, Math.floor((Date.now() - from) * 16) * 2)
      if (to <= at) return null
      const part = bytes.subarray(at, to)
      at = to
      return new Uint8Array(part)
    },
    full: () => false,
    async stop() { /* nothing to stop */ },
    async restart() { /* never */ },
    close() { bytes = new Uint8Array(0) },
  }
}

export function createVoice() {
  let present = false
  try { present = typeof Voice !== 'undefined' && !!Voice.Engine } catch (e) { /* not in this package */ }
  if (!present) return null
  let engine = null
  let current = null

  const send = (command, ...args) => engine.send(command, args.join('\n'))
  const spell = speller(words)
  const state = () => {
    const s = JSON.parse(engine.send('state', ''))
    s.partial = spell(s.partial || '')
    s.said = spell(s.said || '')
    return s
  }
  const check = (s) => { if (s.error) throw makeError('VOICE_ENGINE', s.error); return s }
  function load() {
    if (engine && state().loaded[MODEL] !== undefined) return
    if (!engine) engine = new Voice.Engine()
    // queued: the recording can start meanwhile, nothing that is said gets lost
    send('load', MODEL, Windows.ApplicationModel.Package.current.installedLocation.path + '\\models\\' + MODEL, THREADS, 'modified_beam_search')
  }
  async function idle() {
    for (;;) {
      const s = state()
      if (!s.busy) return check(s)
      await sleep(60)
    }
  }

  return {
    /**
     * Listen until finish() or cancel(). onState gets the engine's state about every
     * `every` ms (see voice/engine/component.cpp); heard goes up with every sentence.
     * opts: {open: a sentence begins at once, silence, limit: seconds, every, file, onError}
     */
    async listen(opts, onState) {
      if (current) await current.cancel()
      const source = opts.file ? recording(opts.file) : microphone()
      const me = { over: false }
      current = me
      const release = () => { source.close(); if (current === me) current = null }
      // The system may keep the microphone waiting without end (it opens only for an
      // app in front), so giving up does not wait for it.
      const given = new Promise((resolve, reject) => { me.cancel = async () => { me.over = true; release(); reject(makeError('CANCELLED', 'cancelled')) } })
      given.catch(() => {})
      try {
        load()
        await Promise.race([source.start(), given])
        if (me.over) throw makeError('CANCELLED', 'cancelled')
        me.from = state().heard
        send('listen', MODEL, opts.open ? 1 : 0, opts.silence || 1, opts.limit || 20)
      } catch (e) { me.over = true; release(); throw e }

      const loop = (async () => {
        while (!me.over) {
          await sleep(opts.every || 100)
          const bytes = await source.read()
          if (bytes) engine.feed(bytes)
          const s = check(state())
          if (me.over) return
          onState(s)
          if (source.full() && s.phase === 'quiet' && !me.over) {
            await source.stop()
            const rest = await source.read()
            if (rest) engine.feed(rest)
            await source.restart()
            send('source')
          }
        }
      })()
      loop.catch((e) => {
        const told = me.over
        me.over = true
        release()
        try { send('stop') } catch (err) { /* the engine is gone */ }
        if (!told && opts.onError) opts.onError(e)
      })
      /** No more sound: the state once everything said until now is recognised. */
      me.finish = async () => {
        me.over = true
        await loop
        try {
          await source.stop()
          const rest = await source.read()
          if (rest) engine.feed(rest)
          send('stop')
          const s = await idle()
          return { text: s.heard > me.from ? s.said : '' }
        } finally { release() }
      }
      me.cancel = async () => {
        me.over = true
        await loop.catch(() => {})
        release()
        send('stop')
      }
      return me
    },
    /** Stop waiting for a microphone that was asked for and has not come. */
    giveUp() { if (current) current.cancel() },
    state: () => (engine ? state() : null),
  }
}

/**
 * The recognised text at the top of the screen while another app is in front.
 * An app cannot draw over others on this system, but a toast's text can change
 * while it shows (Windows 10 Mobile 15063 and later).
 */
export function createBanner() {
  let N
  try {
    N = Windows.UI.Notifications
    if (!N.NotificationData) return null
  } catch (e) { return null }
  const TAG = 'voice'
  let shown = null
  let seq = 0
  const data = (values) => {
    const d = new N.NotificationData()
    for (const k in values) d.values.insert(k, values[k])
    d.sequenceNumber = ++seq
    return d
  }
  const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;')
  const hide = () => {
    const was = shown
    shown = null
    if (was) { try { N.ToastNotificationManager.createToastNotifier().hide(was) } catch (e) { /* gone */ } }
  }
  return {
    /** opts: {title, text, status, launch, cancel: label, onCancel}. busy shows moving dots. */
    show(opts) {
      hide()
      const xml = new Windows.Data.Xml.Dom.XmlDocument()
      xml.loadXml(`<toast scenario="reminder" launch="${esc(opts.launch || '')}"><visual><binding template="ToastGeneric">` +
        '<text>{title}</text><text hint-wrap="true" hint-maxLines="4">{text}</text><progress value="{value}" status="{status}"/></binding></visual>' +
        `<actions><action content="${esc(opts.cancel)}" activationType="system" arguments="dismiss"/></actions><audio silent="true"/></toast>`)
      const toast = new N.ToastNotification(xml)
      toast.tag = TAG
      toast.data = data({ title: opts.title, text: opts.text || ' ', value: opts.value || 'indeterminate', status: opts.status || ' ' })
      toast.addEventListener('dismissed', (e) => {
        if (shown !== toast) return
        shown = null
        if (Number(e.reason) === 0 && opts.onCancel) opts.onCancel()
      })
      N.ToastNotificationManager.createToastNotifier().show(toast)
      shown = toast
    },
    /** values: any of {title, text, value, status}. Whether it was still there; the system answers at once. */
    update(values) {
      if (!shown) return false
      try { return Number(N.ToastNotificationManager.createToastNotifier().update(data(values), TAG)) === 0 } catch (e) { return false }
    },
    hide,
  }
}

export function openMicSettings() {
  return wrap(Windows.System.Launcher.launchUriAsync(new Windows.Foundation.Uri('ms-settings:privacy-microphone')))
}
