/* global Windows */
// Windows Runtime platform for the APPX build. One bundle serves both package
// kinds: the Windows 10 one (Edge engine, UWP rules) and the Windows Phone 8.1
// one, which Windows 10 Mobile also runs (IE11 engine, 8.1 rules, pickers with
// the "AndContinue" flow). Storage uses the app's local folder and folders the
// user picks.
import { Vfs } from '../core/vfs.js'
import { makeError, setNativeUtf8 } from '../core/util.js'
import { createXhrHttp } from './http-xhr.js'
import { createWinrtHttp } from './http-winrt.js'
import { createWorkerRunner } from '../core/tools/code-tool.js'
import { createImageTools, sniffMime } from './dom-common.js'
import { createVoice, createBanner, openMicSettings } from './voice.js'

const RESOURCE = 'DSH Mobile'

/** Packaged for Windows 10 (as opposed to a Windows Phone 8.1 package running on it). */
export function isUwp() { return /MSAppHost\/3/.test(navigator.userAgent) }

/** Strict native decoder; several times faster than the script one on a phone. */
function decodeUtf8Native(bytes) {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return null // keep the BOM as the script decoder does
  const C = Windows.Security.Cryptography
  return C.CryptographicBuffer.convertBinaryToString(C.BinaryStringEncoding.utf8, C.CryptographicBuffer.createFromByteArray(bytes))
}

function wrap(op) {
  return new Promise((resolve, reject) => { op.then(resolve, reject) })
}

function splitRel(rel) {
  const i = rel.lastIndexOf('/')
  return i < 0 ? { dir: '', name: rel } : { dir: rel.slice(0, i), name: rel.slice(i + 1) }
}

function isFolder(item) {
  return item.isOfType(Windows.Storage.StorageItemTypes.folder)
}

/** StorageFolder-backed VFS backend. root: () => Promise<StorageFolder>. */
export class StorageBackend {
  constructor(root) { this.root = root }

  async _folder(rel, create) {
    let folder = await this.root()
    if (!rel) return folder
    const S = Windows.Storage
    for (const seg of rel.split('/')) {
      if (!seg) continue
      try {
        folder = await wrap(create ? folder.createFolderAsync(seg, S.CreationCollisionOption.openIfExists) : folder.getFolderAsync(seg))
      } catch (e) {
        throw makeError('ENOENT', `no such directory: ${rel}`)
      }
    }
    return folder
  }

  async _item(rel) {
    if (!rel) return this.root()
    const { dir, name } = splitRel(rel)
    let parent
    try { parent = await this._folder(dir, false) } catch (e) { return null }
    try { return await wrap(parent.getItemAsync(name)) } catch (e) { return null }
  }

  async stat(rel) {
    const item = await this._item(rel)
    if (!item) return null
    if (isFolder(item)) return { type: 'dir', size: 0, mtime: 0 }
    try {
      const p = await wrap(item.getBasicPropertiesAsync())
      return { type: 'file', size: p.size, mtime: p.dateModified ? new Date(p.dateModified).getTime() : 0 }
    } catch (e) { return { type: 'file', size: 0, mtime: 0 } }
  }

  async list(rel) {
    const folder = await this._folder(rel, false)
    const items = await wrap(folder.getItemsAsync())
    const arr = []
    const n = items.length !== undefined ? items.length : items.size
    for (let i = 0; i < n; i++) arr.push(items[i] || items.getAt(i))
    return Promise.all(arr.map(async (it) => {
      if (isFolder(it)) return { name: it.name, type: 'dir', size: 0, mtime: 0 }
      try {
        const p = await wrap(it.getBasicPropertiesAsync())
        return { name: it.name, type: 'file', size: p.size, mtime: p.dateModified ? new Date(p.dateModified).getTime() : 0 }
      } catch (e) { return { name: it.name, type: 'file', size: 0, mtime: 0 } }
    }))
  }

  async readBytes(rel) {
    const item = await this._item(rel)
    if (!item) throw makeError('ENOENT', `no such file: ${rel}`)
    if (isFolder(item)) throw makeError('EISDIR', `is a directory: ${rel}`)
    const buf = await wrap(Windows.Storage.FileIO.readBufferAsync(item))
    const out = new Uint8Array(buf.length)
    if (buf.length) {
      const reader = Windows.Storage.Streams.DataReader.fromBuffer(buf)
      reader.readBytes(out)
      try { reader.close() } catch (e) { /* closed */ }
    }
    return out
  }

