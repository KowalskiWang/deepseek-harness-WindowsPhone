// Network layer over the platform HTTP client, with optional routing of HTTPS
// requests through a DSH LAN gateway.
//
// Windows Phone 8.1's TLS stack (Windows 8.1 schannel) cannot negotiate the
// ECDHE-RSA-AES-GCM suites that api.deepseek.com and most modern sites require,
// so on that OS every https:// request is relayed by the gateway running on a
// computer in the same Wi-Fi network:  https://host/path  →
//   http://<gateway>/x/<base64url(origin)>/path
import { parseUrl, joinUrl, base64UrlEncodeString, linkedAbort, makeError } from './util.js'

export function gatewayUrlFor(gatewayBase, url) {
  const u = parseUrl(url)
  return joinUrl(gatewayBase, 'x/' + base64UrlEncodeString(u.origin) + u.pathname + u.search)
}

/**
 * @param http         platform client: request(opts) -> {status, headers, text}
 * @param getGateway   () => {url, code, route: 'off'|'https'} | null
 */
export function createNet(http, getGateway) {
  function routed(opts) {
    const gw = getGateway ? getGateway() : null
    const u = parseUrl(opts.url)
    if (!gw || !gw.url || gw.route === 'off' || !u || u.protocol !== 'https') return opts
    const headers = Object.assign({}, opts.headers)
    if (gw.code) headers['x-dsh-gateway-code'] = gw.code
    return Object.assign({}, opts, { url: gatewayUrlFor(gw.url, opts.url), headers, viaGateway: true })
  }
  // Requests in flight. The system freezes a suspended app and drops its
  // connections, but the request itself may never report that: interrupt() ends
  // them, so a turn retries at once instead of waiting out its idle timeout.
  let inflight = []
  const answered = {} // origins that have answered since the app started
  async function request(raw, again) {
    const opts = routed(raw)
    // at: when the request started or last received something
    const entry = { ctl: linkedAbort(opts.signal), at: Date.now(), cut: false }
    inflight.push(entry)
    const origin = (parseUrl(opts.url) || {}).origin
    const extra = { signal: entry.ctl.signal }
    if (opts.onText) extra.onText = (chunk, status) => { entry.at = Date.now(); answered[origin] = true; opts.onText(chunk, status) }
    try {
      const res = await http.request(Object.assign({}, opts, extra))
      answered[origin] = true
      return res
    } catch (e) {
      // It answered before, so its address is right: what is missing is the network. The
      // system is no help here, it calls a Wi-Fi that sleeps with the screen off connected.
      if (e.notSent && answered[origin]) e.unreachable = true
      if (!entry.cut || (opts.signal && opts.signal.aborted)) throw e
      // a plain read has no side effects: repeat it once
      if (!again && !opts.onText && (opts.method || 'GET') === 'GET') return request(raw, true)
      throw makeError('TRANSPORT', 'the connection was lost while the app was suspended', { suspended: true })
    } finally {
      entry.ctl.release()
      inflight = inflight.filter(x => x !== entry)
    }
  }
  return {
    request(opts) { return request(opts) },
    /** End the requests that started before `before` (ms) and have received nothing since; returns how many. */
    interrupt(before) {
      const cut = inflight.filter(x => before === undefined || x.at <= before)
      for (const x of cut) { x.cut = true; x.ctl.abort('suspended') }
      return cut.length
    },
    download(opts, transfer) { return transfer(routed(opts)) },
    /** Fetch helper for tools: GET with text body. */
    get(url, opts) { return request(Object.assign({ method: 'GET', url }, opts || {})) },
    gateway() { return getGateway ? getGateway() : null },
    raw: http,
  }
}
