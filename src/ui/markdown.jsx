import { h, Component } from 'preact'
import { useRef } from 'preact/hooks'
import { parseBlocks, parseInline, splitChunks } from './markdown-parse.js'
import { Icon } from './icons.jsx'
import { t } from './i18n.js'

// Markdown → Preact vnodes (GFM subset: headings, emphasis, code, fences, lists,
// task lists, quotes, tables, links, images, rules). Builds DOM nodes directly,
// never innerHTML, so untrusted model output cannot inject markup and the
// Windows Runtime "unsafe dynamic content" filter never triggers.

function renderInline(nodes, ctx) {
  return nodes.map((n, k) => {
    switch (n.t) {
      case 'text': return n.v
      case 'code': return <code key={k} className="md-code">{n.v}</code>
      case 'strong': return <strong key={k}>{renderInline(n.children, ctx)}</strong>
      case 'em': return <em key={k}>{renderInline(n.children, ctx)}</em>
      case 'del': return <del key={k}>{renderInline(n.children, ctx)}</del>
      case 'br': return <br key={k} />
      case 'img': {
        const ok = /^(https?:|data:image\/)/i.test(n.src)
        return ok ? <img key={k} className="md-img" src={n.src} alt={n.alt} /> : <span key={k}>{n.alt}</span>
      }
      case 'link': {
        const href = n.href
        const safe = /^(https?:|mailto:)/i.test(href) || /^\/?[\w.@-]+(\/[\w.@ -]+)*(:\d+)?$/.test(href)
        if (!safe) return <span key={k}>{renderInline(n.children, ctx)}</span>
        return (
          <a key={k} className="md-link" href="#" onClick={(e) => { e.preventDefault(); if (ctx.onLink) ctx.onLink(href) }}>
            {renderInline(n.children, ctx)}
          </a>
        )
      }
      default: return null
    }
  })
}

function renderBlocks(blocks, ctx) {
  return blocks.map((b, k) => {
    switch (b.type) {
      case 'heading': {
        const Tag = 'h' + Math.min(6, b.level + 1)
        return <Tag key={k} className={'md-h md-h' + b.level}>{renderInline(parseInline(b.text), ctx)}</Tag>
      }
      case 'para': return b.tight ? <span key={k}>{renderInline(parseInline(b.text), ctx)}</span> : <p key={k}>{renderInline(parseInline(b.text), ctx)}</p>
      case 'hr': return <hr key={k} />
      case 'quote': return <blockquote key={k}>{renderBlocks(b.children, ctx)}</blockquote>
      case 'code': return <CodeBlock key={k} lang={b.lang} text={b.text} ctx={ctx} />
      case 'list': {
        const items = b.items.map((it, j) => (
          <li key={j} className={it.task !== null ? 'md-task' : ''}>
            {it.task !== null ? <span className={'md-check' + (it.task ? ' on' : '')}>{it.task ? '✓' : ''}</span> : null}
            {renderBlocks(it.children, ctx)}
          </li>
        ))
        return b.ordered ? <ol key={k} start={b.start > 1 ? b.start : undefined}>{items}</ol> : <ul key={k}>{items}</ul>
      }
      case 'table':
        return (
          <div key={k} className="md-table-wrap">
            <table className="md-table">
              <thead><tr>{b.head.map((c, j) => <th key={j} style={b.aligns[j] ? { textAlign: b.aligns[j] } : undefined}>{renderInline(parseInline(c), ctx)}</th>)}</tr></thead>
              <tbody>{b.rows.map((r, j) => <tr key={j}>{b.head.map((_, x) => <td key={x} style={b.aligns[x] ? { textAlign: b.aligns[x] } : undefined}>{renderInline(parseInline(r[x] || ''), ctx)}</td>)}</tr>)}</tbody>
            </table>
          </div>
        )
      default: return null
    }
  })
}

function CodeBlock({ lang, text, ctx }) {
  return (
    <div className="md-pre">
      <div className="md-pre-bar">
        <span>{lang || 'text'}</span>
        {ctx.onCopy ? <button className="md-pre-copy" onClick={() => ctx.onCopy(text)}><Icon name="copy" size={14} />{t('copy')}</button> : null}
      </div>
      <pre><code>{text}</code></pre>
    </div>
  )
}

/** Draws once and again only when `stamp` changes. */
export class Frozen extends Component {
  shouldComponentUpdate(next) { return next.stamp !== this.props.stamp }
  render() { return this.props.draw() }
}

let cache = []
function parsed(src) {
  for (const c of cache) if (c.src === src) return c.blocks
  const blocks = parseBlocks(src)
  cache.push({ src, blocks })
  if (cache.length > 60) cache.shift()
  return blocks
}
export function clearMarkdownCache() { cache = [] }

export function Markdown({ text, onLink, onCopy, className }) {
  return <div className={'md ' + (className || '')}>{renderBlocks(parsed(String(text || '')), { onLink, onCopy })}</div>
}

const LIVE_PIECES = 12

/**
 * A reply that is still growing: finished pieces stay as they are, the last one
 * is redrawn. While the page follows the end of the text, pieces far above the
 * screen give way to an empty box of the same height, so a refresh costs the
 * same after ten pages as after one; `follow` false (the user scrolls back)
 * brings them back.
 */
export function StreamingMarkdown({ text, onLink, onCopy, follow }) {
  const split = useRef(null)
  const box = useRef(null)
  const win = useRef({ from: 0, height: 0 })
  const ctx = { onLink, onCopy }
  split.current = splitChunks(text, split.current)
  const chunks = split.current.chunks
  const w = win.current
  if (!follow) { w.from = 0; w.height = 0 } else if (chunks.length - w.from > LIVE_PIECES * 2 && box.current) {
    // only what is already on the page has a known height; text that came in bulk goes next time
    const drawn = box.current.querySelectorAll('.md-chunk')
    const cut = Math.min(chunks.length - LIVE_PIECES - w.from, drawn.length - 1)
    if (cut > 0) {
      w.height += drawn[cut].offsetTop - drawn[0].offsetTop
      w.from += cut
    }
  }
  return (
    <div className="md" ref={box}>
      {w.from ? <div key="above" style={{ height: w.height + 'px' }} /> : null}
      {chunks.slice(w.from).map((c, k) => <Frozen key={w.from + k} stamp={c} draw={() => <div className="md-chunk">{renderBlocks(parseBlocks(c), ctx)}</div>} />)}
    </div>
  )
}

export { parseBlocks, parseInline }