  async writeBytes(rel, bytes) {
    const S = Windows.Storage
    const { dir, name } = splitRel(rel)
    const parent = await this._folder(dir, true)
    // Write a temporary file and rename it over the target: a save cut short by
    // suspension leaves the previous file instead of an empty one.
    const tmpName = '.' + name + '.' + Math.random().toString(36).slice(2, 8) + '.tmp'
    const tmp = await wrap(parent.createFileAsync(tmpName, S.CreationCollisionOption.replaceExisting))
    try {
      await wrap(S.FileIO.writeBytesAsync(tmp, bytes))
      await wrap(tmp.renameAsync(name, S.NameCollisionOption.replaceExisting))
    } catch (e) {
      try { await wrap(tmp.deleteAsync(S.StorageDeleteOption.permanentDelete)) } catch (e2) { /* already gone */ }
      throw e
    }
  }

  async appendText(rel, text) {
    const S = Windows.Storage
    const { dir, name } = splitRel(rel)
    const parent = await this._folder(dir, true)
    const file = await wrap(parent.createFileAsync(name, S.CreationCollisionOption.openIfExists))
    await wrap(S.FileIO.appendTextAsync(file, text, S.Streams.UnicodeEncoding.utf8))
  }

  async mkdir(rel) { await this._folder(rel, true) }

  async remove(rel) {
    const item = await this._item(rel)
    if (!item) throw makeError('ENOENT', `no such file: ${rel}`)
    await wrap(item.deleteAsync(Windows.Storage.StorageDeleteOption.permanentDelete))
  }

  async rename(from, to) {
    const S = Windows.Storage
    const item = await this._item(from)
    if (!item) throw makeError('ENOENT', `no such file: ${from}`)
    const a = splitRel(from), b = splitRel(to)
    if (!isFolder(item)) {
      const dest = await this._folder(b.dir, true)
      await wrap(item.moveAsync(dest, b.name, S.NameCollisionOption.replaceExisting))
      return
    }
    if (a.dir === b.dir) { await wrap(item.renameAsync(b.name, S.NameCollisionOption.failIfExists)); return }
    // folders cannot be moved across parents: copy recursively, then delete
    await this.mkdir(to)
    for (const e of await this.list(from)) {
      if (e.type === 'dir') await this.rename(from + '/' + e.name, to + '/' + e.name)
      else await this.writeBytes(to + '/' + e.name, await this.readBytes(from + '/' + e.name))
    }
    await this.remove(from)
  }
}

/** deviceFamilyVersion: 64-bit decimal string, major.minor.build.revision in 16-bit parts. */
function decodeFamilyVersion(str) {
  let digits = String(str || '').replace(/\D/g, '').split('').map(Number)
  if (!digits.length) return ''
  const parts = []
  for (let i = 0; i < 4; i++) {
    let rem = 0
    const q = []
    for (let j = 0; j < digits.length; j++) {
      const cur = rem * 10 + digits[j]
      const qd = Math.floor(cur / 65536)
      rem = cur % 65536
      if (q.length || qd) q.push(qd)
    }
    parts.unshift(rem)
    digits = q.length ? q : [0]
  }
  return parts.join('.')
}

/**
 * What the device is. A Windows Phone 8.1 package also runs on Windows 10
 * Mobile, in the same IE11-based engine, so the user agent can still say
 * "Windows Phone 8.1"; the Windows 10 APIs tell the two apart.
 */
export function winrtDeviceInfo() {
  const out = {}
  try {
    const v = Windows.System.Profile.AnalyticsInfo.versionInfo
    out.deviceFamily = v.deviceFamily
    out.osVersion = decodeFamilyVersion(v.deviceFamilyVersion)
  } catch (e) { out.deviceFamily = null }
  try { out.win10Apis = !!(Windows.Foundation.Metadata && Windows.Foundation.Metadata.ApiInformation) } catch (e) { out.win10Apis = false }
  try {
    const d = new Windows.Security.ExchangeActiveSyncProvisioning.EasClientDeviceInformation()
    out.manufacturer = d.systemManufacturer
    out.model = d.systemProductName
    out.os = d.operatingSystem
  } catch (e) { /* not available */ }
  try {
    const v = Windows.ApplicationModel.Package.current.id.version
    out.packageVersion = [v.major, v.minor, v.build, v.revision].join('.')
  } catch (e) { /* not packaged */ }
  return out
}

