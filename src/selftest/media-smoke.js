// Opt-in deployment smoke test. Only a build with DSH_MEDIA_SMOKE=1 runs it,
// once per revision/build. It never reads or modifies the user's conversations.
import { runToolCall } from '../core/tools/runtime.js'
import { createAbort, sleep, errorMessage } from '../core/util.js'
import { navigate, back, current } from '../ui/store.js'

const URL = 'https://www.soundhelix.com/examples/mp3/SoundHelix-Song-1.mp3'
const VIDEO_URL = 'https://interactive-examples.mdn.mozilla.net/media/cc0-videos/flower.mp4'
const REPORT = '/app/media-smoke.json'

// A muted playback probe exercises the device decoder, not just file metadata.
// It does not change the user's device volume, play out loud, or leave a player open.
async function probePlayback(vfs, path, mediaType) {
  const route = vfs.route(path)
  const file = route && await route.mount.backend._item(route.rel)
  if (!file) throw new Error('Media file missing: ' + path)
  const media = document.createElement(mediaType)
  let objectUrl, stream
  try {
    if (typeof MSApp !== 'undefined' && MSApp.createFileFromStorageFile) {
      objectUrl = window.URL.createObjectURL(MSApp.createFileFromStorageFile(file))
    } else if (typeof MSApp !== 'undefined' && MSApp.createBlobFromRandomAccessStream) {
      stream = await new Promise((resolve, reject) => file.openReadAsync().then(resolve, reject))
      objectUrl = window.URL.createObjectURL(MSApp.createBlobFromRandomAccessStream(file.contentType, stream))
    } else {
      objectUrl = window.URL.createObjectURL(file)
    }
    media.style.cssText = 'position:absolute;left:0;top:0;width:1px;height:1px;opacity:0;pointer-events:none'
    media.muted = true
    media.preload = 'auto'
    document.body.appendChild(media)
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Media decoder timed out (readyState ' + media.readyState + ')')), 25000)
      const fail = e => { clearTimeout(timer); reject(e) }
      media.onerror = () => fail(new Error('Media decoder error ' + (media.error && media.error.code)))
      media.onloadedmetadata = () => { try { const result = media.play(); if (result && result.catch) result.catch(fail) } catch (e) { fail(e) } }
      media.ontimeupdate = () => {
        if (media.currentTime < 0.3) return
        clearTimeout(timer)
        resolve({ durationSec: media.duration, playedSec: media.currentTime, width: media.videoWidth || undefined, height: media.videoHeight || undefined })
      }
      media.src = objectUrl
      media.load()
    })
  } finally {
    try { media.pause(); media.removeAttribute('src'); media.load() } catch (_) { /* closed */ }
    if (media.parentNode) media.parentNode.removeChild(media)
    if (objectUrl) window.URL.revokeObjectURL(objectUrl)
    if (stream) stream.close()
  }
}

