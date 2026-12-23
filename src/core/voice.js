// Voice input: the wake word and what counts as a command. No platform code,
// so it runs in the tests; the microphone and the recogniser are in
// src/platform/voice.js, the pictures in src/ui/voice.jsx.

export const WAKE_WORD = '大肥鱼'

// The recogniser writes the wake word with any characters that sound like it
// (dà féi yú), so each place takes the characters it was seen to use, or could.
const WAKE = /[大打达搭答哒下他塔][肥飞非费废肺菲匪妃沸啡绯扉翡][鱼于与雨语余玉羽育遇欲宇愉娱渔域予]/
const LEAD = 3 // characters that may come before it ("嗯，", "喂")
const PUNCT = /^[\s,.!?，。！？、；;:：~～]+/
const FILLER = /^(?:[啊呀哎诶欸嗯呃额哦喔]|那个)+(?=.)/
const NEVER_MIND = /^(取消|算了|没事|没事了|不用了|没什么|别听了|退下)[吧啊了]?$/

/** What follows the wake word at the start of a sentence ('' when nothing does yet), or null without it. */
export function afterWake(text) {
  const s = String(text || '').replace(PUNCT, '')
  const m = WAKE.exec(s)
  if (!m || m.index > LEAD) return null
  return s.slice(m.index + m[0].length).replace(PUNCT, '')
}

/** The sentence as it is given to the agent. */
export function tidy(text) {
  return String(text || '').replace(PUNCT, '').replace(FILLER, '').replace(PUNCT, '').replace(/\s+/g, ' ').trim()
}

/**
 * The recogniser writes English in capitals, sometimes in pieces ("I PHONE").
 * Returns a function that writes the names in `words` (the text of voice/words.txt) as they are listed.
 */
export function speller(words) {
  const names = words.split('\n').map(w => w.trim()).filter(w => /^[A-Za-z ]+$/.test(w)).sort((a, b) => b.length - a.length)
    .map(name => ({ name, re: new RegExp('(^|[^A-Za-z])' + name.replace(/ /g, '').split('').join(' ?') + '(?![A-Za-z])', 'gi') }))
  return (text) => {
    if (!/[A-Za-z]/.test(text)) return text
    let s = text
    for (const n of names) s = s.replace(n.re, (m, before) => before + n.name)
    return s.replace(/([A-Za-z])([\u4e00-\u9fff])/g, '$1 $2').replace(/([\u4e00-\u9fff])([A-Za-z])/g, '$1 $2')
  }
}

/** Dictated words after what is already in an input box. */
export function append(before, text) {
  return before + (/[A-Za-z0-9,.!?:;)]$/.test(before) ? ' ' : '') + text
}

export const isNeverMind = text => NEVER_MIND.test(tidy(text))

/**
 * Follows the recogniser while it listens all the time. tick() takes its state
 * ({phase, partial, heard, said}, see voice/engine/component.cpp) and returns
 * what happened, if anything:
 *   {type: 'wake', text}      the wake word was said; text is what came after it so far
 *   {type: 'text', text}      more of the command
 *   {type: 'command', text}   the command is complete
 *   {type: 'cancel', why}     'asked', 'nothing' (no command followed), 'mistake' (it was not the wake word)
 * The command may follow in the same breath or, for `patience` ms, as a sentence of its own.
 */
export class WakeWatcher {
  constructor(opts) {
    this.patience = (opts && opts.patience) || 8000
    this.heard = null
    this.reset()
  }

  reset() {
    this.awake = false
    this.waitUntil = 0 // set while the wake word stood alone and the command is still to come
    this.text = ''
  }

  /** Whether something is going on that must not be interrupted. */
  busy() { return this.awake }

  tick(s, now) {
    if (this.heard === null) this.heard = s.heard
    if (s.heard !== this.heard) {
      this.heard = s.heard
      return this._sentence(s.said, now)
    }
    if (s.partial) {
      const rest = afterWake(s.partial)
      if (!this.awake) {
        if (rest === null) return null
        this.awake = true
        this.text = tidy(rest)
        return { type: 'wake', text: this.text }
      }
      const text = tidy(rest === null && this.waitUntil ? s.partial : rest)
      if (text && text !== this.text) { this.text = text; return { type: 'text', text } }
      return null
    }
    if (this.waitUntil && now > this.waitUntil && s.phase !== 'speech') return this._end({ type: 'cancel', why: 'nothing' })
    return null
  }

  _sentence(said, now) {
    const rest = afterWake(said)
    if (!this.awake && rest === null) return null
    if (this.awake && rest === null && !this.waitUntil) return this._end({ type: 'cancel', why: 'mistake' })
    const text = tidy(rest === null ? said : rest)
    if (isNeverMind(text)) return this._end({ type: 'cancel', why: 'asked' })
    if (text) return this._end({ type: 'command', text })
    // the wake word alone: the command comes next
    const first = !this.awake
    if (first || rest !== null) this.waitUntil = now + this.patience
    this.awake = true
    this.text = ''
    return first ? { type: 'wake', text: '' } : null
  }

  _end(event) { this.reset(); return event }
}
