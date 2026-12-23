// 语音测试：按住说话，松手后显示两个模型各自的识别结果和耗时。
// 录音只在内存里，交给 Voice.dll 识别，不保存也不联网。
(function () {
  'use strict'
  const $ = id => document.getElementById(id)
  const NAMES = { 'zh-en': '中英双语', zh: '纯中文' }
  // 950 上实测：单线程最快，多线程的同步开销比省下的时间还多；小核跟不上说话
  const DEFAULTS = { threads: '1@big', method: 'greedy_search' }
  const PROMPTS = [
    '打开电脑上的项目，把今天的代码提交一下',
    '帮我查一下明天北京的天气',
    '把这个文件夹里的照片按日期整理好',
    '运行一下测试，看看有没有报错',
    '新建一个会话，帮我写一份周报',
    '停止当前任务',
    '用 Python 写一个脚本，下载这个链接'
  ]
  const Win = window.Windows
  const local = Win.Storage.ApplicationData.current.localFolder
  const sleep = ms => new Promise(r => setTimeout(r, ms))
  const secs = ms => (ms / 1000).toFixed(1) + ' 秒'

  // ---------------------------------------------------------------- 状态行
  function status(text, bad) {
    $('status').textContent = text
    $('status').className = bad ? 'error' : ''
  }
  function describe(e) {
    const code = e && e.number ? ' (0x' + (e.number >>> 0).toString(16) + ')' : ''
    return String((e && (e.message || e.description)) || e).trim() + code
  }
  function memory() {
    return Math.round(Win.System.MemoryManager.appMemoryUsage / 1048576)
  }
  const save = (name, data) => local
    .createFileAsync(name, Win.Storage.CreationCollisionOption.replaceExisting)
    .then(f => Win.Storage.FileIO.writeTextAsync(f, JSON.stringify(data, null, 1)))
  function fail(where, e) {
    const text = where + '：' + describe(e)
    status(text, true)
    save('error.json', { where, error: describe(e), stack: String((e && e.stack) || '') }).then(null, () => {})
  }

  // ---------------------------------------------------------------- 引擎
  let engine, live = 'zh-en', number = 0
  const state = () => JSON.parse(engine.send('state', ''))
  const send = (command, ...args) => engine.send(command, args.join('\n'))

  // 模型在安装包里；调试时可以先复制到 LocalState，之后装不带模型的小包，省下传输时间
  let models = null
  async function modelRoot() {
    const app = Win.ApplicationModel.Package.current.installedLocation
    if (!models) models = (await app.tryGetItemAsync('models')) || (await local.getFolderAsync('models'))
    return models.path
  }
  async function keepModels() {
    const from = await Win.ApplicationModel.Package.current.installedLocation.getFolderAsync('models')
    const O = Win.Storage.CreationCollisionOption, to = await local.createFolderAsync('models', O.openIfExists)
    for (const name of Object.keys(NAMES)) {
      const files = await (await from.getFolderAsync(name)).getFilesAsync(), dir = await to.createFolderAsync(name, O.openIfExists)
      for (let i = 0; i < files.length; i++) await files[i].copyAsync(dir, files[i].name, Win.Storage.NameCollisionOption.replaceExisting)
    }
  }

  async function load(name, threads, method) {
    send('load', name, (await modelRoot()) + '\\' + name, threads, method)
    const s = await idle()
    if (s.error) throw new Error(s.error)
    return s.loaded[name]
  }
  async function idle(onTick) {
    for (;;) {
      const s = state()
      if (!s.busy) return s
      if (onTick) onTick(s)
      await sleep(60)
    }
  }
  /** 发出会产生结果的命令，等到对应编号的结果。 */
  async function result(command, ...args) {
    const id = String(++number)
    send(command, id, ...args)
    const s = await idle()
    if (s.error) throw new Error(s.error)
    if (!s.result || s.result.id !== id) throw new Error('没有得到识别结果')
    return s.result
  }

  // ---------------------------------------------------------------- 录音
  let capture = null, opening = null, take = null
  function openMic() {
    if (capture) return Promise.resolve()
    if (opening) return opening
    const C = Win.Media.Capture
    const settings = new C.MediaCaptureInitializationSettings()
    settings.streamingCaptureMode = C.StreamingCaptureMode.audio
    settings.mediaCategory = C.MediaCategory.speech
    const c = new C.MediaCapture()
    opening = c.initializeAsync(settings).then(() => {
      capture = c
      opening = null
      c.addEventListener('failed', e => { closeMic(); fail('录音中断', new Error(e.message)) })
    }, (e) => {
      opening = null
      c.close()
      throw e
    })
    return opening
  }
  function closeMic() {
    if (capture) capture.close()
    capture = null
  }
  function wav() {
    const P = Win.Media.MediaProperties
    const p = P.MediaEncodingProfile.createWav(P.AudioEncodingQuality.low)
    p.audio = P.AudioEncodingProperties.createPcm(16000, 1, 16)
    return p
  }

  /** 把录音流里新增的部分交给引擎。 */
  async function pump(t) {
    const size = t.stream.size
    if (size - t.fed < 1024) return
    const reader = new Win.Storage.Streams.DataReader(t.stream.getInputStreamAt(t.fed))
    const n = await reader.loadAsync(size - t.fed)
    const bytes = new Uint8Array(n)
    reader.readBytes(bytes)
    reader.close()
    engine.feed(bytes)
    t.fed += n
  }

  async function record(t) {
    try {
      if (!capture) {
        status('请允许使用麦克风')
        await openMic()
        if (t.released) return status('麦克风已准备好，按住说话')
      }
      t.stream = new Win.Storage.Streams.InMemoryRandomAccessStream()
      t.fed = 0
      send('begin', t.model)
      await capture.startRecordToStreamAsync(wav(), t.stream)
      t.started = Date.now()
      t.view = addTake()
      $('talk').textContent = '正在听，松手结束'
      status('从按下到开始录音 ' + secs(t.started - t.pressed))
      while (!t.released) {
        await sleep(120)
        await pump(t)
        t.view.live(state().partial)
      }
      // 手指往往比最后一个字先离开
      await sleep(150)
      await capture.stopRecordAsync()
      if (t.released - t.started < 400) {
        t.view.remove()
        return status('说话时间太短，请按住再说')
      }
      $('talk').textContent = '正在识别…'
      if (state().error) { // 录音时读到的文件头不完整：用完整的录音从头识别
        send('begin', t.model)
        t.fed = 0
      }
      await pump(t)
      const first = await result('end')
      t.view.add(first, Date.now() - t.released)
      const other = t.model === 'zh' ? 'zh-en' : 'zh'
      t.view.add(await result('again', other))
      status('内存 ' + memory() + ' MB')
    } catch (e) {
      if (t.view) t.view.remove()
      closeMic()
      const denied = e && (e.number >>> 0) === 0x80070005
      if (denied) status('没有麦克风权限。请到 设置 > 隐私 > 麦克风 里允许“语音测试”', true)
      else fail('录音失败', e)
    } finally {
      if (t.stream) t.stream.close()
      take = null
      ready(true)
    }
  }

  // ---------------------------------------------------------------- 界面
  function el(parent, tag, text, cls) {
    const e = document.createElement(tag)
    if (text) e.textContent = text
    if (cls) e.className = cls
    parent.appendChild(e)
    return e
  }
  function addTake(title) {
    const box = document.createElement('section')
    box.className = 'take'
    $('log').insertBefore(box, $('read').nextSibling)
    $('log').scrollTop = 0
    if (title) el(box, 'small', title)
    let partial = title ? null : el(box, 'p', '…', 'live')
    return {
      live(text) { if (partial && text) partial.textContent = text },
      add(r, wait) {
        if (partial) box.removeChild(partial)
        partial = null
        el(box, 'p', r.text || '（没有听出内容）', r.text ? '' : 'bad')
        const perSecond = r.seconds ? (r.work / 1000 / r.seconds).toFixed(2) : '–'
        el(box, 'small', NAMES[r.model] + '：' +
          (wait === undefined ? '整段识别用 ' + secs(r.work) : '松手后 ' + secs(wait) + '出字') +
          '，录音 ' + secs(r.seconds * 1000) + '，每秒录音计算 ' + perSecond + ' 秒')
      },
      remove() { if (box.parentNode) box.parentNode.removeChild(box) }
    }
  }
  function ready(on) {
    $('talk').disabled = $('bench').disabled = !on
    $('talk').textContent = '按住说话'
    $('talk').className = ''
  }
  function choose(name) {
    live = name
    // Edge 15 的 NodeList 不能直接遍历
    Array.from(document.querySelectorAll('#models button')).forEach(b => b.setAttribute('aria-checked', String(b.getAttribute('data-model') === name)))
  }
  let prompt = 0
  const showPrompt = () => { $('prompt').textContent = PROMPTS[prompt++ % PROMPTS.length] }

  function release() {
    if (take && !take.released) take.released = Date.now()
  }
  function wire() {
    const talk = $('talk')
    talk.addEventListener('pointerdown', (e) => {
      if (take || talk.disabled) return
      talk.setPointerCapture(e.pointerId)
      talk.className = 'on'
      take = { model: live, pressed: Date.now(), released: 0 }
      record(take)
    })
    talk.addEventListener('pointerup', release)
    talk.addEventListener('pointercancel', release)
    talk.addEventListener('lostpointercapture', release)
    document.addEventListener('contextmenu', e => e.preventDefault())
    $('models').addEventListener('click', (e) => {
      const name = e.target.getAttribute('data-model')
      if (name && !take) choose(name)
    })
    $('next').addEventListener('click', showPrompt)
    $('bench').addEventListener('click', () => {
      ready(false)
      bench({ id: 'button-' + Date.now(), runs: [Object.assign({ model: 'zh-en' }, DEFAULTS), Object.assign({ model: 'zh' }, DEFAULTS)] }, true)
        .then(() => ready(true), (e) => { fail('测试失败', e); ready(true) })
    })
    // 切到别的应用时松开麦克风，回来后再按会重新打开
    Win.UI.WebUI.WebUIApplication.addEventListener('suspending', () => { release(); closeMic() })
  }

  // ---------------------------------------------------------------- 自带录音测试
  // 电脑可以往 LocalState 放一个文件来指定要测的配置，结果写回 bench-result.json。设备门户传来的
  // 文件应用读不了内容（权限不对），所以配置写在文件名里：
  //   bench~编号~k 或 n（是否复制模型）~模型.线程数.g 或 b（解码方法）+…~录音文件+…（可为空）
  async function plannedBench() {
    const names = await local.getFilesAsync()
    for (let i = 0; i < names.length; i++) {
      const p = names[i].name.split('~')
      if (p[0] !== 'bench' || p.length !== 5) continue
      const done = await readJson('bench-result.json')
      if (done && done.id === p[1]) continue
      return {
        id: p[1],
        keepModels: p[2] === 'k',
        runs: p[3].split('+').map((r) => { const v = r.split('.'); return { model: v[0], threads: v[1], method: v[2] === 'b' ? 'modified_beam_search' : 'greedy_search' } }),
        only: p[4] ? p[4].split('+') : null
      }
    }
    return null
  }
  async function bench(plan, show) {
    const wavs = JSON.parse(await Win.Storage.FileIO.readTextAsync(await Win.Storage.StorageFile.getFileFromApplicationUriAsync(new Win.Foundation.Uri('ms-appx:///wavs/list.json'))))
    const root = Win.ApplicationModel.Package.current.installedLocation.path
    const request = new Win.System.Display.DisplayRequest()
    const report = { id: plan.id, complete: false, cores: state().cores, before: memory(), limit: Math.round(Win.System.MemoryManager.appMemoryUsageLimit / 1048576), runs: [] }
    request.requestActive()
    try {
      if (plan.keepModels) await keepModels()
      for (const run of plan.runs) {
        const r = Object.assign({ load: 0, peak: 0, items: [] }, run)
        report.runs.push(r)
        r.load = await load(run.model, run.threads, run.method)
        for (const w of wavs) {
          if (plan.only && plan.only.indexOf(w.file) < 0) continue
          status('正在测试 ' + NAMES[run.model] + '，' + run.threads + ' 线程：' + w.file)
          const one = await result('file', run.model, root + '\\wavs\\' + w.file)
          r.peak = Math.max(r.peak, memory())
          r.items.push({ file: w.file, text: one.text, seconds: one.seconds, work: one.work })
          if (show) addTake(w.text ? '原文：' + w.text : w.file).add(one)
        }
        await save('bench-result.json', report)
      }
      report.complete = true
      status('测试完成，内存 ' + memory() + ' MB')
    } catch (e) {
      report.error = describe(e)
      throw e
    } finally {
      request.requestRelease()
      await save('bench-result.json', report)
    }
  }
  const readJson = name => local.getFileAsync(name).then(f => Win.Storage.FileIO.readTextAsync(f)).then(JSON.parse).then(null, () => null)

  // ---------------------------------------------------------------- 启动
  async function main() {
    choose(live)
    showPrompt()
    wire()
    engine = new Voice.Engine()
    // 安装包自带模型时，删掉调试时留下的副本
    if (await Win.ApplicationModel.Package.current.installedLocation.tryGetItemAsync('models')) {
      const copy = await local.tryGetItemAsync('models')
      if (copy) await copy.deleteAsync().then(null, () => {})
    }
    const plan = await plannedBench()
    if (plan) await bench(plan)
    const t = Date.now()
    await load('zh-en', DEFAULTS.threads, DEFAULTS.method)
    await load('zh', DEFAULTS.threads, DEFAULTS.method)
    const loaded = '两个模型已加载，用了 ' + secs(Date.now() - t) + '，内存 ' + memory() + ' MB'
    status(loaded)
    ready(true)
    await save('started.json', { loaded, at: new Date().toISOString() })
  }
  window.addEventListener('error', e => fail('程序出错', e.error || new Error(e.message)))
  main().then(null, e => fail('启动失败', e))
})()
