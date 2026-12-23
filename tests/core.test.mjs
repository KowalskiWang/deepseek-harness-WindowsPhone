// Offline unit tests for the DSH Mobile core (node --test tests/).
import test from 'node:test'
import assert from 'node:assert/strict'
import { createSseParser } from '../src/core/llm/sse.js'
import { toWire as anthropicWire, effortFields } from '../src/core/llm/anthropic.js'
import { toWire as openaiWire } from '../src/core/llm/openai.js'
import { parseDeepseekListing } from '../src/core/llm/index.js'
import { retryDecision, classifyHttpError } from '../src/core/llm/errors.js'
import { Vfs, MemoryBackend } from '../src/core/vfs.js'
import { readTool, writeTool, editTool, globTool, grepTool } from '../src/core/tools/fs-tools.js'
import { applyPatchText } from '../src/core/tools/patch.js'
import { runToolCall, executeBatch, validateArgs } from '../src/core/tools/runtime.js'
import { globMatcher, resolve, parseGitignore, isIgnored } from '../src/core/paths.js'
import { parseRrule, nextOccurrence } from '../src/core/rrule.js'
import { Session, closeOpenTurn, textOfBlocks } from '../src/core/session.js'
import { Runtime } from '../src/core/runtime.js'
import { createTimeline, buildTimeline, foldSteps } from '../src/ui/timeline.js'
import { createUtf8Stream } from '../src/platform/http-winrt.js'
import { uiSnapshot, restorablePages } from '../src/ui/ui-state.js'
import { chooseRange, budget } from '../src/core/compaction.js'
import { maskSecret, deepMerge } from '../src/core/settings.js'
import { htmlToMarkdown } from '../src/core/html-markdown.js'
import { parseFrontmatter, renderSkillCatalog } from '../src/core/skills.js'
import { parseBlocks, parseInline, splitChunks, plainText } from '../src/ui/markdown-parse.js'
import { utf8Encode, utf8DecodeStrict, bytesToBase64, base64ToBytes } from '../src/core/util.js'
import { unifiedDiff } from '../src/core/diff.js'
import { runCode } from '../src/sandbox/interp.js'

function fsExec(mode = 'workspace-write') {
  const vfs = new Vfs()
  vfs.mount('/workspaces', new MemoryBackend())
  vfs.mount('/tmp', new MemoryBackend())
  vfs.mount('/app', new MemoryBackend())
  const approvals = []
  return {
    vfs, cwd: '/workspaces/w', sessionId: 's1', toolName: 'edit', approvals,
    sandbox: { mode, approvalPolicy: 'ask', workspaceRoot: '/workspaces/w', writableRoots: ['/tmp'] },
    requestApproval: async (req) => { approvals.push(req); return 'allowed-once' },
  }
}

test('SSE parser handles CRLF, comments and split chunks', () => {
  const events = []
  let activity = 0
  const p = createSseParser(e => events.push(e), () => activity++)
  p.push('\ufeffevent: message_start\r\ndata: {"a"')
  p.push(':1}\r\n\r\n: ping\n\nevent: x\ndata: line1\ndata: line2\n\n')
  p.end()
  assert.equal(events.length, 2)
  assert.equal(events[0].event, 'message_start')
  assert.deepEqual(JSON.parse(events[0].data), { a: 1 })
  assert.equal(events[1].data, 'line1\nline2')
  assert.ok(activity >= 2)
})

test('Anthropic wire: tool results first in user role, merged roles, signatures per model', () => {
  const model = { id: 'deepseek-flash', systemPromptUpdate: 'in-history' }
  const w = anthropicWire([
    { role: 'system', content: [{ type: 'text', text: 'S1' }] },
    { role: 'user', content: [{ type: 'text', text: 'hi' }] },
    { role: 'assistant', content: [{ type: 'thinking', text: 'hmm', signature: 'sig', model: 'deepseek-flash' }, { type: 'text', text: '' }, { type: 'tool-call', id: 'c1', name: 'read', arguments: '{"file_path":"a"}' }] },
    { role: 'tool', callId: 'c1', name: 'read', content: [{ type: 'text', text: 'ok' }] },
    { role: 'user', content: [{ type: 'text', text: 'reminder' }] },
    { role: 'system', content: [{ type: 'text', text: 'S2' }] },
    { role: 'assistant', content: [{ type: 'thinking', text: 'x', signature: 'other', model: 'deepseek-v4-pro' }, { type: 'text', text: 'done' }] },
  ], model)
  assert.equal(w.system, 'S1')
  assert.equal(w.messages[1].role, 'assistant')
  assert.deepEqual(w.messages[1].content.map(b => b.type), ['thinking', 'tool_use'])
  assert.equal(w.messages[1].content[0].signature, 'sig')
  assert.equal(w.messages[2].role, 'user')
  assert.deepEqual(w.messages[2].content.map(b => b.type), ['tool_result', 'text'])
  assert.equal(w.messages[3].role, 'system') // in-history system update
  assert.equal(w.messages[4].content[0].signature, undefined) // different model → no signature
  assert.deepEqual(effortFields({ kind: 'deepseek' }, model, 'off'), { thinking: { type: 'disabled' } })
  assert.deepEqual(effortFields({ kind: 'deepseek' }, model, 'max'), { thinking: { type: 'enabled' }, output_config: { effort: 'max' } })
})

test('OpenAI wire keeps reasoning_content and tool messages', () => {
  const route = { provider: { compat: {} }, model: { id: 'm' } }
  const w = openaiWire([
    { role: 'user', content: [{ type: 'text', text: 'q' }] },
    { role: 'assistant', content: [{ type: 'thinking', text: 'r' }, { type: 'tool-call', id: 't1', name: 'f', arguments: '{}' }] },
    { role: 'tool', callId: 't1', content: [{ type: 'text', text: 'res' }] },
  ], route)
  assert.equal(w[1].reasoning_content, 'r')
  assert.equal(w[1].tool_calls[0].function.name, 'f')
  assert.equal(w[2].role, 'tool')
})