function winrtHint(info) {
  if (info.deviceFamily) return /mobile/i.test(info.deviceFamily) ? 'w10m' : 'web'
  if (info.win10Apis) return 'w10m'
  return 'wp81'
}

/**
 * Background execution. Windows suspends an app a few seconds after the user
 * leaves it, and may then close it to free memory. An extended-execution session
 * prevents that while there is a reason to keep going. The kind matters on a
 * phone: when the screen goes off, Windows 10 Mobile ends the ordinary and even
 * the unconstrained kind and suspends the app, but not the kind for background
 * audio, which it also grants to an app that plays nothing. The Windows Phone 8.1
 * package has the ordinary kind at most. The system refuses a session to an app
 * that is not in front, so it is asked for again whenever the app is back.
 */
function createKeepAlive() {
  const reasons = {}
  const state = { kind: null, granted: 0, revoked: 0, lastRevoked: null, lastError: null, denied: false }
  let session = null
  let pending = null
  let requestedAt = 0
  const wanted = () => Object.keys(reasons).length > 0
  const close = (s) => { try { s.close() } catch (e) { /* closed */ } }

  function create(kind) {
    const EE = Windows.ApplicationModel.ExtendedExecution
    let s
    if (kind === 'backgroundAudio') {
      const F = EE.Foreground
      s = new F.ExtendedExecutionForegroundSession()
      s.reason = F.ExtendedExecutionForegroundReason.backgroundAudio
    } else {
      s = new EE.ExtendedExecutionSession()
      s.reason = EE.ExtendedExecutionReason.unspecified
    }
    s.description = 'DSH agent task'
    return s
  }

  async function acquire() {
    for (const kind of ['backgroundAudio', 'unspecified']) {
      let s = null, lost = false, ok = false
      try {
        s = create(kind)
        s.addEventListener('revoked', (e) => {
          lost = true
          if (session !== s) return
          session = null
          state.kind = null
          state.revoked++
          state.lastRevoked = { at: new Date().toISOString(), reason: Number(e && e.reason) }
          close(s)
          // coming back to the front revokes the ordinary kind; ask for the next one at once
          if (Date.now() - requestedAt > 3000) setTimeout(ensure, 300)
        })
        ok = Number(await wrap(s.requestExtensionAsync())) === 0
      } catch (e) { state.lastError = kind + ': ' + (e && e.message ? e.message : e) }
      if (ok && !lost && wanted()) { session = s; state.kind = kind; state.granted++; state.denied = false; return true }
      if (s) close(s)
      if (!wanted()) return false
    }
    state.denied = true
    return false
  }

  function ensure() {
    if (session) return Promise.resolve(true)
    if (!wanted()) return Promise.resolve(false)
    if (!pending) {
      requestedAt = Date.now()
      pending = acquire().then((ok) => { pending = null; return ok }, () => { pending = null; return false })
    }
    return pending
  }

  document.addEventListener('visibilitychange', () => { if (!document.hidden) ensure() })
  for (const name of ['resuming', 'leavingbackground']) {
    try { Windows.UI.WebUI.WebUIApplication.addEventListener(name, ensure) } catch (e) { /* not on this OS */ }
  }
  return {
    set(on, reason) {
      const key = reason || 'tasks'
      if (on) reasons[key] = true
      else delete reasons[key]
      if (wanted()) return ensure()
      if (session) { close(session); session = null; state.kind = null }
      return Promise.resolve(false)
    },
    state: () => Object.assign({ reasons: Object.keys(reasons), held: !!session }, state),
  }
}

