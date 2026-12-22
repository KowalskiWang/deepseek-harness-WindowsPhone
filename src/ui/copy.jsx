// Copying on a touch screen: press and hold a message for its menu, or open
// "select text" to pick paragraphs by tapping or any range with the system's own
// selection handles.
import { h } from 'preact'
import { useState, useRef, useEffect } from 'preact/hooks'
import { Icon } from './icons.jsx'
import { t } from './i18n.js'
import { ui, menu, navigate, toast } from './store.js'
import { Page, Button, copyText } from './components.jsx'
import { plainText, splitChunks } from './markdown-parse.js'
import { clip } from '../core/util.js'

const BLOCKS = /^(P|LI|H[1-6]|PRE|TABLE|BLOCKQUOTE)$/

/** The paragraph, list item, code block… under the finger, as text. */
export function blockTextAt(target, root) {
  let el = target
  while (el && el !== root && !(el.tagName && BLOCKS.test(el.tagName))) el = el.parentNode
  if (!el || el === root || !el.tagName) return ''
  return String(el.innerText || el.textContent || '').replace(/\u00a0/g, ' ').trim()
}

/** Put text into a session's input box (added below what is already there). */
export function compose(id, text) {
  ui.drafts = ui.drafts || {}
  const old = ui.drafts[id] || ''
  ui.drafts[id] = old.trim() ? old.replace(/\s+$/, '') + '\n' + text : text
  ui.emit('compose', id)
}

/**
 * The menu of a message. m: {text, markdown?, block?, title?, draftId?, editable?}
 * text is what "copy" copies; markdown its source when that differs.
 */
export async function messageMenu(m) {
  const plain = m.markdown !== undefined ? plainText(m.markdown) : m.text
  const block = m.block && m.block.length < plain.length ? m.block : ''
  const v = await menu(clip(plain.replace(/\s+/g, ' ').trim(), 60), [
    { label: t('copyAll'), icon: 'copy', value: 'all' },
    block ? { label: t('copyBlock'), hint: clip(block.replace(/\s+/g, ' '), 60), icon: 'copy', value: 'block' } : null,
    { label: t('selectText'), hint: t('selectTextHint'), icon: 'select', value: 'select' },
    m.markdown !== undefined && m.markdown.trim() !== plain.trim() ? { label: t('copyMd'), icon: 'code', value: 'md' } : null,
    m.draftId ? { label: t('quote'), icon: 'send', value: 'quote' } : null,
    m.draftId && m.editable ? { label: t('editAgain'), icon: 'refresh', value: 'again' } : null,
  ])
  if (v === 'all') copyText(plain)
  else if (v === 'block') copyText(block)
  else if (v === 'md') copyText(m.markdown)
  else if (v === 'select') navigate('select', { title: m.title, text: m.markdown !== undefined ? m.markdown : m.text, markdown: m.markdown !== undefined })
  else if (v === 'quote') compose(m.draftId, (block || clip(plain, 1500)).split('\n').map(l => '> ' + l).join('\n') + '\n\n')
  else if (v === 'again') compose(m.draftId, m.text)
}

/** Paragraphs a text is picked by; code blocks stay whole. */
export function paragraphs(text, markdown) {
  if (!markdown) {
    const parts = String(text || '').split(/\n\s*\n/).filter(p => p.trim())
    return parts.length > 1 ? parts : String(text || '').split('\n').filter(p => p.trim())
  }
  const out = []
  for (const c of splitChunks(text).chunks) {
    const p = plainText(c)
    if (!p.trim()) continue
    // list items and rows one by one, unless the piece is code
    if (/^ {0,3}(```|~~~)/.test(c)) out.push(p)
    else for (const line of p.split(/\n(?! )/)) if (line.trim()) out.push(line)
  }
  return out
}

export function SelectPage({ params }) {
  const [parts] = useState(() => paragraphs(params.text, params.markdown))
  const [picked, setPicked] = useState({})
  const [free, setFree] = useState(false)
  const area = useRef(null)
  const n = Object.keys(picked).length
  const all = parts.join('\n')
  useEffect(() => {
    const el = area.current
    if (free && el) el.style.height = Math.max(el.scrollHeight, 200) + 'px'
  }, [free])
  const toggle = (i) => { const p = Object.assign({}, picked); if (p[i]) delete p[i]; else p[i] = true; setPicked(p) }
  const pickAll = () => {
    if (free) { const el = area.current; if (el) { try { el.focus(); el.setSelectionRange(0, el.value.length) } catch (e) { /* no selection support */ } } return }
    if (n === parts.length) setPicked({})
    else setPicked(parts.reduce((o, _, i) => { o[i] = true; return o }, {}))
  }
  const copy = () => {
    if (!free) { if (n) copyText(parts.filter((_, i) => picked[i]).join('\n')); return }
    const el = area.current
    const text = el ? el.value.slice(el.selectionStart, el.selectionEnd) : ''
    if (text) copyText(text)
    else toast(t('selectFirst'), { ms: 2500 })
  }
  return (
    <Page title={params.title || t('selectText')} subtitle={free ? t('selectFreeHint') : t('selectTapHint')} actions={[
      <button key="m" className="icon-btn" onClick={() => setFree(!free)} aria-label={t(free ? 'selectByTap' : 'selectFree')}><Icon name={free ? 'list' : 'select'} size={20} /></button>,
    ]} appBar={(
      <div className="select-bar">
        <Button onClick={pickAll}>{!free && n === parts.length ? t('selectNone') : t('selectAll')}</Button>
        <Button kind="primary" icon="copy" disabled={!free && !n} onClick={copy}>{free ? t('copySelection') : n ? t('copyPicked', { n }) : t('copy')}</Button>
      </div>
    )}>
      {free
        ? <textarea ref={area} className="select-free" readOnly value={all} />
        : <div className="select-list">{parts.map((p, i) => <div key={i} className={'select-part' + (picked[i] ? ' on' : '')} onClick={() => toggle(i)}><span className="select-box">{picked[i] ? '✓' : ''}</span><span className="select-text">{p}</span></div>)}</div>}
    </Page>
  )
}