test('DeepSeek listing parse follows upstream gating', () => {
  const models = parseDeepseekListing({ data: [
    { id: 'deepseek-flash', name: 'F', context_window: 100, max_output_tokens: 393216, input_modalities: ['text', 'image'], api_capabilities: { anthropic_messages: { system_prompt_update: 'in-history' } } },
    { id: 'no-caps', api_capabilities: {} },
    { id: 'unknown-new' , api_capabilities: { anthropic_messages: {} } },
  ] })
  assert.equal(models.length, 1)
  assert.equal(models[0].maxTokens, 256000)
  assert.deepEqual(models[0].input, ['text', 'image'])
})

test('errors and retry policy', () => {
  assert.equal(classifyHttpError(401, '{"error":{"message":"bad key"}}', {}).code, 'AUTH')
  assert.equal(classifyHttpError(402, '', {}).code, 'QUOTA')
  assert.equal(classifyHttpError(400, '{"error":{"message":"maximum context length exceeded"}}', {}).code, 'CONTEXT_WINDOW_EXCEEDED')
  const e = classifyHttpError(429, '', { 'retry-after': '2' })
  assert.equal(e.code, 'RATE_LIMIT')
  const d = retryDecision(e, 1)
  assert.ok(d.delayMs >= 2000)
  assert.equal(retryDecision({ code: 'AUTH' }, 1), null)
  assert.equal(retryDecision({ code: 'SERVER' }, 6), null)
})

test('read/write/edit tools match upstream output contracts', async () => {
  const ex = fsExec()
  let out = await runToolCall(writeTool, { name: 'write', input: { file_path: 'a.txt', content: 'one\r\ntwo\r\nthree\r\n' } }, ex)
  assert.match(out.content[0].text, /Created file/)
  out = await runToolCall(readTool, { name: 'read', input: { file_path: 'a.txt', offset: 2, limit: 1 } }, ex)
  assert.match(out.content[0].text, /2: two\n\n\(Showing lines 2-2 of 3\. Use offset=3 to continue\.\)/)
  out = await runToolCall(editTool, { name: 'edit', input: { file_path: 'a.txt', old_string: 'two\nthree', new_string: 'TWO\nTHREE' } }, ex)
  assert.equal(out.content[0].text, 'The file /workspaces/w/a.txt has been updated successfully.')
  assert.equal(await ex.vfs.readText('/workspaces/w/a.txt'), 'one\r\nTWO\r\nTHREE\r\n') // CRLF preserved
  await ex.vfs.writeText('/workspaces/w/b.txt', 'x x')
  out = await runToolCall(editTool, { name: 'edit', input: { file_path: 'b.txt', old_string: 'x', new_string: 'y' } }, ex)
  assert.equal(out.content[0].text, 'Error: old_string matched 2 times in "/workspaces/w/b.txt"; provide a more specific old_string or set replace_all to true')
  out = await runToolCall(readTool, { name: 'read', input: { file_path: 'missing.txt' } }, ex)
  assert.ok(out.isError)
  out = await runToolCall(readTool, { name: 'read', input: { offset: 1 } }, ex)
  assert.equal(out.content[0].text, 'Error: invalid arguments: file_path is required')
})

