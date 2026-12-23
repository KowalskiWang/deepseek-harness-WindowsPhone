// 打包语音测试应用（独立于 DSH Mobile）。先运行 voice/fetch.py 和 voice/build.sh arm。
//   VOICE_WORK=<build.sh 用的目录> node voice/app/build.mjs [修订号] [--models=zh]
// --models=：调试用，只放指定的模型；一个都不放时，应用用 LocalState 里已有的（见 deploy.mjs 的 --keep-models）。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { Resvg } from '@resvg/resvg-js'

process.chdir(fileURLToPath(new URL('../../', import.meta.url)))
const work = process.env.VOICE_WORK || path.join(process.env.TMPDIR || os.tmpdir(), 'dsh-voice')
const revision = Number(process.argv[2] || 1)
if (!Number.isInteger(revision) || revision < 1 || revision > 65535) throw new Error('修订号应为 1–65535')
// VOICE_PAGE：做系统能力试验时，用别的目录里的页面和清单代替 voice/app
const page = process.env.VOICE_PAGE || 'voice/app'
const out = 'dist/voice/app'
const only = process.argv.find(a => a.startsWith('--models='))
const wanted = only ? only.slice(9).split(',') : ['zh-en', 'zh']
const run = (exe, args) => execFileSync(exe, args, { stdio: ['ignore', 'ignore', 'inherit'] })

fs.rmSync(out, { recursive: true, force: true })
const files = []
const put = (name, data) => {
  fs.mkdirSync(path.dirname(out + '/' + name), { recursive: true })
  fs.writeFileSync(out + '/' + name, data)
  files.push(name)
}
const copy = (from, name) => put(name, fs.readFileSync(from))

put('AppxManifest.xml', fs.readFileSync(page + '/AppxManifest.xml', 'utf8').replace('__VERSION__', '0.1.0.' + revision))
for (const f of ['index.html', 'app.css', 'app.js']) copy(page + '/' + f, f)
copy(work + '/arm/Voice.dll', 'Voice.dll')
run('python3', ['voice/engine/metadata.py', out + '/Voice.winmd'])
files.push('Voice.winmd')

for (const [name, dir] of [['zh-en', 'model-zh-en-small'], ['zh', 'model-zh-14m']]) {
  if (!wanted.includes(name)) continue
  const from = 'voice/downloads/' + dir + '/'
  copy(from + 'tokens.txt', `models/${name}/tokens.txt`)
  for (const part of ['encoder', 'decoder', 'joiner'])
    for (const ext of ['param', 'bin']) copy(`${from}${part}_jit_trace-pnnx.ncnn.${ext}`, `models/${name}/${part}.${ext}`)
}
// 自带录音：模型附的真人录音，加上 voice/app/wavs 里的合成指令（ref.txt 是原文）
const list = []
for (const [file, from] of [['zh-0.wav', 'model-zh-14m/test_wavs/0.wav'], ['zh-1.wav', 'model-zh-14m/test_wavs/1.wav'], ['en-1.wav', 'model-zh-en-small/test_wavs/1.wav'], ['en-2.wav', 'model-zh-en-small/test_wavs/2.wav']]) {
  copy('voice/downloads/' + from, 'wavs/' + file)
  list.push({ file, text: '' })
}
for (const line of fs.readFileSync('voice/app/wavs/ref.txt', 'utf8').trim().split('\n')) {
  const [n, text] = line.split('|')
  copy(`voice/app/wavs/${n}.wav`, `wavs/say-${n}.wav`)
  list.push({ file: `say-${n}.wav`, text })
}
put('wavs/list.json', JSON.stringify(list))

const MIC = '<path fill="#fff" d="M22 7a5 5 0 0 0-5 5v9a5 5 0 0 0 10 0v-9a5 5 0 0 0-5-5zM12.500 20v1a9.500 9.500 0 0 0 8 9.400V34H16v3h12v-3h-4.500v-3.600a9.500 9.500 0 0 0 8-9.400v-1h-3v1a6.500 6.500 0 0 1-13 0v-1z"/>'
for (const [name, w, h, k] of [['Icon', 44, 44, 1], ['Tile', 150, 150, 0.5], ['StoreLogo', 50, 50, 0.9], ['Splash', 620, 300, 0.4]]) {
  const s = Math.min(w, h) * k
  const back = name === 'StoreLogo' ? `<rect width="${w}" height="${h}" fill="#4d6bfe"/>` : ''
  put(name + '.png', new Resvg(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">${back}<g transform="translate(${(w - s) / 2} ${(h - s) / 2}) scale(${s / 44})">${MIC}</g></svg>`).render().asPng())
}

const map = 'dist/voice/files.map', raw = 'dist/voice/unsigned.appx', pkg = `dist/voice/VoiceTest_0.1.0.${revision}_arm.appx`
fs.writeFileSync(map, '[Files]\n' + files.map(f => `"${path.resolve(out, f)}" "${f}"\n`).join(''))
for (const f of [raw, pkg]) fs.rmSync(f, { force: true })
run(process.env.APPX_UTIL || 'tools/bin/appx', ['-9', '-o', raw, '-c', 'signing/dsh-mobile.pfx', '-f', map])
run('osslsigncode', ['sign', '-pkcs12', 'signing/dsh-mobile.pfx', '-pass', '', '-in', raw, '-out', pkg])
run('osslsigncode', ['verify', '-CAfile', 'signing/dsh-mobile.cert.pem', '-in', pkg])
run('unzip', ['-t', pkg])
fs.rmSync(raw)
console.log(pkg, (fs.statSync(pkg).size / 1048576).toFixed(1) + ' MB', files.length + ' 个文件')
