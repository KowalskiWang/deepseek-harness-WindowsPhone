// 通过 Wi‑Fi（设备门户）安装或测试语音测试应用。手机要亮屏，和电脑在同一网络。
//   node voice/app/deploy.mjs <手机地址> install <文件.appx>
//   node voice/app/deploy.mjs <手机地址> launch
//   node voice/app/deploy.mjs <手机地址> bench [模型:线程数[:beam] …] [--only 文件,文件]
//   node voice/app/deploy.mjs <手机地址> status      读启动状态和错误（不含你的录音或识别文字）
import fs from 'node:fs'
import { Wdp } from '../../scripts/wdp.mjs'

const [device, command, ...args] = process.argv.slice(2)
const wdp = new Wdp(device)
const os = await wdp.connect()
if (os.OsEdition !== 'MobileCoreProd' || !/armfre/i.test(os.OsVersion)) throw new Error('不是 Windows 10 Mobile ARM 手机')
const sleep = ms => new Promise(r => setTimeout(r, ms))
const find = async () => (await wdp.packages()).find(p => p.PackageFullName.startsWith('VoiceTest.Lumia_'))
const read = async (pkg, name) => {
  const b = await wdp.getFile(pkg, 'LocalState', name).catch(() => null)
  try { return JSON.parse(b.toString('utf8').replace(/^\uFEFF/, '')) } catch (e) { return null }
}
const need = async () => { const p = await find(); if (!p) throw new Error('手机上还没有语音测试应用'); return p }

if (command === 'install') {
  const t = Date.now()
  let sent = 0
  await wdp.install(args[0], { onTick: () => { sent = sent || Date.now() } })
  console.log('已安装', (await need()).PackageFullName, `传输 ${(((sent || Date.now()) - t) / 1000).toFixed(0)} 秒，共 ${((Date.now() - t) / 1000).toFixed(0)} 秒`)
} else if (command === 'launch') {
  await wdp.launch(await need())
  console.log('已启动')
} else if (command === 'status') {
  const pkg = await need()
  console.log(pkg.PackageFullName, '进程', (await wdp.running(pkg)).map(p => `${p.ImageName} ${Math.round(p.PrivateWorkingSet / 1048576)} MB`).join(', ') || '未运行')
  for (const f of ['started.json', 'error.json']) console.log(f, JSON.stringify(await read(pkg, f)))
} else if (command === 'bench') {
  const k = args.indexOf('--keep-models') // 把模型复制到 LocalState，之后可以装 --models= 的小包
  if (k >= 0) args.splice(k, 1)
  const i = args.indexOf('--only')
  const only = i < 0 ? '' : args.splice(i, 2)[1].replace(/,/g, '+')
  const id = 'pc-' + Date.now()
  const runs = args.map((a) => { const [model, threads, method] = a.split(':'); return [model, threads, method === 'beam' ? 'b' : 'g'].join('.') })
  const pkg = await need()
  await wdp.stop(pkg)
  await wdp.deleteFile(pkg, 'LocalState', 'error.json').catch(() => {})
  // 应用读不了设备门户传来的文件内容，配置写在文件名里（格式见 app.js）
  for (const f of (await wdp.listFiles(pkg, 'LocalState')) || []) if (/^bench[~.]/.test(f.name)) await wdp.deleteFile(pkg, 'LocalState', f.name)
  const name = ['bench', id, k >= 0 ? 'k' : 'n', runs.join('+'), only].join('~')
  if (name.length > 160) throw new Error('一次测的配置太多，文件名超过手机的路径长度上限，请分几次测')
  await wdp.putFile(pkg, 'LocalState', name, '1')
  await wdp.launch(pkg)
  for (const until = Date.now() + 240000; Date.now() < until;) {
    await sleep(2000)
    const r = await read(pkg, 'bench-result.json')
    if (r && r.id === id && (r.complete || r.error)) {
      fs.mkdirSync('dist/voice', { recursive: true })
      fs.writeFileSync('dist/voice/bench-result.json', JSON.stringify(r, null, 1))
      console.log(`核心（编号:性能等级）${r.cores}，启动时 ${r.before} MB，上限 ${r.limit} MB${r.error ? '，出错：' + r.error : ''}`)
      for (const x of r.runs) {
        const s = x.items.reduce((a, b) => a + b.seconds, 0), w = x.items.reduce((a, b) => a + b.work, 0) / 1000
        console.log(`\n${x.model} ${x.threads} 线程 ${x.method}：加载 ${(x.load / 1000).toFixed(1)} 秒，内存峰值 ${x.peak} MB，${s.toFixed(1)} 秒录音算了 ${w.toFixed(1)} 秒，实时率 ${(w / s).toFixed(2)}`)
        for (const o of x.items) console.log(`  ${o.file} ${(o.work / 1000).toFixed(2)}/${o.seconds.toFixed(1)}s ${o.text}`)
      }
      process.exit(r.error ? 1 : 0)
    }
    const e = await read(pkg, 'error.json')
    if (e) { console.log('应用报错', JSON.stringify(e)); process.exit(1) }
  }
  throw new Error('等了 4 分钟没有结果')
} else {
  throw new Error('用法见文件开头')
}