test('sandbox: read-only denies, escalation asks once; workspace-write blocks outside paths', async () => {
  const ro = fsExec('read-only')
  let out = await runToolCall(writeTool, { name: 'write', input: { file_path: 'x.txt', content: 'a' } }, ro)
  assert.match(out.content[0].text, /\[sandbox: file access denied under read-only mode\]\n\[sandbox: escalation available/)
  out = await runToolCall(writeTool, { name: 'write', input: { file_path: 'x.txt', content: 'a', sandbox_permissions: 'workspace-write', justification: 'needed' } }, ro)
  assert.match(out.content[0].text, /Created file/)
  assert.equal(ro.approvals.length, 1)
  const ww = fsExec('workspace-write')
  out = await runToolCall(writeTool, { name: 'write', input: { file_path: '/workspaces/other/x.txt', content: 'a' } }, ww)
  assert.match(out.content[0].text, /denied under workspace-write/)
  out = await runToolCall(writeTool, { name: 'write', input: { file_path: '/tmp/x.txt', content: 'a' } }, ww)
  assert.ok(!out.isError)
  out = await runToolCall(writeTool, { name: 'write', input: { file_path: '/app/sessions/x', content: 'a', sandbox_permissions: 'danger-full-access', justification: 'x' } }, ww)
  assert.match(out.content[0].text, /belongs to the app/)
})

test('glob and grep', async () => {
  const ex = fsExec()
  await ex.vfs.writeText('/workspaces/w/src/a.ts', 'const a = 1\nfunction foo() {}\n')
  await ex.vfs.writeText('/workspaces/w/src/b.js', 'foo()\n')
  await ex.vfs.writeText('/workspaces/w/.git/config', 'x')
  await ex.vfs.writeText('/workspaces/w/.gitignore', 'dist/\n')
  await ex.vfs.writeText('/workspaces/w/dist/out.js', 'foo')
  let out = await runToolCall(globTool, { name: 'glob', input: { pattern: '*.ts' } }, ex)
  assert.equal(out.content[0].text, 'src/a.ts')
  out = await runToolCall(globTool, { name: 'glob', input: { pattern: '**/*.js' } }, ex)
  assert.deepEqual(out.content[0].text.split('\n').sort(), ['dist/out.js', 'src/b.js'])
  out = await runToolCall(grepTool, { name: 'grep', input: { pattern: 'foo' } }, ex)
  assert.equal(out.content[0].text, 'Found 2 matches\n\nsrc/a.ts\nLine 2: function foo() {}\n\nsrc/b.js\nLine 1: foo()')
  out = await runToolCall(grepTool, { name: 'grep', input: { pattern: '(?i)FOO', include: '*.ts' } }, ex)
  assert.match(out.content[0].text, /^Found 1 match\n/)
})

test('apply_patch applies and rejects atomically', async () => {
  const ex = fsExec()
  await ex.vfs.writeText('/workspaces/w/m.txt', 'a\nb\nc\n')
  const ok = await applyPatchText('*** Begin Patch\n*** Update File: m.txt\n@@\n a\n-b\n+B\n c\n*** Add File: n.txt\n+new\n*** End Patch', ex, async () => null)
  assert.match(ok.content[0].text, /Success\. Updated the following files:\nM m\.txt\nA n\.txt/)
  assert.equal(await ex.vfs.readText('/workspaces/w/m.txt'), 'a\nB\nc\n')
  const bad = await applyPatchText('*** Begin Patch\n*** Update File: m.txt\n@@\n-zzz\n+y\n*** End Patch', ex, async () => null)
  assert.match(bad.content[0].text, /Patch rejected before any change \(1 problems\)/)
})

test('batch runs parallel-safe calls concurrently and commits in order', async () => {
  const order = []
  const slow = { name: 'slow', parameters: { type: 'object', properties: {} }, isConcurrencySafe: () => true, async execute() { await new Promise(r => setTimeout(r, 30)); return 'slow' } }
  const fast = { name: 'fast', parameters: { type: 'object', properties: {} }, isConcurrencySafe: () => true, async execute() { return 'fast' } }
  const defs = { slow, fast }
  const t0 = Date.now()
  await executeBatch([{ id: '1', name: 'slow', arguments: '{}' }, { id: '2', name: 'fast', arguments: '{}' }, { id: '3', name: 'slow', arguments: '{}' }], {
    resolve: n => defs[n], exec: {}, maxParallel: 10, onResult: c => order.push(c.id),
  })
  assert.deepEqual(order, ['1', '2', '3'])
  assert.ok(Date.now() - t0 < 80)
  assert.deepEqual(validateArgs({ type: 'object', properties: { a: { type: 'string', enum: ['x'] } }, required: ['a'] }, { a: 'y' }), ['a must be one of "x"'])
})

test('paths, globs and gitignore', () => {
  assert.equal(resolve('/workspaces/w', '../x/./y'), '/workspaces/x/y')
  assert.equal(resolve('/workspaces/w', 'C:\\a\\b'), '/a/b')
  assert.ok(globMatcher('*.md')('docs/readme.md'))
  assert.ok(globMatcher('src/**/*.js')('src/a/b/c.js'))
  assert.ok(globMatcher('*.{js,ts}')('x/y.ts'))
  const rules = parseGitignore('node_modules/\n*.log\n!keep.log')
  assert.ok(isIgnored(rules, 'node_modules/x/y.js', false))
  assert.ok(isIgnored(rules, 'a/b.log', false))
  assert.ok(!isIgnored(rules, 'keep.log', false))
})

test('rrule subset: daily, weekdays, monthly last weekday, count', () => {
  const daily = parseRrule('DTSTART:20260101T080000Z\nRRULE:FREQ=DAILY')
  assert.equal(nextOccurrence(daily, new Date('2026-03-05T09:00:00Z')).toISOString(), '2026-03-06T08:00:00.000Z')
  const wk = parseRrule('DTSTART:20260105T080000Z\nRRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR')
  assert.equal(nextOccurrence(wk, new Date('2026-01-09T09:00:00Z')).toISOString(), '2026-01-12T08:00:00.000Z')
  const last = parseRrule('DTSTART:20260901T080000Z\nRRULE:FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1')
  assert.equal(nextOccurrence(last, new Date('2026-09-02T00:00:00Z')).toISOString(), '2026-09-30T08:00:00.000Z')
  const once = parseRrule('DTSTART:20260101T080000Z\nRRULE:FREQ=DAILY;COUNT=1')
  assert.equal(nextOccurrence(once, new Date('2026-01-02T00:00:00Z')), null)
  assert.throws(() => parseRrule('DTSTART:20260101T080000Z\nRRULE:FREQ=HOURLY;BYHOUR=3'))
})

test('session surface applies compaction replacements; open turns are repaired', () => {
  const s = new Session({ id: 's' }, [])
  s.append('system/message', { text: 'sys' })
  const u = s.append('user/message', { content: [{ type: 'text', text: 'q' }] })
  const a = s.append('assistant/message', { content: [{ type: 'text', text: 'a' }] })
  s.append('user/message', { content: [{ type: 'text', text: 'summary' }], source: { kind: 'compaction' } }, { replace: { startSeq: u.seq, endSeq: a.seq } })
  s.append('user/message', { content: [{ type: 'text', text: 'next' }] })
  assert.deepEqual(s.deriveMessages().map(m => m.role + ':' + (m.content[0].text)), ['system:sys', 'user:summary', 'user:next'])
  s.append('turn/start', { turn: 1 })
  s.append('step/start', {})
  s.append('assistant/message', { content: [{ type: 'tool-call', id: 'c9', name: 'read', arguments: '{}' }] })
  s.append('tool/call', { id: 'c9', name: 'read' })
  assert.equal(closeOpenTurn(s, 'interrupted'), true)
  const types = s.events.slice(-3).map(e => e.type)
  assert.deepEqual(types, ['tool/result', 'step/end', 'turn/end'])
  assert.equal(s.events[s.events.length - 3].data.code, 'TOOL_OUTCOME_UNKNOWN')
})

test('compaction budget and range never split tool calls', () => {
  const b = budget({ contextWindow: 1048576, maxTokens: 256000 })
  assert.equal(b.threshold, Math.floor(Math.min(0.8 * 1048576, 1048576 - 256000 - 65536)))
  const ev = (seq, type, data) => ({ seq, type, data })
  const surface = [
    ev(1, 'system/message', { text: 'sys' }),
    ev(2, 'user/message', { content: [{ type: 'text', text: 'x'.repeat(4000) }] }),
    ev(3, 'assistant/message', { content: [{ type: 'tool-call', id: 'a', name: 'read', arguments: '{}' }] }),
    ev(4, 'tool/result', { content: [{ type: 'text', text: 'y'.repeat(40) }] }),
    ev(5, 'assistant/message', { content: [{ type: 'text', text: 'done' }] }),
  ]
  const r = chooseRange(surface, 30)
  assert.ok(r)
  assert.notEqual(surface[r.end] && surface[r.end].type, 'tool/result')
})

test('settings helpers: masked secrets and deep merge', () => {
  assert.equal(maskSecret('sk-0123456789abcdefghijklmnop'), 'sk-01234••••••••mnop')
  assert.equal(maskSecret('short'), '•••••')
  assert.deepEqual(deepMerge({ a: { b: 1, c: 2 } }, { a: { c: 3 } }), { a: { b: 1, c: 3 } })
})

test('html → markdown for web_fetch', () => {
  const md = htmlToMarkdown('<html><head><title>T</title><script>evil()</script></head><body><h2>Head</h2><p>Hello <b>bold</b> <a href="/x">link</a></p><ul><li>one</li><li>two</li></ul><table><tr><th>a</th><th>b</th></tr><tr><td>1</td><td>2</td></tr></table><pre><code class="language-js">let x = 1</code></pre></body></html>', 'https://e.com/p/q')
  assert.match(md, /^# T/)
  assert.match(md, /## Head/)
  assert.match(md, /Hello \*\*bold\*\* \[link\]\(https:\/\/e\.com\/x\)/)
  assert.match(md, /- one\n- two/)
  assert.match(md, /\| a \| b \|\n\| --- \| --- \|\n\| 1 \| 2 \|/)
  assert.match(md, /```js\nlet x = 1\n```/)
  assert.ok(md.indexOf('evil') < 0)
})

test('skills frontmatter and catalog', () => {
  const fm = parseFrontmatter('---\nname: my-skill\ndescription: >\n  Does a\n  thing\nuser-invocable: false\n---\nBody')
  assert.equal(fm.data.name, 'my-skill')
  assert.equal(fm.data.description, 'Does a thing')
  assert.equal(fm.data['user-invocable'], false)
  assert.equal(fm.body, 'Body')
  const cat = renderSkillCatalog([{ name: 'a', description: 'x <y>', modelInvocable: true }])
  assert.match(cat, /- `a`: x &lt;y&gt;/)
})

test('markdown parser blocks and inline', () => {
  const b = parseBlocks('# T\n\n- [x] done\n- todo\n\n```js\ncode\n```\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n> q')
  assert.deepEqual(b.map(x => x.type), ['heading', 'list', 'code', 'table', 'quote'])
  assert.equal(b[1].items[0].task, true)
  const inl = parseInline('**b** _i_ `c` [l](https://x.y) https://z.w/a')
  assert.deepEqual(inl.filter(n => n.t !== 'text').map(n => n.t), ['strong', 'em', 'code', 'link', 'link'])
})

test('utf-8 and base64 round trips', () => {
  const s = 'Lumia 920 · 诺基亚 🐳'
  const bytes = utf8Encode(s)
  assert.equal(utf8DecodeStrict(bytes), s)
  assert.equal(utf8DecodeStrict(new Uint8Array([0xff, 0xfe])), null)
  assert.equal(Buffer.from(bytesToBase64(bytes), 'base64').toString(), s)
  assert.deepEqual(Array.from(base64ToBytes(bytesToBase64(bytes))), Array.from(bytes))
})

test('unified diff counts', () => {
  const d = unifiedDiff('f', 'a\nb\nc\n', 'a\nB\nc\nd\n')
  assert.equal(d.added, 2)
  assert.equal(d.removed, 1)
  assert.match(d.text, /^@@ -1,4 \+1,5 @@/)
})

test('run_code interpreter: modern syntax, tool calls, errors', async () => {
  const r = await runCode('const xs = [1, 2, 3]; const t = await tools.echo({ v: 42 }); return { sum: xs.reduce((a, b) => a + b, 0), t, ...{ z: 1 } }', ['echo'], async (name, args) => `echo:${args.v}`)
  assert.equal(r.value, "{ sum: 6, t: 'echo:42', z: 1 }".replace(/'/g, '"'))
  const e = await runCode('throw new TypeError("boom")', [], async () => '')
  assert.equal(e.error, 'TypeError: boom')
})

test('binary download selects phone media folder and preserves bytes', async () => {
  const { createDownloadTool, downloadPath } = await import('../src/core/tools/download-tool.js')
  const exec = fsExec()
  exec.vfs.mount('/phone/music', new MemoryBackend())
  exec.vfs.mount('/phone/videos', new MemoryBackend())
  exec.vfs.mount('/phone/downloads', new MemoryBackend())
  exec.sandbox.writableRoots.push('/phone/music/DSH', '/phone/videos/DSH', '/phone/downloads')
  const bytes = Uint8Array.from([73, 68, 51, 0, 128, 255, 10])
  const tool = createDownloadTool({ net: { request: async opts => { assert.equal(opts.responseType, 'arraybuffer'); return { status: 200, headers: { 'content-type': 'audio/mpeg', 'content-length': String(bytes.length) }, bytes } } } })
  const out = await runToolCall(tool, { name: 'download_file', input: { url: 'https://example.com/sample.mp3' } }, exec)
  assert.equal(out.isError, undefined)
  assert.equal(out.display.path, '/phone/music/DSH/sample.mp3')
  assert.deepEqual(await exec.vfs.readBytes(out.display.path), bytes)
  assert.equal(downloadPath(exec.vfs, exec.cwd, 'https://example.com/a.mp4'), '/phone/videos/DSH/a.mp4')
  assert.equal(downloadPath(exec.vfs, exec.cwd, 'https://example.com/a.pdf'), '/phone/downloads/a.pdf')
  const conflict = await runToolCall(tool, { name: 'download_file', input: { url: 'https://example.com/sample.mp3' } }, exec)
  assert.equal(conflict.code, 'EEXIST')
  const denied = await runToolCall(tool, { name: 'download_file', input: { url: 'https://example.com/sample.mp3', file_path: '/phone/music/existing.mp3' } }, exec)
  assert.equal(denied.code, 'SANDBOX_DENIED')
  assert.equal(await exec.vfs.stat('/phone/music/existing.mp3'), null)
  const htmlTool = createDownloadTool({ net: { request: async () => ({ status: 200, headers: { 'content-type': 'text/html' }, bytes }) } })
  const bad = await runToolCall(htmlTool, { name: 'download_file', input: { url: 'https://example.com/bad.mp3' } }, exec)
  assert.equal(bad.code, 'DOWNLOAD_HTML')
  assert.equal(await exec.vfs.stat('/phone/music/DSH/bad.mp3'), null)
})

test('native download dispatch validates response and checks saved length', async () => {
  const { createDownloadTool } = await import('../src/core/tools/download-tool.js')
  const exec = fsExec()
  const bytes = Uint8Array.from([0, 1, 254, 255])
  const tool = createDownloadTool({ net: { download: (opts, fn) => fn(opts) }, downloadFile: async (path, opts, overwrite, verify) => {
    verify(200, {'content-type': 'application/octet-stream'}, bytes.length)
    await exec.vfs.writeBytes(path, bytes)
    return { size: bytes.length, devicePath: 'C:\\Data\\file.bin' }
  } })
  const out = await runToolCall(tool, { name: 'download_file', input: { url: 'https://example.com/file.bin' } }, exec)
  assert.equal(out.display.size, bytes.length)
  assert.equal(out.display.devicePath, 'C:\\Data\\file.bin')
})

// ---------------------------------------------------------------- life cycle: suspension, restarts, memory

const memoryPlatform = (vfs, http) => ({ kind: 'test', hint: 'w10m', vfs, http, images: {}, credentials: (() => { const m = { deepseek: 'k' }; return { async get(id) { return m[id] }, async set(id, v) { m[id] = v }, async remove(id) { delete m[id] }, async list() { return Object.keys(m) } } })() })
function memoryVfs() {
  const vfs = new Vfs()
  vfs.mount('/app', new MemoryBackend(), { hidden: true })
  vfs.mount('/workspaces', new MemoryBackend())
  vfs.mount('/tmp', new MemoryBackend())
  return vfs
}
const sse = (type, d) => `event: ${type}\ndata: ${JSON.stringify(Object.assign({ type }, d))}\n\n`
const textStream = parts => [sse('message_start', { message: { id: 'm', usage: { input_tokens: 5, output_tokens: 0 } } }), sse('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }),
  ...parts.map(x => sse('content_block_delta', { index: 0, delta: { type: 'text_delta', text: x } })), sse('content_block_stop', { index: 0 }), sse('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } }), sse('message_stop', {})].join('')
/** Model endpoint whose replies come from `script(n, opts)`: a string to finish with, or null to hang after `partial`. */
function modelHttp(script) {
  const calls = []
  return {
    calls,
    request(opts) {
      if (!opts.onText) return Promise.resolve({ status: 404, headers: {}, text: '{}' })
      const n = calls.push(opts)
      const { partial, full } = script(n, opts)
      return new Promise((resolve, reject) => {
        opts.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { code: 'ABORTED' })))
        setTimeout(() => { opts.onText(full || partial, 200); if (full) resolve({ status: 200, headers: {}, text: '' }) }, 5)
      })
    },
  }
}
const until = async (cond, ms = 4000) => { const t0 = Date.now(); while (!cond()) { if (Date.now() - t0 > ms) throw new Error('timed out waiting for: ' + cond); await new Promise(r => setTimeout(r, 10)) } }
const HALF = textStream(['one ']).split('event: content_block_stop')[0]
const human = text => ({ content: [{ type: 'text', text }], source: { kind: 'human' } })
const lastText = a => textOfBlocks(a.session.last('assistant/message').data.content)

test('a request cut by a suspension is asked again at once and costs no retry', async () => {
  const http = modelHttp((n, o) => (/title/i.test(JSON.parse(o.body).system || '') ? { full: textStream(['t']) } : http.calls.length < 2 ? { partial: HALF } : { full: textStream(['one two']) }))
  const rt = new Runtime(memoryPlatform(memoryVfs(), http))
  await rt.init()
  rt.settings.update({ models: { retry: { mode: 'off' } } })
  const a = await rt.newSession({ title: 'x' })
  a.prompt(human('go'), 'queue')
  await until(() => a.live && a.live.blocks.length)
  assert.equal(rt.net.interrupt(Date.now()), 1)
  await until(() => !a.running)
  assert.equal(a.session.last('turn/end').data.reason, 'completed')
  assert.equal(lastText(a), 'one two')
  assert.equal(a.session.last('llm/retry').data.code, 'SUSPENDED')
  rt.schedule.stop()
})

test('a task waits for the network as long as it is gone, but not for a wrong address', async () => {
  let offline = false, tried = 0, changed = null
  const notSent = () => Promise.reject(Object.assign(new Error('cannot connect'), { code: 'TRANSPORT', notSent: true }))
  let cut = false
  const inner = modelHttp((n, o) => (/title/i.test(JSON.parse(o.body).system || '') ? { full: textStream(['t']) } : cut ? (cut = false, offline = true, { full: HALF }) : { full: textStream(['done']) }))
  const http = { request: (o) => { if (!offline) return inner.request(o); if (o.onText) tried++; return notSent() } }
  const rt = new Runtime(Object.assign(memoryPlatform(memoryVfs(), http), { onNetworkChange(fn) { changed = fn } }))
  await rt.init()
  rt.settings.update({ models: { retry: { mode: 'default', maxRetries: 1, initialDelayMs: 5, maxDelayMs: 5 } } })
  // nothing has answered yet: the address may be wrong, so this fails after the usual retries
  offline = true
  const a = await rt.newSession({ title: 'x' })
  a.prompt(human('go'), 'queue')
  await until(() => a.session.last('turn/end') && !a.running)
  assert.equal(a.session.last('turn/end').data.reason, 'error')
  assert.equal(tried, 2)
  // it answers once, then the network goes away in the middle of the work
  offline = false
  a.prompt(human('again'), 'queue')
  await until(() => a.session.last('turn/end').data.reason === 'completed' && !a.running)
  offline = true; tried = 0
  a.prompt(human('more'), 'queue')
  await until(() => tried === 1)
  for (let i = 2; i < 6; i++) { changed(); await until(() => tried === i) } // more often than maxRetries
  const told = () => a.session.events.filter(e => e.type === 'llm/retry' && e.data.code === 'OFFLINE').length
  assert.equal(a.running, true)
  assert.equal(told(), 1) // however long it takes, the log says it once
  offline = false; changed()
  await until(() => !a.running)
  assert.equal(a.session.last('turn/end').data.reason, 'completed')
  // the connection ends in the middle of a reply, which looks like the reply's end, and stays away
  cut = true; tried = 0
  a.prompt(human('cut me'), 'queue')
  await until(() => tried === 1)
  offline = false; changed()
  await until(() => !a.running)
  assert.equal(a.session.last('turn/end').data.reason, 'completed')
  assert.equal(lastText(a), 'done')
  // the user can stop a task that waits
  offline = true; tried = 0
  a.prompt(human('stop me'), 'queue')
  await until(() => tried === 1)
  a.cancel()
  await until(() => !a.running)
  assert.equal(a.session.last('turn/end').data.reason, 'aborted')
  rt.schedule.stop()
})

test('a task the system killed is picked up after a restart, but not for ever', async () => {
  const vfs = memoryVfs()
  let rt = new Runtime(memoryPlatform(vfs, modelHttp(() => ({ partial: HALF }))))
  await rt.init()
  const a = await rt.newSession({ title: 'x' })
  a.prompt(human('go'), 'queue')
  await until(() => a.live && a.live.blocks.length)
  await rt.suspend() // then the process is gone
  rt.schedule.stop()
  // two more starts that die the same way, then one that works
  for (let i = 1; i <= 2; i++) {
    rt = new Runtime(memoryPlatform(vfs, modelHttp(() => ({ partial: HALF }))))
    await rt.init()
    const [r] = await rt.resumeInterrupted()
    assert.equal(r.resumed, true)
    assert.equal(r.agent.meta.autoResumes, i)
    await until(() => r.agent.live && r.agent.live.blocks.length)
    await rt.suspend()
    rt.schedule.stop()
  }
  const http = modelHttp(() => ({ full: textStream(['done']) }))
  rt = new Runtime(memoryPlatform(vfs, http))
  await rt.init()
  const [r] = await rt.resumeInterrupted()
  assert.equal(r.resumed, true)
  await until(() => !r.agent.running)
  assert.equal(lastText(r.agent), 'done')
  assert.equal(r.agent.meta.autoResumes, 0)
  // what had been written before the first kill is part of the conversation the model sees
  const sent = JSON.stringify(JSON.parse(http.calls[0].body).messages)
  assert.match(sent, /one /)
  assert.match(sent, /Continue that task/)
  rt.schedule.stop()

  // switched off, or killed three times in a row: only offered
  for (const [autoResume, autoResumes] of [[false, 0], [true, 3]]) {
    rt.settings.update({ general: { autoResume } })
    const meta = rt.sessions.list()[0]
    rt.sessions.updateMeta(meta.id, { status: 'running', autoResumes })
    r.agent.session.append('turn/start', { turn: r.agent.session.turnCount() + 1 })
    await rt.flush()
    const next = new Runtime(memoryPlatform(vfs, modelHttp(() => ({ partial: HALF }))))
    await next.init()
    const [o] = await next.resumeInterrupted()
    assert.equal(o.resumed, false)
    assert.equal(o.agent.running, false)
    next.schedule.stop()
  }
})

test('trim drops idle sessions from memory without losing anything', async () => {
  const vfs = memoryVfs()
  const http = modelHttp((n, o) => (/HANG/.test(o.body) ? { partial: HALF } : { full: textStream(['answer']) }))
  const rt = new Runtime(memoryPlatform(vfs, http))
  await rt.init()
  const made = []
  for (const text of ['a', 'b', 'c', 'HANG']) {
    const a = await rt.newSession({ title: text })
    a.prompt(human(text), 'queue')
    if (text === 'HANG') await until(() => a.live && a.live.blocks.length)
    else await until(() => !a.running && a.session.last('turn/end'))
    made.push(a)
  }
  const count = made[0].session.events.length
  rt.activeSessionId = made[1].session.id
  await rt.trim(0)
  // the open one and the running one stay
  assert.deepEqual(Object.keys(rt.agents).sort(), [made[1].session.id, made[3].session.id].sort())
  const again = await rt.agentFor(made[0].session.id)
  assert.equal(again.session.events.length, count)
  assert.equal(lastText(again), 'answer')
  assert.deepEqual(await rt.sessions.search('ANSWER', made.slice(0, 3).map(a => a.session.id)), made.slice(0, 3).map(a => a.session.id))
  made[3].cancel('user')
  await until(() => !made[3].running)
  rt.schedule.stop()
})

test('incremental surface and timeline equal a full rebuild', () => {
  const s = new Session({ id: 's' }, [])
  const tl = createTimeline()
  const steps = [
    ['turn/start', { turn: 1 }], ['user/message', human('hi')],
    ['assistant/message', { content: [{ type: 'text', text: 'a' }, { type: 'tool-call', id: 'c1', name: 'read', arguments: '{}' }] }],
    ['tool/result', { callId: 'c1', name: 'read', content: [{ type: 'text', text: 'long' }] }],
    ['assistant/message', { content: [{ type: 'text', text: 'b' }] }], ['turn/end', { turn: 1, reason: 'completed' }],
    ['tool/result', { callId: 'c1', name: 'read', content: [{ type: 'text', text: 'cut' }] }, { replace: { startSeq: 4, endSeq: 4 } }],
    ['turn/start', { turn: 2 }], ['user/message', { content: [{ type: 'text', text: 'summary' }], source: { kind: 'compaction' } }, { replace: { startSeq: 2, endSeq: 5 } }], ['turn/end', { turn: 2, reason: 'interrupted' }],
  ]
  for (const [type, data, extra] of steps) {
    const before = s.surface()
    const copy = before.slice()
    s.append(type, data, extra)
    assert.deepEqual(s.surface().map(e => e.seq), new Session({ id: 's' }, s.events.slice()).surface().map(e => e.seq))
    assert.deepEqual(before, copy) // an array handed out earlier never changes
    assert.deepEqual(tl.update(s.events).map(x => x.kind + x.parts?.length + x.status), buildTimeline(s.events).map(x => x.kind + x.parts?.length + x.status))
  }
  const turn = tl.items[0], rev = turn.rev
  s.append('turn/start', { turn: 3 })
  tl.update(s.events)
  assert.equal(turn.rev, rev) // a finished turn is not drawn again because another one started
})

test('neighbouring steps of a desktop session are folded together', () => {
  const k = (kind, x) => Object.assign({ kind }, x)
  const items = [k('user'), k('thought'), k('tool', { toolCallId: 'a' }), k('permission', { decided: 'allow_once' }), k('message'), k('thought'), k('permission', { decided: null }), k('end')]
  const out = foldSteps(items)
  assert.deepEqual(out.map(x => [x.kind, x.at, x.items ? x.items.map(i => i.kind).join() : x.item.kind]), [
    ['item', 0, 'user'], ['steps', 1, 'thought,tool,permission'], ['item', 4, 'message'], ['item', 5, 'thought'], ['item', 7, 'end'],
  ])
  // steps that arrive later join the last group, which keeps its place
  assert.deepEqual(foldSteps(items.slice(0, 6).concat(k('tool'))).map(x => x.kind + x.at), ['item0', 'steps1', 'item4', 'steps5'])
})

test('streamed markdown pieces parse to the same blocks as the whole text', () => {
  const doc = '# T\n\nintro *a*\nb\n\n- x\n- y\n\n  more y\n\n1. one\n2. two\n\n```js\nif (a) {\n\nb()\n}\n```\n\n> q1\n> q2\n\n| a | b |\n|---|--:|\n| 1 | 2 |\n\n~~~\n```\n\nstill code\n~~~\nend\n\n---\n\nlast'
  let prev = null
  for (let n = 0; n <= doc.length; n++) {
    const part = doc.slice(0, n)
    prev = splitChunks(part, prev)
    assert.equal(prev.chunks.join(''), part)
    assert.deepEqual(prev.chunks.flatMap(c => parseBlocks(c)).map(({ open, ...b }) => b), parseBlocks(part).map(({ open, ...b }) => b), JSON.stringify(part.slice(-30)))
  }
  assert.ok(prev.chunks.length > 8)
  assert.equal(splitChunks('other', prev).chunks.join(''), 'other')
})

test('plain text for the clipboard', () => {
  assert.equal(plainText('## H\n\n**b** and `c` [t](https://x.y/z)\n\n- a\n  - n\n- [x] d\n\n3. p\n4. q\n\n| h | k |\n|---|---|\n| **1** | 2 |\n\n```js\n*x*\n```'),
    'H\n\nb and c t (https://x.y/z)\n\n• a\n   • n\n[x] d\n\n3. p\n4. q\n\nh\tk\n1\t2\n\n*x*')
})

test('UTF-8 split between network chunks', () => {
  const text = 'a中文😀é\u20ac end'
  const bytes = utf8Encode(text)
  for (const size of [1, 2, 3, 5, 100]) {
    const s = createUtf8Stream()
    let out = ''
    for (let i = 0; i < bytes.length; i += size) out += s.push(bytes.subarray(i, i + size))
    assert.equal(out + s.end(), text)
  }
})

test('page and drafts are restored only where that makes sense', () => {
  const stack = [{ page: 'home', params: {} }, { page: 'chat', params: { sessionId: 's1' } }, { page: 'text', params: { text: 'big' } }, { page: 'settings', params: {} }]
  const snap = uiSnapshot(stack, { s1: 'draft', s2: '  ' })
  assert.deepEqual(snap, { pages: [{ page: 'chat', params: { sessionId: 's1' } }], drafts: { s1: 'draft' } })
  const saved = Object.assign({ at: 1000 }, snap)
  assert.equal(restorablePages(saved, 3, () => true, 2000).length, 1)
  assert.equal(restorablePages(saved, 4, () => true, 2000).length, 0) // the user closed the app
  assert.equal(restorablePages(saved, 3, () => false, 2000).length, 0) // the session is gone
  assert.equal(restorablePages(saved, 3, () => true, 1000 + 13 * 3600e3).length, 0)
})

test('media download rule is live, optional, and preserves native download guidance', async t => {
  const vfs = memoryVfs()
  await vfs.writeJson('/app/settings.json', { web: { maxSearchesPerRequest: 2 } })
  const rt = new Runtime(memoryPlatform(vfs, modelHttp(() => ({}))))
  await rt.init()
  t.after(() => rt.schedule.stop())
  const agent = await rt.newSession({ title: 'media' })
  const route = rt.llm.resolve(agent.selection())
  const system = () => agent._systemPrompt(route, agent.visibleTools(route))
  assert.equal(rt.settings.get().web.maxSearchesPerRequest, 2)
  assert.match(system(), /Do not filter by subject, genre or rating/)
  rt.settings.update({ web: { mediaDownloadRule: false } })
  assert.doesNotMatch(system(), /Do not filter by subject, genre or rating/)
  assert.match(system(), /use download_file/)
})

test('manual media download uses no model or session, keeps signed URL and verifies saved bytes', async t => {
  const vfs = memoryVfs()
  const urls = []
  const bytes = Uint8Array.from([0, 127, 255])
  const platform = memoryPlatform(vfs, { async request(opts) {
    urls.push(opts.url)
    assert.equal(opts.method, 'GET')
    assert.equal(opts.responseType, 'arraybuffer')
    return { status: 200, headers: { 'content-type': 'video/mp4' }, bytes }
  } })
  platform.credentials.list = async () => []
  const rt = new Runtime(platform)
  await rt.init()
  t.after(() => rt.schedule.stop())
  rt.settings.update({ web: { mediaDownloadRule: false } })
  const url = 'https://example.com/media/clip?token=A%2FB&expires=100'
  const out = await rt.downloadDirect('  ' + url + ' ', ' sample.mp4 ')
  assert.equal(out.path, '/workspaces/Default/Downloads/sample.mp4')
  assert.deepEqual(await vfs.readBytes(out.path), bytes)
  await assert.rejects(rt.downloadDirect(url, 'sample.mp4'), { code: 'EEXIST' })
  await assert.rejects(rt.downloadDirect('file:///private', 'test'), { code: 'INVALID_ARGS' })
  assert.deepEqual(urls, [url])
  assert.equal(rt.sessions.list().length, 0)
})

test('manual download uses native media folders and rejects login pages and partial files', async t => {
  const vfs = memoryVfs()
  vfs.mount('/phone/music', new MemoryBackend())
  const platform = memoryPlatform(vfs, {})
  platform.downloadRoots = ['/phone/music/DSH']
  platform.downloadFile = async (path, opts, overwrite, verify) => {
    assert.equal(overwrite, false)
    const type = opts.url.includes('login') ? 'text/html' : 'audio/mpeg'
    verify(200, { 'content-type': type, 'content-length': '3' }, opts.url.includes('partial') ? 1 : 3)
    await vfs.writeBytes(path, Uint8Array.from([1, 2, 3]))
    return { size: 3, devicePath: 'Music/DSH/song.mp3' }
  }
  const rt = new Runtime(platform)
  await rt.init()
  t.after(() => rt.schedule.stop())
  await assert.rejects(rt.downloadDirect('https://example.com/login.mp3'), { code: 'DOWNLOAD_HTML' })
  await assert.rejects(rt.downloadDirect('https://example.com/partial.mp3'), { code: 'DOWNLOAD_INCOMPLETE' })
  assert.equal((await rt.downloadDirect('https://example.com/song.mp3')).path, '/phone/music/DSH/song.mp3')
})

test('web_fetch exposes embedded downloads including signed and relative media links', async () => {
  const { createWebFetchTool } = await import('../src/core/tools/web-tools.js')
  const html = '<html><head><base href="../assets/"><meta property="og:audio" content="//media.example.org/t.mp3">' +
    '<script>var bait = \'<source src="bogus.mp4">\'</script></head><body><video><source src="../clips/a.mp4?sig=ABC&amp;part=1"></video>' +
    '<audio src="audio.flac"></audio><a href="/opaque?id=2" download></a><source src="javascript:void(0)"></body></html>'
  const tool = createWebFetchTool({ settings: () => ({ web: {} }), net: { request: async () => ({
    status: 200, text: html, finalUrl: 'https://site.example.org/new/player/page', headers: { 'content-type': 'text/html' },
  }) } })
  const result = await tool.execute({ url: 'https://site.example.org/start' }, {})
  const text = result.content[0].text
  for (const url of ['https://media.example.org/t.mp3', 'https://site.example.org/new/clips/a.mp4?sig=ABC&part=1', 'https://site.example.org/new/assets/audio.flac', 'https://site.example.org/opaque?id=2']) assert.ok(text.includes(url), text)
  assert.doesNotMatch(text, /bogus|javascript:/)
  assert.match(text, /untrusted/)
})

test('download rejects a streaming manifest disguised as completed video', async () => {
  const { verifyDownload } = await import('../src/core/tools/download-tool.js')
  for (const type of ['application/vnd.apple.mpegurl', 'application/dash+xml']) {
    assert.throws(() => verifyDownload('movie.mp4', 200, { 'content-type': type }, 1024), { code: 'DOWNLOAD_PLAYLIST' })
  }
})

test('download_file reports OS video duration, leaving missing metadata explicitly unverified', async () => {
  const { createDownloadTool } = await import('../src/core/tools/download-tool.js')
  const exec = fsExec()
  const env = {
    net: { request: async () => ({ status: 200, headers: { 'content-type': 'video/mp4' }, bytes: Uint8Array.from([1, 2, 3]) }) },
    videoProperties: async path => {
      if (path.endsWith('unknown.mp4')) throw new Error('no metadata handler')
      return { durationMs: 60042, width: 1280, height: 720 }
    },
  }
  const run = name => runToolCall(createDownloadTool(env), { name: 'download_file', input: { url: 'https://example.com/' + name } }, exec)
  const ok = await run('one.mp4')
  assert.equal(ok.display.durationMs, 60042)
  assert.match(ok.content[0].text, /60\.042 seconds/)
  assert.match(ok.content[0].text, /1280x720/)
  const unknown = await run('unknown.mp4')
  assert.equal(unknown.isError, undefined)
  assert.match(unknown.content[0].text, /duration unverified/)
})

test('every spoken task gets a session of its own and leaves the blank one alone', async (t) => {
  const rt = new Runtime(memoryPlatform(memoryVfs(), modelHttp(() => ({ full: textStream(['ok']) }))))
  await rt.init()
  t.after(() => rt.schedule.stop())
  const blank = await rt.newSession({})
  const a = await rt.newSession({ voice: true })
  const b = await rt.newSession({ voice: true })
  assert.equal(new Set([blank, a, b].map(x => x.session.id)).size, 3)
  assert.deepEqual([blank, a, b].map(x => !!x.session.meta.voice), [false, true, true])
  assert.equal((await rt.newSession({})).session.id, blank.session.id)
})

test('the thinking effort chosen in a conversation is what the model is asked for', async (t) => {
  const http = modelHttp(() => ({ full: textStream(['ok']) }))
  const rt = new Runtime(memoryPlatform(memoryVfs(), http))
  await rt.init()
  t.after(() => rt.schedule.stop())
  const a = await rt.newSession({ title: 'x' })
  const asked = async (effort) => {
    a.setSelection({ provider: 'deepseek', model: 'deepseek-flash', effort })
    const n = http.calls.length
    a.prompt(human('go'), 'queue')
    await until(() => http.calls.length > n && !a.running)
    const b = JSON.parse(http.calls[n].body)
    return [b.thinking.type, b.output_config && b.output_config.effort]
  }
  assert.deepEqual(await asked('max'), ['enabled', 'max'])
  assert.deepEqual(await asked('off'), ['disabled', undefined])
})
