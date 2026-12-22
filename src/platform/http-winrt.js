/* global Windows */
// Streaming HTTP for the APPX build. XMLHttpRequest keeps the whole body of a
// streamed reply in responseText until the request ends (several MB for a long
// answer: every token arrives wrapped in JSON); Windows.Web.Http hands over each
// piece once and keeps nothing. Requests that do not stream use XMLHttpRequest.
import { makeError, utf8DecodeLenient } from '../core/util.js'

const READ_SIZE = 32768
const ERROR_BODY_LIMIT = 262144
// name not resolved, cannot connect: the request never left the phone
const NOT_SENT = [0x80072ee7, 0x80072efd]

/** Bytes at the end of a chunk that start a UTF-8 character the next chunk completes. */
export function incompleteTail(bytes) {
  const n = bytes.length
  for (let back = 1; back <= 3 && back <= n; back++) {
    const b = bytes[n - back]
    if ((b & 0xc0) === 0x80) continue // continuation byte: look further back
    const need = b >= 0xf0 ? 4 : b >= 0xe0 ? 3 : b >= 0xc0 ? 2 : 1
    return need > back ? back : 0
  }
  return 0
}

/** Decode a byte stream piece by piece; a character split between pieces is kept for the next one. */
export function createUtf8Stream() {
  let rest = null
  return {
    push(chunk) {
      let bytes = chunk
      if (rest) { bytes = new Uint8Array(rest.length + chunk.length); bytes.set(rest); bytes.set(chunk, rest.length) }
      const tail = incompleteTail(bytes)
      rest = tail ? new Uint8Array(bytes.subarray(bytes.length - tail)) : null
      return bytes.length - tail ? utf8DecodeLenient(tail ? bytes.subarray(0, bytes.length - tail) : bytes) : ''
    },
    end() { const r = rest; rest = null; return r ? utf8DecodeLenient(r) : '' },
  }
}

function readHeaders(res) {
  const out = {}
  for (const map of [res.headers, res.content && res.content.headers]) {
    try {
      const it = map.first()
      while (it.hasCurrent) { out[String(it.current.key).toLowerCase()] = it.current.value; it.moveNext() }
    } catch (e) { /* headers are informational */ }
  }
  return out
}

export function createWinrtHttp(fallback) {
  let client = null
  function getClient() {
    if (client) return client
    const H = Windows.Web.Http
    const filter = new H.Filters.HttpBaseProtocolFilter()
    filter.allowUI = false
    filter.cacheControl.readBehavior = H.Filters.HttpCacheReadBehavior.mostRecent
    filter.cacheControl.writeBehavior = H.Filters.HttpCacheWriteBehavior.noCache
    client = new H.HttpClient(filter)
    return client
  }

  function build(opts) {
    const H = Windows.Web.Http
    const msg = new H.HttpRequestMessage(new H.HttpMethod(opts.method || 'GET'), new Windows.Foundation.Uri(opts.url))
    let type = null
    const headers = opts.headers || {}
    for (const k of Object.keys(headers)) {
      if (headers[k] == null || /^(user-agent|accept-encoding|connection|content-length|host)$/i.test(k)) continue
      if (/^content-type$/i.test(k)) { type = String(headers[k]); continue }
      msg.headers.tryAppendWithoutValidation(k, String(headers[k]))
    }
    if (opts.body != null) {
      msg.content = new H.HttpStringContent(String(opts.body), Windows.Storage.Streams.UnicodeEncoding.utf8)
      if (type) msg.content.headers.contentType = H.Headers.HttpMediaTypeHeaderValue.parse(type)
    }
    return msg
  }

  function stream(opts, msg) {
    const S = Windows.Storage.Streams
    return new Promise((resolve, reject) => {
      let settled = false, op = null, res = null, reader = null, idleTimer = null, totalTimer = null
      const cleanup = () => {
        clearTimeout(idleTimer); clearTimeout(totalTimer)
        if (opts.signal) opts.signal.removeEventListener('abort', onAbort)
        try { if (reader) reader.close() } catch (e) { /* closed */ }
        try { if (res) res.close() } catch (e) { /* closed */ }
      }
      const fail = (err) => {
        if (settled) return
        settled = true
        try { if (op) op.cancel() } catch (e) { /* finished */ }
        cleanup()
        reject(err)
      }
      const onAbort = () => fail(makeError('ABORTED', 'aborted'))
      const armIdle = () => {
        if (!opts.idleTimeoutMs || settled) return
        clearTimeout(idleTimer)
        idleTimer = setTimeout(() => fail(makeError('TIMEOUT', `no data for ${Math.round(opts.idleTimeoutMs / 1000)} s`)), opts.idleTimeoutMs)
      }
      if (opts.signal) {
        if (opts.signal.aborted) { settled = true; reject(makeError('ABORTED', 'aborted')); return }
        opts.signal.addEventListener('abort', onAbort)
      }
      if (opts.timeoutMs) totalTimer = setTimeout(() => fail(makeError('TIMEOUT', `request timed out after ${Math.round(opts.timeoutMs / 1000)} s`)), opts.timeoutMs)
      armIdle()

      const step = (o) => { op = o; return new Promise((ok, no) => { o.then(ok, no) }) }
      const run = async () => {
        res = await step(getClient().sendRequestAsync(msg, Windows.Web.Http.HttpCompletionOption.responseHeadersRead))
        if (settled) { try { res.close() } catch (e) { /* closed */ } return }
        armIdle()
        const status = Number(res.statusCode)
        const headers = readHeaders(res)
        const input = await step(res.content.readAsInputStreamAsync())
        if (settled) return
        reader = new S.DataReader(input)
        reader.inputStreamOptions = S.InputStreamOptions.partial
        const text = createUtf8Stream()
        // an error's body is short and classified as a whole; a good stream is not kept
        let kept = ''
        const deliver = (chunk) => {
          if (!chunk) return
          if (status >= 400 && kept.length < ERROR_BODY_LIMIT) kept += chunk
          opts.onText(chunk, status)
        }
        for (;;) {
          const n = await step(reader.loadAsync(READ_SIZE))
          if (settled) return
          if (!n) break
          armIdle()
          const bytes = new Uint8Array(n)
          reader.readBytes(bytes)
          deliver(text.push(bytes))
          if (settled) return
        }
        deliver(text.end())
        if (settled) return
        settled = true
        cleanup()
        resolve({ status, headers, text: kept })
      }
      run().catch((e) => {
        const code = e && typeof e.number === 'number' ? e.number >>> 0 : 0
        fail(e && e.code ? e : makeError('TRANSPORT', 'network request failed' + (code ? ' (0x' + code.toString(16) + ')' : '') + (e && e.message ? ': ' + String(e.message).trim() : ''), { notSent: NOT_SENT.indexOf(code) >= 0 }))
      })
    })
  }

  return {
    request(opts) {
      if (!opts.onText || opts.responseType === 'arraybuffer' || (opts.body != null && typeof opts.body !== 'string')) return fallback.request(opts)
      let msg
      try { getClient(); msg = build(opts) } catch (e) { return fallback.request(opts) }
      return stream(opts, msg)
    },
  }
}
