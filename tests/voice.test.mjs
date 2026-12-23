import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { afterWake, tidy, isNeverMind, append, speller, WakeWatcher } from '../src/core/voice.js'

test('the wake word is found however it was written, but only at the start', () => {
  assert.equal(afterWake('大肥鱼帮我查一下明天的天气'), '帮我查一下明天的天气')
  assert.equal(afterWake('大肥鱼，停止'), '停止')
  assert.equal(afterWake('嗯大飞鱼 用 PYTHON写'), '用 PYTHON写')
  assert.equal(afterWake('大肥鱼'), '')
  for (const s of ['他买了一条大鱼', '这架大飞机真漂亮', '大肺炎疫苗的费用是多少', '大费虚里什么都没有', '今天的会议大概几点结束', '昨天晚上我们吃了大肥鱼', '', null]) assert.equal(afterWake(s), null, String(s))
})

test('a sentence is tidied for the agent', () => {
  assert.equal(tidy('，嗯那个帮我  看看'), '帮我 看看')
  assert.equal(tidy('嗯'), '嗯')
  assert.equal(append('', '你好'), '你好')
  assert.equal(append('请看 README', '然后总结'), '请看 README 然后总结')
  assert.equal(append('先运行测试，', '再提交'), '先运行测试，再提交')
  assert.ok(isNeverMind('算了吧') && isNeverMind('取消'))
  assert.ok(!isNeverMind('取消明天的会议'))
})

test('names are written as the word list has them', () => {
  const spell = speller(fs.readFileSync(new URL('../voice/words.txt', import.meta.url), 'utf8'))
  assert.equal(spell('用 CLAUDE CODE检查 GIT HUB上的代码'), '用 Claude Code 检查 GitHub 上的代码')
  assert.equal(spell('搜索 I PHONE最新的消息'), '搜索 iPhone 最新的消息')
  assert.equal(spell('PUSHING THE APPLE'), 'PUSHING THE APPLE')
  assert.equal(spell('把文件转成 PDF'), '把文件转成 PDF')
  assert.equal(spell('帮我查一下明天的天气'), '帮我查一下明天的天气')
})

function run(steps) {
  const w = new WakeWatcher({ patience: 8000 })
  const out = []
  let heard = 0, said = '', now = 0
  w.tick({ phase: 'quiet', partial: '', heard, said }, now)
  for (const [ms, kind, text] of steps) {
    now += ms
    if (kind === 'said') { heard++; said = text }
    const e = w.tick({ phase: kind === 'partial' ? 'speech' : 'quiet', partial: kind === 'partial' ? text : '', heard, said }, now)
    if (e) out.push(e.type + ':' + (e.why || e.text))
  }
  return out
}

test('a command in the same breath', () => {
  assert.deepEqual(run([[500, 'partial', '大肥'], [300, 'partial', '大肥鱼'], [300, 'partial', '大肥鱼帮我'], [300, 'partial', '大肥鱼帮我'], [900, 'said', '大肥鱼帮我查天气']]),
    ['wake:', 'text:帮我', 'command:帮我查天气'])
})

test('the wake word alone, then the command', () => {
  assert.deepEqual(run([[300, 'partial', '大肥鱼'], [900, 'said', '大肥鱼'], [1000, 'quiet'], [1000, 'partial', '运行'], [900, 'said', '运行一下测试']]),
    ['wake:', 'text:运行', 'command:运行一下测试'])
  // found only when the sentence is complete
  assert.deepEqual(run([[300, 'partial', '大肥'], [900, 'said', '大肥鱼'], [900, 'said', '运行一下测试']]), ['wake:', 'command:运行一下测试'])
})

test('the wake word alone and nothing after it', () => {
  assert.deepEqual(run([[300, 'said', '大肥鱼'], [7000, 'quiet'], [1500, 'quiet'], [500, 'said', '别的话']]), ['wake:', 'cancel:nothing'])
  // someone still speaking when the time is up is heard out
  assert.deepEqual(run([[300, 'said', '大肥鱼'], [7900, 'partial', '新建'], [2000, 'partial', '新建一个'], [900, 'said', '新建一个会话']]), ['wake:', 'text:新建', 'text:新建一个', 'command:新建一个会话'])
})

test('other talk does nothing, a mistake and "never mind" end it', () => {
  assert.deepEqual(run([[300, 'partial', '今天'], [900, 'said', '今天天气不错'], [300, 'said', '']]), [])
  assert.deepEqual(run([[300, 'partial', '大飞鱼'], [900, 'said', '搭飞机去北京']]), ['wake:', 'cancel:mistake'])
  assert.deepEqual(run([[300, 'said', '大肥鱼'], [900, 'said', '算了']]), ['wake:', 'cancel:asked'])
  assert.deepEqual(run([[300, 'said', '大肥鱼'], [900, 'said', '大肥鱼'], [900, 'said', '看看文件']]), ['wake:', 'command:看看文件'])
})