export async function runMediaSmoke(rt, build) {
  const p = rt.platform, vfs = rt.vfs
  if (p.kind !== 'winrt') return
  const old = await vfs.readJson(REPORT, null)
  if (old && old.build === build) return
  const report = { build, startedAt: new Date().toISOString(), checks: [], roots: p.downloadRoots || [] }
  const save = () => vfs.writeJson(REPORT, report)
  const check = async (name, fn) => {
    const t0 = Date.now()
    try { report.checks.push({ name, ok: true, detail: await fn(), ms: Date.now() - t0 }) }
    catch (e) { report.checks.push({ name, ok: false, error: errorMessage(e), ms: Date.now() - t0 }) }
    await save()
  }
  await save()
  if (p.keepRunning) await p.keepRunning(true, 'media-smoke')
  if (p.keepScreenOn) p.keepScreenOn(true)
  try {
    await check('confirmation layout: long multi-step questions', async () => {
      const ws = await rt.workspaces.addAppFolder('DSH-media-smoke-' + build.slice(-6))
      const agent = await rt.newSession({ workspaceId: ws.id })
      const app = document.getElementById('app')
      const previous = app.style.bottom
      const original = current()
      try {
        const options = []
        for (let n = 0; n < 8; n++) options.push({ label: '选项 ' + (n + 1), description: new Array(18).join('用于测试长内容及自动换行。') })
        agent.pending = { id: 'smoke-q', kind: 'question', payload: { questions: [{ id: 'first', question: '第一步：请选择', options }, { id: 'second', question: '第二步：请选择', options }] } }
        navigate('chat', { sessionId: agent.session.id })
        await sleep(450)
        const measure = () => {
          const buttons = document.querySelectorAll('.interaction-card .interact-buttons .btn')
          const appRect = app.getBoundingClientRect()
          const body = document.querySelector('.interaction-content')
          if (!buttons.length || !body) throw new Error('Question card failed to render')
          for (let i = 0; i < buttons.length; i++) {
            const r = buttons[i].getBoundingClientRect()
            if (r.bottom > appRect.bottom + 1 || r.right > appRect.right + 1 || r.height < 30) throw new Error('Confirmation button clipped: ' + buttons[i].textContent)
          }
          if (!body.clientHeight || body.scrollHeight <= body.clientHeight) throw new Error('Expected scrollable long question body')
          return { available: appRect.height, scrollHeight: body.scrollHeight, bodyHeight: body.clientHeight, buttons: buttons.length }
        }
        const normal = measure()
        app.style.bottom = Math.round(app.clientHeight * 0.40) + 'px'
        await sleep(200)
        const keyboard = measure()
        document.querySelector('.interaction-card .btn-primary').click()
        await sleep(200)
        if (document.querySelector('.interaction-content').textContent.indexOf('第二步') < 0) throw new Error('Next step failed')
        const next = measure()
        return { normal, keyboard, next }
      } finally {
        app.style.bottom = previous
        agent.pending = null
        if (current() !== original) back()
        delete rt.agents[agent.session.id]
        await rt.sessions.remove(agent.session.id).catch(() => {})
        await rt.workspaces.remove(ws.id).catch(() => {})
        await vfs.remove(ws.path).catch(() => {})
      }
    })
    await check('native HTTP download to real Music library', async () => {
      const tool = rt.tools.web.find(t => t.name === 'download_file')
      const ctl = createAbort()
      const filename = 'SoundHelix-Song-1-DSH-test.mp3'
      // Reuse only our exact, previously verified sample on a follow-up smoke build.
      const previous = old && old.checks && old.checks.find(x => x.name === 'native HTTP download to real Music library' && x.ok)
      if (previous && previous.detail && previous.detail.path === '/phone/music/DSH/' + filename) {
        const st = await vfs.stat(previous.detail.path)
        if (st && st.size === previous.detail.size) return Object.assign({}, previous.detail, { reusedVerifiedSample: true })
      }
      const result = await runToolCall(tool, { name: tool.name, input: { url: URL, filename } }, {
        toolName: tool.name, cwd: rt.workspaces.mostRecent().path, vfs, signal: ctl.signal,
        sandbox: { mode: 'workspace-write', workspaceRoot: rt.workspaces.mostRecent().path, writableRoots: p.downloadRoots || [], approvalPolicy: 'never' },
      })
      if (result.isError) throw new Error(result.content[0].text)
      const d = result.display
      if (d.path.indexOf('/phone/music/') !== 0 || !d.devicePath || d.size < 1000) throw new Error('Not a real Music library file: ' + JSON.stringify(d))
      let metadata = null
      try { metadata = await p.musicProperties(d.path) } catch (e) { metadata = { error: errorMessage(e) } }
      // The file is retained for the user to play, rather than silently auto-playing.
      return Object.assign({}, d, { metadata, source: URL })
    })
    await check('local MP3 decoder playback (muted)', () => probePlayback(vfs, '/phone/music/DSH/SoundHelix-Song-1-DSH-test.mp3', 'audio'))
    await check('native HTTP download to real Videos library and decode', async () => {
      const tool = rt.tools.web.find(t => t.name === 'download_file')
      const ctl = createAbort()
      const filename = 'flower-DSH-test-' + build.slice(-6) + '.mp4'
      const result = await runToolCall(tool, { name: tool.name, input: { url: VIDEO_URL, filename } }, {
        toolName: tool.name, cwd: rt.workspaces.mostRecent().path, vfs, signal: ctl.signal,
        sandbox: { mode: 'workspace-write', workspaceRoot: rt.workspaces.mostRecent().path, writableRoots: p.downloadRoots || [], approvalPolicy: 'never' },
      })
      if (result.isError) throw new Error(result.content[0].text)
      const d = result.display
      if (!d.devicePath || d.size < 1000 || d.path.indexOf('/phone/videos/') !== 0) throw new Error('Not a real Videos library file')
      return Object.assign({}, d, { playback: await probePlayback(vfs, d.path, 'video'), source: VIDEO_URL })
    })
    await check('system downloads folder write/read', async () => {
      const path = '/phone/downloads/dsh-storage-test-' + build.slice(-6) + '.txt'
      await vfs.writeText(path, 'DSH storage smoke test')
      const actual = await vfs.readText(path)
      if (actual !== 'DSH storage smoke test') throw new Error('Readback mismatch')
      await vfs.remove(path)
      return { path, readback: true }
    })
  } finally {
    report.finishedAt = new Date().toISOString()
    await save()
    if (p.keepScreenOn) p.keepScreenOn(false)
    if (p.keepRunning) p.keepRunning(false, 'media-smoke')
  }
}
