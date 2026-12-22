// Binary downloads are distinct from web_fetch (which decodes pages to text).
import { parseUrl, makeError } from '../util.js'
import { basename, dirname, extname, resolve } from '../paths.js'
import { checkWrite, sandboxAware } from './fs-tools.js'
import { textOutput } from './runtime.js'

const AUDIO = /\.(mp3|m4a|aac|flac|wav|ogg|opus|wma|alac|aiff|ape)$/i
const VIDEO = /\.(mp4|m4v|mkv|mov|avi|wmv|webm|mpeg|mpg|3gp|ts)$/i
const IMAGE = /\.(jpg|jpeg|png|gif|bmp|webp|heic|tiff)$/i
const BUFFER_LIMIT = 64 * 1024 * 1024

export function downloadPath(vfs, cwd, url, filename, filePath) {
  if (filePath) return resolve(cwd, filePath)
  let name = filename || basename(parseUrl(url).pathname)
  if (!filename) { try { name = decodeURIComponent(name) } catch (_) { /* retain URL name */ } }
  name = String(name || '').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/[. ]+$/, '')
  if (!name || name === '.' || name === '..') throw makeError('INVALID_ARGS', 'Specify filename or file_path with the correct extension.')
  const root = AUDIO.test(name) ? '/phone/music/DSH' : VIDEO.test(name) ? '/phone/videos/DSH' : IMAGE.test(name) ? '/phone/pictures/DSH' : '/phone/downloads'
  if (vfs.route(root)) return root + '/' + name
  if (vfs.route('/phone/downloads')) return '/phone/downloads/' + name
  return resolve(cwd, 'Downloads/' + name)
}

export function verifyDownload(path, status, headers, size) {
  if (status !== 200) throw makeError('DOWNLOAD_HTTP', 'Download failed: HTTP ' + status + ' (expected a complete file).')
  if (!size) throw makeError('DOWNLOAD_EMPTY', 'The downloaded file is empty.')
  const type = String(headers['content-type'] || '').toLowerCase()
  const ext = extname(path)
  if (/^(text\/html|application\/xhtml\+xml)/.test(type) && !/^\.(html?|xhtml)$/.test(ext)) throw makeError('DOWNLOAD_HTML', 'The URL returned an HTML page, not the requested file. Find the direct download URL.')
  if ((AUDIO.test(path) || VIDEO.test(path) || IMAGE.test(path)) && /^(text\/|application\/(json|xml))/.test(type)) throw makeError('DOWNLOAD_TYPE', 'The URL returned ' + type + ', not a media file.')
  const length = Number(headers['content-length'])
  if (length > 0 && !headers['content-encoding'] && length !== size) throw makeError('DOWNLOAD_INCOMPLETE', 'Downloaded ' + size + ' of ' + length + ' bytes.')
}

export function createDownloadTool(env) {
  return sandboxAware({
    name: 'download_file',
    description: 'Download a direct HTTP(S) file URL as binary bytes and save it locally. On Lumia, by default audio goes to /phone/music/DSH, video to /phone/videos/DSH, images to /phone/pictures/DSH and other files to /phone/downloads (the app-created folder in system Downloads). Specify file_path to use another accessible folder. No existing file is overwritten unless overwrite is true. Returns verified file path and byte count.',
    parameters: { type: 'object', properties: {
      url: { type: 'string', description: 'Direct HTTP(S) URL to the actual downloadable file (not a search result or player page).' },
      filename: { type: 'string', description: 'File name including extension to use in the automatic destination. Optional if the URL has a suitable name.' },
      file_path: { type: 'string', description: 'Optional full VFS file path or a file path relative to the current workspace.' },
      overwrite: { type: 'boolean', description: 'Allow replacing an existing file. Defaults to false.' },
    }, required: ['url'] },
    withSandboxParams: true,
    timeoutMs: 15 * 60 * 1000,
    guidance: () => 'For requests to download music, video, images, documents or any binary file onto the phone: find a legitimate direct download URL (web_search/web_fetch if needed), use download_file, and report its confirmed location and size. For the phone use the automatic destination or a mounted /phone or /mnt path. The user can open the file from a Markdown link or present it with present. Do not use web_fetch or write for binary transfers, invent a download, or claim the file is usable when download_file fails.',
    async execute(args, exec) {
      const u = parseUrl(args.url)
      if (!u || !u.host || !/^(http|https)$/.test(u.protocol) || /:\/\/[^/?#]*@/.test(args.url)) throw makeError('INVALID_ARGS', 'URL must be an absolute HTTP(S) file URL without embedded credentials.')
      const path = downloadPath(exec.vfs, exec.cwd, args.url, args.filename, args.file_path)
      const denied = await checkWrite(exec, [path], args)
      if (denied) return denied
      const r = exec.vfs.route(path)
      if (!r || !r.rel || !r.mount.writable) throw makeError('EROFS', 'Choose a writable mounted file path: ' + path)
      const existing = await exec.vfs.stat(path)
      if (existing && (existing.type !== 'file' || !args.overwrite)) throw makeError('EEXIST', 'Destination already exists: ' + path + '. Choose a different file name or explicitly allow overwrite.')
      const opts = { method: 'GET', url: args.url, headers: { accept: '*/*' }, responseType: 'arraybuffer', signal: exec.signal, timeoutMs: 14 * 60 * 1000, idleTimeoutMs: 60000 }
      let devicePath = null, size
      if (env.downloadFile) {
        const saved = await env.net.download(opts, routed => env.downloadFile(path, routed, !!args.overwrite, (status, headers, bytes) => verifyDownload(path, status, headers, bytes)))
        devicePath = saved.devicePath; size = saved.size
      } else {
        const response = await env.net.request(Object.assign({}, opts, { maxBytes: BUFFER_LIMIT }))
        const bytes = response.bytes || new Uint8Array(0)
        if (bytes.length > BUFFER_LIMIT) throw makeError('DOWNLOAD_TOO_LARGE', 'This browser download exceeds 64 MiB. Use the native Lumia app for large files.')
        verifyDownload(path, response.status, response.headers || {}, bytes.length)
        if (exec.signal && exec.signal.aborted) throw makeError('ABORTED', 'aborted')
        if (!args.overwrite && await exec.vfs.exists(path)) throw makeError('EEXIST', 'Destination already exists: ' + path)
        await exec.vfs.writeBytes(path, bytes)
        size = bytes.length
      }
      const stat = await exec.vfs.stat(path)
      if (!stat || stat.type !== 'file' || stat.size !== size) throw makeError('DOWNLOAD_VERIFY', 'File could not be verified after saving: ' + path)
      if (exec.noteWrite) exec.noteWrite(path)
      return textOutput('Downloaded and verified ' + size + ' bytes.\nPath: ' + path + (devicePath ? '\nDevice path: ' + devicePath : '\nSaved inside the current app workspace.'), { display: { kind: 'download', path, size, devicePath } })
    },
  })
}