/** The arguments an activation carries: from a tile, or from a toast (Windows 10 gives those a kind of their own). */
export function launchArguments(args) {
  const K = Windows.ApplicationModel.Activation.ActivationKind
  if (args.kind === K.launch) return args.arguments || null
  if (K.toastNotification !== undefined && args.kind === K.toastNotification) return args.argument || null
  return null
}

export async function createWinrtPlatform() {
  const S = Windows.Storage
  const uwp = isUwp()
  setNativeUtf8(decodeUtf8Native)
  const local = S.ApplicationData.current.localFolder
  const sub = name => { let p = null; return () => p || (p = wrap(local.createFolderAsync(name, S.CreationCollisionOption.openIfExists))) }
  const vfs = new Vfs()
  vfs.mount('/app', new StorageBackend(sub('app')), { hidden: true })
  vfs.mount('/workspaces', new StorageBackend(sub('workspaces')))
  vfs.mount('/tmp', new StorageBackend(() => Promise.resolve(S.ApplicationData.current.temporaryFolder)))

  // ---------------------------------------------------------------- continuation pickers (WP8.1)
  const pending = { files: null, folder: null }
  const A = Windows.ApplicationModel.Activation
  Windows.UI.WebUI.WebUIApplication.addEventListener('activated', (args) => {
    try {
      if (A.ActivationKind.pickFileContinuation !== undefined && args.kind === A.ActivationKind.pickFileContinuation && pending.files) {
        const p = pending.files; pending.files = null
        const list = []
        const n = args.files ? (args.files.length !== undefined ? args.files.length : args.files.size) : 0
        for (let i = 0; i < n; i++) list.push(args.files[i] || args.files.getAt(i))
        p.resolve(list)
      } else if (A.ActivationKind.pickFolderContinuation !== undefined && args.kind === A.ActivationKind.pickFolderContinuation && pending.folder) {
        const p = pending.folder; pending.folder = null
        p.resolve(args.folder || null)
      }
    } catch (e) { /* ignore malformed activation */ }
  })

  function pickFiles(exts) {
    const P = S.Pickers
    const picker = new P.FileOpenPicker()
    picker.viewMode = P.PickerViewMode.thumbnail
    picker.suggestedStartLocation = P.PickerLocationId.picturesLibrary
    for (const e of exts) picker.fileTypeFilter.append(e)
    // The Windows 10 package has the AndContinue functions too, but only the async ones work there.
    if (!uwp && picker.pickMultipleFilesAndContinue) {
      return new Promise((resolve, reject) => { pending.files = { resolve, reject }; picker.pickMultipleFilesAndContinue() })
    }
    return wrap(picker.pickMultipleFilesAsync()).then((files) => {
      const out = []
      for (let i = 0; i < files.length; i++) out.push(files[i])
      return out
    })
  }

  function pickFolderRaw() {
    const P = S.Pickers
    const picker = new P.FolderPicker()
    picker.fileTypeFilter.append('*')
    picker.suggestedStartLocation = P.PickerLocationId.documentsLibrary
    if (!uwp && picker.pickFolderAndContinue) return new Promise((resolve, reject) => { pending.folder = { resolve, reject }; picker.pickFolderAndContinue() })
    return wrap(picker.pickSingleFolderAsync())
  }

  const fal = () => S.AccessCache.StorageApplicationPermissions.futureAccessList
  // These are the real phone media libraries, visible to Groove/VLC and File Explorer.
  // Only the DSH subfolders are writable without a separate sandbox escalation.
  const downloadRoots = []
  for (const entry of [['music', 'musicLibrary'], ['videos', 'videosLibrary'], ['pictures', 'picturesLibrary']]) {
    try {
      const folder = S.KnownFolders[entry[1]]
      if (!folder) continue
      const prefix = '/phone/' + entry[0]
      vfs.mount(prefix, new StorageBackend(() => Promise.resolve(folder)))
      downloadRoots.push(prefix + '/DSH')
    } catch (e) { /* this OS does not expose that library */ }
  }
  if (S.DownloadsFolder && S.DownloadsFolder.createFolderAsync) {
    let downloads = null
    const root = () => {
      if (!downloads) downloads = (async () => {
        const token = 'dsh-downloads-folder'
        if (fal().containsItem(token)) {
          try { return await wrap(fal().getFolderAsync(token)) } catch (e) { /* moved/deleted */ }
        }
        const folder = await wrap(S.DownloadsFolder.createFolderAsync('DSH', S.CreationCollisionOption.generateUniqueName))
        fal().addOrReplace(token, folder)
        return folder
      })().catch(e => { downloads = null; throw e })
      return downloads
    }
    vfs.mount('/phone/downloads', new StorageBackend(root))
    downloadRoots.push('/phone/downloads')
  }

  // BackgroundTransfer writes to disk rather than holding an entire movie in JS memory.
  // Verify the completed private temporary file before moving into the public folder.
  async function downloadFile(path, opts, overwrite, verify) {
    const r = vfs.route(path)
    if (!r || !r.rel || !r.mount.writable) throw makeError('EROFS', 'No writable destination: ' + path)
    const parts = splitRel(r.rel)
    const parent = await r.mount.backend._folder(parts.dir, true)
    const tmp = await wrap(S.ApplicationData.current.temporaryFolder.createFileAsync('dsh-download.part', S.CreationCollisionOption.generateUniqueName))
    let op = null, moved = false
    const abort = () => { try { if (op) op.cancel() } catch (e) { /* finished */ } }
    try {
      if (opts.signal && opts.signal.aborted) throw makeError('ABORTED', 'aborted')
      const downloader = new Windows.Networking.BackgroundTransfer.BackgroundDownloader()
      for (const key of Object.keys(opts.headers || {})) downloader.setRequestHeader(key, String(opts.headers[key]))
      const transfer = downloader.createDownload(new Windows.Foundation.Uri(opts.url), tmp)
      op = transfer.startAsync()
      if (opts.signal) opts.signal.addEventListener('abort', abort)
      await wrap(op)
      if (opts.signal && opts.signal.aborted) throw makeError('ABORTED', 'aborted')
      const info = transfer.getResponseInformation()
      const headers = {}
      for (const key of ['Content-Type', 'Content-Length', 'Content-Encoding']) {
        try { const value = info.headers.lookup(key); if (value) headers[key.toLowerCase()] = value } catch (e) { /* absent */ }
      }
      const props = await wrap(tmp.getBasicPropertiesAsync())
      verify(info.statusCode, headers, props.size)
      if (opts.signal && opts.signal.aborted) throw makeError('ABORTED', 'aborted')
      await wrap(tmp.moveAsync(parent, parts.name, overwrite ? S.NameCollisionOption.replaceExisting : S.NameCollisionOption.failIfExists))
      moved = true
      const file = await wrap(parent.getFileAsync(parts.name))
      return { size: props.size, devicePath: file.path || parent.path + '\\' + parts.name }
    } finally {
      if (opts.signal) opts.signal.removeEventListener('abort', abort)
      if (!moved) { try { await wrap(tmp.deleteAsync(S.StorageDeleteOption.permanentDelete)) } catch (e) { /* already gone */ } }
    }
  }
  const images = createImageTools()
  const vault = () => new Windows.Security.Credentials.PasswordVault()
  const device = winrtDeviceInfo()
  const keepAlive = createKeepAlive()
  let displayRequest = null
  let screenHeld = false
  let suspendedAt = 0
  function vibrate(ms) {
    try {
      // the JavaScript projection takes TimeSpan as milliseconds
      Windows.Phone.Devices.Notification.VibrationDevice.getDefault().vibrate(ms || 40)
      return true
    } catch (e) { return false }
  }

  return {
    kind: 'winrt',
    uwp,
    hint: winrtHint(device),
    deviceInfo: () => device,
    persistent: true,
    vfs, downloadRoots, downloadFile,
    async videoProperties(path) {
      const r = vfs.route(path)
      const file = r && await r.mount.backend._item(r.rel)
      if (!file || isFolder(file)) throw makeError('ENOENT', 'File not found: ' + path)
      const props = await wrap(file.properties.getVideoPropertiesAsync())
      return { durationMs: props.duration, width: props.width, height: props.height }
    },
    async musicProperties(path) {
      const r = vfs.route(path)
      const file = r && await r.mount.backend._item(r.rel)
      if (!file || isFolder(file)) throw makeError('ENOENT', 'File not found: ' + path)
      const props = await wrap(file.properties.getMusicPropertiesAsync())
      return { durationMs: props.duration, title: props.title, artist: props.artist, bitrate: props.bitrate }
    },
    async openFile(path) {
      const r = vfs.route(path)
      const file = r && await r.mount.backend._item(r.rel)
      if (!file || isFolder(file)) throw makeError('ENOENT', 'File not found: ' + path)
      const opened = await wrap(Windows.System.Launcher.launchFileAsync(file))
      if (!opened) throw makeError('NO_HANDLER', 'No installed application can open this file.')
      return opened
    },
    hideKeyboard() {
      try { const pane = Windows.UI.ViewManagement.InputPane.getForCurrentView(); if (pane.tryHide) pane.tryHide() } catch (e) { /* WP8.1 */ }
    },
    http: createWinrtHttp(createXhrHttp()),
    credentials: {
      async get(id) { try { const c = vault().retrieve(RESOURCE, id); c.retrievePassword(); return c.password } catch (e) { return undefined } },
      async set(id, v) {
        const vlt = vault()
        try { vlt.remove(vlt.retrieve(RESOURCE, id)) } catch (e) { /* none */ }
        vlt.add(new Windows.Security.Credentials.PasswordCredential(RESOURCE, id, v))
      },
      async remove(id) { const vlt = vault(); try { vlt.remove(vlt.retrieve(RESOURCE, id)) } catch (e) { /* none */ } },
      async list() {
        try {
          const all = vault().findAllByResource(RESOURCE)
          const out = []
          const n = all.length !== undefined ? all.length : all.size
          for (let i = 0; i < n; i++) out.push((all[i] || all.getAt(i)).userName)
          return out
        } catch (e) { return [] }
      },
    },
    codeRunner: typeof Worker !== 'undefined' ? createWorkerRunner(() => new Worker('js/sandbox-worker.js')) : null,
    images,
    async pickImages() {
      const files = await pickFiles(['.jpg', '.jpeg', '.png', '.gif', '.webp'])
      const out = []
      for (const f of files || []) {
        const buf = await wrap(S.FileIO.readBufferAsync(f))
        const bytes = new Uint8Array(buf.length)
        const reader = S.Streams.DataReader.fromBuffer(buf)
        reader.readBytes(bytes)
        const img = await images.prepare(bytes, sniffMime(f.name, bytes))
        out.push(Object.assign({ name: f.name }, img))
      }
      return out
    },
    async pickFolder() {
      const folder = await pickFolderRaw()
      if (!folder) return null
      const token = fal().add(folder)
      return { name: folder.displayName || folder.name, token }
    },
    async mountDeviceFolder(ws) {
      let folderPromise = null
      const root = () => folderPromise || (folderPromise = wrap(fal().getFolderAsync(ws.token)))
      await root()
      vfs.mount(ws.path, new StorageBackend(root), { label: ws.name })
    },
    forgetDeviceFolder(ws) {
      vfs.unmount(ws.path)
      try { fal().remove(ws.token) } catch (e) { /* gone */ }
    },
    openExternal(url) {
      try { Windows.System.Launcher.launchUriAsync(new Windows.Foundation.Uri(url)) } catch (e) { /* bad uri */ }
    },
    clipboard: {
      copy(text) {
        try {
          const DT = Windows.ApplicationModel.DataTransfer
          const dp = new DT.DataPackage()
          dp.setText(text)
          DT.Clipboard.setContent(dp)
          try { DT.Clipboard.flush() } catch (e) { /* the text then lives as long as the app */ }
          return true
        } catch (e) { return false }
      },
      /** The clipboard's text, or null when it holds none. */
      async paste() {
        const DT = Windows.ApplicationModel.DataTransfer
        const content = DT.Clipboard.getContent()
        if (!content.contains(DT.StandardDataFormats.text)) return null
        return wrap(content.getTextAsync())
      },
    },
    async saveFile(name, text) {
      // saved next to the app's exports; the UI also mirrors it into the workspace
      const folder = await wrap(local.createFolderAsync('exports', S.CreationCollisionOption.openIfExists))
      const file = await wrap(folder.createFileAsync(name, S.CreationCollisionOption.generateUniqueName))
      await wrap(S.FileIO.writeTextAsync(file, text, S.Streams.UnicodeEncoding.utf8))
      return null // not user-visible on WP8.1; caller falls back to the workspace copy
    },
    notify(kind, agent, data) {
      const hidden = document.hidden || document.visibilityState === 'hidden'
      if (!hidden) {
        // in the foreground a waiting approval or question gets a short buzz
        if (kind === 'needs-input') vibrate(70)
        return
      }
      try {
        const N = Windows.UI.Notifications
        const xml = N.ToastNotificationManager.getTemplateContent(N.ToastTemplateType.toastText02)
        const texts = xml.getElementsByTagName('text')
        const title = agent.meta.title || 'DSH'
        const body = (data && data.text) || (kind === 'needs-input' ? '等待你的操作' : kind === 'turn-failed' ? '本轮运行失败' : kind === 'paused' ? '系统暂停了应用，回到应用后继续' : kind === 'schedule' ? '定时任务已开始' : '任务已完成')
        texts[0].appendChild(xml.createTextNode(title))
        texts[1].appendChild(xml.createTextNode(body))
        // tapping the toast opens this session (see onLaunch)
        xml.getElementsByTagName('toast')[0].setAttribute('launch', JSON.stringify({ sessionId: agent.session.id }))
        N.ToastNotificationManager.createToastNotifier().show(new N.ToastNotification(xml))
      } catch (e) { /* toasts disabled */ }
    },
    /** Launch arguments (from a toast or a secondary tile), now and on later activations. */
    onLaunch(fn) {
      const A = Windows.ApplicationModel.Activation
      Windows.UI.WebUI.WebUIApplication.addEventListener('activated', (args) => {
        const text = launchArguments(args)
        if (text) fn(text)
      })
    },
    /** Start-screen tile: the latest finished task, and a badge with what waits for the user. */
    tile(title, text) {
      try {
        const N = Windows.UI.Notifications
        if (title === null) { N.TileUpdateManager.createTileUpdaterForApplication().clear(); return true }
        const T = N.TileTemplateType
        const wide = N.TileUpdateManager.getTemplateContent(T.tileWide310x150Text09)
        const square = N.TileUpdateManager.getTemplateContent(T.tileSquare150x150Text02)
        for (const xml of [wide, square]) {
          const texts = xml.getElementsByTagName('text')
          texts[0].appendChild(xml.createTextNode(title))
          texts[1].appendChild(xml.createTextNode(text))
        }
        const binding = wide.importNode(square.getElementsByTagName('binding')[0], true)
        wide.getElementsByTagName('visual')[0].appendChild(binding)
        N.TileUpdateManager.createTileUpdaterForApplication().update(new N.TileNotification(wide))
        return true
      } catch (e) { return false }
    },
    badge(count) {
      try {
        const N = Windows.UI.Notifications
        const updater = N.BadgeUpdateManager.createBadgeUpdaterForApplication()
        if (!count) { updater.clear(); return true }
        const xml = N.BadgeUpdateManager.getTemplateContent(N.BadgeTemplateType.badgeNumber)
        xml.getElementsByTagName('badge')[0].setAttribute('value', String(count))
        updater.update(new N.BadgeNotification(xml))
        return true
      } catch (e) { return false }
    },
    /** Status-bar progress indicator (text, or null to hide): the phone's native "busy" signal. */
    busy(text) {
      try {
        const pi = Windows.UI.ViewManagement.StatusBar.getForCurrentView().progressIndicator
        if (text) {
          pi.text = text
          pi.progressValue = null
          pi.showAsync()
        } else pi.hideAsync()
        return true
      } catch (e) { return false }
    },
    vibrate,
    /** Speech recognition on the phone itself; null in packages without the engine. */
    voice: createVoice(),
    banner: createBanner(),
    openMicSettings,
    /**
     * Windows 10 Mobile: ask to keep running while work is in progress, so it can
     * finish after the user switches apps. Held per reason ('tasks', 'selftest', …)
     * and released when no reason is left. Resolves to whether it is granted.
     */
    keepRunning: (on, reason) => keepAlive.set(on, reason),
    /** For the settings page and the life-cycle log: {held, kind, reasons, revoked, …}. */
    keepState: () => keepAlive.state(),
    /** App memory in MB: {used, limit}, or null when the OS does not tell. */
    memory() {
      try {
        const M = Windows.System.MemoryManager
        return { used: Math.round(M.appMemoryUsage / 1048576), limit: Math.round(M.appMemoryUsageLimit / 1048576) }
      } catch (e) { return null }
    },
    /** fn() when a connection comes, goes or changes. */
    onNetworkChange(fn) {
      try { Windows.Networking.Connectivity.NetworkInformation.addEventListener('networkstatuschanged', () => fn()) } catch (e) { /* waits are only shorter with it */ }
    },
    /** fn() when the system wants the app to use less memory. */
    onMemoryPressure(fn) {
      try {
        const M = Windows.System.MemoryManager
        M.addEventListener('appmemoryusageincreased', () => {
          const L = Windows.System.AppMemoryUsageLevel
          if (M.appMemoryUsageLevel === L.high || M.appMemoryUsageLevel === L.overLimit) fn()
        })
        M.addEventListener('appmemoryusagelimitchanging', (e) => { if (M.appMemoryUsage > e.newLimit * 0.7) fn() })
      } catch (e) { /* not on this OS */ }
    },
    /** Hand freed memory back right away; worth it only when nobody is watching. */
    collectGarbage() { try { if (typeof CollectGarbage === 'function') CollectGarbage() } catch (e) { /* engine without it */ } },
    /** Keep the screen from turning off (DisplayRequest), e.g. during a self-test. */
    keepScreenOn(on) {
      try {
        if (!displayRequest) displayRequest = new Windows.System.Display.DisplayRequest()
        if (on && !screenHeld) { displayRequest.requestActive(); screenHeld = true }
        else if (!on && screenHeld) { displayRequest.requestRelease(); screenHeld = false }
        return true
      } catch (e) { return false }
    },
    /** The on-screen keyboard: fn(height in CSS px, 0 when hidden). The app resizes itself. */
    onKeyboard(fn) {
      try {
        const pane = Windows.UI.ViewManagement.InputPane.getForCurrentView()
        pane.addEventListener('showing', (e) => { e.ensuredFocusedElementInView = true; fn(e.occludedRect.height) })
        pane.addEventListener('hiding', (e) => { e.ensuredFocusedElementInView = true; fn(0) })
      } catch (e) { /* no input pane */ }
    },
    onBack(fn) {
      if (uwp) {
        try {
          Windows.UI.Core.SystemNavigationManager.getForCurrentView().addEventListener('backrequested', (e) => { if (fn()) e.handled = true })
          return
        } catch (e) { /* older API below */ }
      }
      try {
        Windows.Phone.UI.Input.HardwareButtons.addEventListener('backpressed', (e) => { if (fn()) e.handled = true })
      } catch (e) { /* no hardware back button */ }
    },
    onNavigate() {},
    onSuspend(fn) {
      Windows.UI.WebUI.WebUIApplication.addEventListener('suspending', (e) => {
        const d = e.suspendingOperation.getDeferral()
        suspendedAt = Date.now()
        // the system waits about five seconds, then closes an app that has not finished
        let done = false
        const complete = () => { if (!done) { done = true; d.complete() } }
        setTimeout(complete, 4000)
        Promise.resolve().then(fn).then(complete, complete)
      })
    },
    /** fn(suspendedAt) when the app runs again after a suspension, without having been closed. */
    onResume(fn) {
      Windows.UI.WebUI.WebUIApplication.addEventListener('resuming', () => { fn(suspendedAt || Date.now()) })
    },
    setStatusBar(dark) {
      try {
        const sb = Windows.UI.ViewManagement.StatusBar.getForCurrentView()
        const C = Windows.UI.ColorHelper
        sb.backgroundColor = dark ? C.fromArgb(255, 0, 0, 0) : C.fromArgb(255, 255, 255, 255)
        sb.foregroundColor = dark ? C.fromArgb(255, 255, 255, 255) : C.fromArgb(255, 0, 0, 0)
        sb.backgroundOpacity = 1
      } catch (e) { /* no status bar (desktop) */ }
    },
  }
}
