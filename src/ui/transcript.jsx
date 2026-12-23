import { h } from 'preact'
import { useState } from 'preact/hooks'
import { Icon } from './icons.jsx'
import { Markdown, StreamingMarkdown, Frozen } from './markdown.jsx'
import { t } from './i18n.js'
import { Dots, Elapsed, Holdable, fmtTokens, copyText } from './components.jsx'
import { messageMenu, blockTextAt } from './copy.jsx'
import { timelineOf } from './timeline.js'
import { plainText } from './markdown-parse.js'
import { navigate } from './store.js'
import { formatClock, clip, safeJsonParse } from '../core/util.js'
import { CONTINUABLE } from '../core/llm/errors.js'

// ---------------------------------------------------------------- tool rows

const TOOL_ICON = {
  read: 'file', write: 'edit', edit: 'edit', apply_patch: 'edit', read_image: 'image', glob: 'search', grep: 'search',
  todo_write: 'list', exit_plan_mode: 'plan', ask_user_question: 'question', present: 'download', web_search: 'globe', web_fetch: 'globe', download_file: 'download',
  skill: 'sparkle', run_code: 'code', workflow: 'agent', subagent: 'agent', subagent_fork: 'agent', send_message: 'agent', list_agents: 'agent', wait_agent: 'clock',
  create_goal: 'goal', get_goal: 'goal', update_goal: 'goal', schedule_create: 'clock', schedule_edit: 'clock', schedule_list: 'clock', schedule_view: 'clock',
}

function argsOf(call) { return call.input || safeJsonParse(call.arguments || '{}', {}) || {} }
function base(p) { return String(p || '').split('/').pop() }

export function toolTitle(call, result) {
  const a = argsOf(call)
  const disp = (result && result.display) || {}
  switch (call.name) {
    case 'read': return { verb: t('tv_read'), target: base(a.file_path) + (disp.from ? ` (${disp.from}-${disp.to})` : '') }
    case 'write': return { verb: disp.created === false ? t('tv_overwrite') : t('tv_write'), target: base(a.file_path), stat: disp.added !== undefined ? `+${disp.added} −${disp.removed}` : '' }
    case 'edit': return { verb: t('tv_edit'), target: base(a.file_path), stat: disp.added !== undefined ? `+${disp.added} −${disp.removed}` : '' }
    case 'apply_patch': return { verb: t('tv_patch'), target: disp.files ? disp.files.length + t('tv_files') : '', stat: disp.added !== undefined ? `+${disp.added} −${disp.removed}` : '' }
    case 'read_image': return { verb: t('tv_image'), target: base(a.file_path) }
    case 'glob': return { verb: t('tv_glob'), target: a.pattern, stat: disp.count !== undefined ? String(disp.count) : '' }
    case 'grep': return { verb: t('tv_grep'), target: a.pattern, stat: disp.count !== undefined ? String(disp.count) : '' }
    case 'todo_write': return { verb: t('tv_todo'), target: (a.todos || []).length + t('tv_items') }
    case 'exit_plan_mode': return { verb: t('tv_plan'), target: clip(String(a.plan || '').split('\n')[0].replace(/^#\s*/, ''), 40) }
    case 'ask_user_question': return { verb: t('tv_ask'), target: (a.questions || []).length + t('tv_questions') }
    case 'present': return { verb: t('tv_present'), target: (a.files || []).map(f => base(f.path)).join(', ') }
    case 'web_search': return { verb: t('tv_search'), target: (a.queries || []).join(' · ') }
    case 'download_file': return { verb: t('tv_download'), target: base(disp.path || a.file_path || a.filename || a.url) }
    case 'web_fetch': return { verb: t('tv_fetch'), target: a.url }
    case 'skill': return { verb: t('tv_skill'), target: a.name }
    case 'run_code': return { verb: t('tv_code'), target: a.description || '' }
    case 'workflow': return { verb: t('tv_workflow'), target: (a.meta && a.meta.name) || '' }
    case 'subagent': case 'subagent_fork': return { verb: call.name === 'subagent_fork' ? t('tv_fork') : t('tv_subagent'), target: a.description || a.name }
    case 'send_message': return { verb: t('tv_message'), target: a.agent }
    case 'list_agents': return { verb: t('tv_agents'), target: '' }
    case 'wait_agent': return { verb: t('tv_wait'), target: '' }
    case 'create_goal': return { verb: t('tv_goal_create'), target: clip(a.objective || '', 40) }
    case 'get_goal': return { verb: t('tv_goal_get'), target: '' }
    case 'update_goal': return { verb: t('tv_goal_update'), target: a.action }
    case 'schedule_create': return { verb: t('tv_sched_create'), target: a.title }
    case 'schedule_edit': return { verb: t('tv_sched_edit'), target: a.action }
    case 'schedule_list': return { verb: t('tv_sched_list'), target: '' }
    case 'schedule_view': return { verb: t('tv_sched_view'), target: a.id }
    default:
      if (/^mcp__/.test(call.name)) { const parts = call.name.split('__'); return { verb: 'MCP · ' + parts[1], target: parts.slice(2).join('__') } }
      return { verb: t('toolCall'), target: call.name }
  }
}

export function DiffView({ diff, max = 160 }) {
  if (!diff) return null
  const lines = diff.split('\n')
  const shown = lines.slice(0, max)
  return (
    <div className="diff">
      {shown.map((l, i) => {
        const c = l.charAt(0)
        const cls = c === '+' ? 'diff-add' : c === '-' ? 'diff-del' : c === '@' ? 'diff-hunk' : ''
        return <div key={i} className={'diff-line ' + cls}>{l || ' '}</div>
      })}
      {lines.length > max ? <div className="diff-line diff-hunk">… {lines.length - max} more lines</div> : null}
    </div>
  )
}

function TodoList({ todos }) {
  return (
    <div className="todo-list">
      {(todos || []).map((td, i) => (
        <div key={i} className={'todo todo-' + td.status}>
          <span className="todo-box">{td.status === 'completed' ? '✓' : td.status === 'in_progress' ? '•' : ''}</span>
          <span>{td.content}</span>
        </div>
      ))}
    </div>
  )
}

function ToolRow({ part, live, h: handlers, detailLevel }) {
  const [open, setOpen] = useState(false)
  const { call, result } = part
  const title = toolTitle(call, result)
  const running = !result
  const disp = (result && result.display) || {}
  const failed = result && result.isError
  const outText = result ? (result.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n') : ''
  const argText = open ? JSON.stringify(argsOf(call), null, 1) : ''
  const showInline = disp.kind === 'todo' || (disp.kind === 'diff' && detailLevel !== 'compact')
  return (
    <div className={'tool-row' + (failed ? ' failed' : '') + (running ? ' running' : '')}>
      <div className="tool-head" onClick={() => setOpen(!open)}>
        <Icon name={TOOL_ICON[call.name] || (/^mcp__/.test(call.name) ? 'puzzle' : 'bolt')} size={16} />
        <span className="tool-verb">{title.verb}</span>
        <span className="tool-target">{title.target}</span>
        {title.stat ? <span className="tool-stat">{title.stat}</span> : null}
        <span className="tool-state">{running ? <Dots /> : failed ? <Icon name="close" size={14} /> : (result.durationMs >= 1000 ? formatClock(result.durationMs) : <Icon name="check" size={14} />)}</span>
      </div>
      {running && live && live.toolProgress && live.toolProgress.kind === 'workflow' ? (
        <div className="tool-sub">
          {live.toolProgress.phase ? <div>▸ {live.toolProgress.phase}</div> : null}
          {live.toolProgress.agents.slice(-8).map((ag, i) => <div key={i}>↳ {ag.label} {ag.status === 'running' ? '…' : ag.status === 'failed' ? '✗' : '✓'}</div>)}
          {live.toolProgress.logs.map((l, i) => <div key={'l' + i} className="muted">{l}</div>)}
        </div>
      ) : null}
      {running && live && live.toolProgress && live.toolProgress.kind === 'code' ? (
        <div className="tool-sub">{live.toolProgress.calls.map((c, i) => <div key={i}>↳ {c.name} {c.status === 'running' ? '…' : c.status === 'error' ? '✗' : '✓'}</div>)}</div>
      ) : null}
      {!open && showInline && disp.kind === 'todo' ? <TodoList todos={disp.todos} /> : null}
      {!open && showInline && disp.kind === 'diff' && disp.diff ? <DiffView diff={disp.diff} max={detailLevel === 'verbose' ? 400 : 24} /> : null}
      {!open && disp.kind === 'web-search' && disp.sources ? (
        <div className="tool-sources">{disp.sources.slice(0, 5).map((s, i) => <a key={i} href="#" className="md-link" onClick={(e) => { e.preventDefault(); handlers.onLink(s.url) }}>{clip(s.title, 40)}</a>)}</div>
      ) : null}
      {!open && disp.kind === 'subagent' ? (
        <div className="tool-sub"><a href="#" className="md-link" onClick={(e) => { e.preventDefault(); handlers.openSession(disp.sessionId) }}>{disp.name} →</a></div>
      ) : null}
      {disp.kind === 'download' && !failed ? <div className="deliverable" onClick={() => handlers.openFile(disp.path)}><Icon name="file" size={16} /><span>{base(disp.path)}</span><span className="muted">{Math.round(disp.size / 1024)} KB · {t('openFile')}</span></div> : null}
      {!open && disp.kind === 'present' ? (
        <div className="deliverables">{disp.files.map((f, i) => <div key={i} className="deliverable" onClick={() => handlers.openFile(f.path)}><Icon name="file" size={16} /><span>{base(f.path)}</span><span className="muted">{f.description}</span></div>)}</div>
      ) : null}
      {open ? (
        <div className="tool-detail">
          <div className="tool-detail-label">{t('input')}</div>
          <Holdable onHold={() => messageMenu({ text: argText, title: title.verb })}><pre className="tool-pre">{clip(argText, 6000)}</pre></Holdable>
          {result ? <div className="tool-detail-label">{t('output')}{result.durationMs >= 1000 ? ' · ' + formatClock(result.durationMs) : ''}</div> : null}
          {disp.kind === 'diff' && disp.diff ? <DiffView diff={disp.diff} max={600} /> : null}
          {disp.kind === 'todo' ? <TodoList todos={disp.todos} /> : null}
          {result ? <Holdable onHold={() => messageMenu({ text: outText, title: title.verb })}><pre className={'tool-pre' + (failed ? ' error' : '')}>{clip(outText, 12000)}</pre></Holdable> : null}
          <div className="tool-detail-actions">
            <button className="chip" onClick={() => copyText(argText)}><Icon name="copy" size={13} />{t('copyInput')}</button>
            {result ? <button className="chip" onClick={() => copyText(outText)}><Icon name="copy" size={13} />{t('copyOutput')}</button> : null}
          </div>
        </div>
      ) : null}
    </div>
  )
}

function Thinking({ text, live }) {
  const [open, setOpen] = useState(false)
  const src = String(text || '')
  // while it is being written the end is the interesting part
  const preview = open ? '' : clip((live ? src.slice(-160) : src.slice(0, 300)).replace(/\s+/g, ' ').trim().slice(live ? -60 : 0), 90)
  return (
    <Holdable className={'thinking' + (open ? ' open' : '')} onHold={() => messageMenu({ text: src, title: t('thought') })}>
      <div className="thinking-head" onClick={() => setOpen(!open)}><Icon name="sparkle" size={14} /><span>{live ? t('think') : t('thought')}</span>{!open ? <span className="thinking-preview">{preview}</span> : null}</div>
      {open ? <div className="thinking-body">{text}</div> : null}
    </Holdable>
  )
}

// ---------------------------------------------------------------- inputs & markers

function sourceLabel(src) {
  switch (src.kind) {
    case 'goal': return t('src_goal') + (src.round || '')
    case 'schedule': return t('src_schedule') + (src.title || '')
    case 'subagent': return t('src_subagent') + src.from + (src.reason === 'completed' ? t('src_done') : t('src_ended'))
    case 'agent': return t('src_from') + src.from + t('src_msg')
    case 'continue': return t(src.resumed ? (src.auto ? 'src_resumed' : 'src_resume') : 'src_continue')
    default: return src.skill ? '/' + src.skill : ''
  }
}

function InputBubble({ entry, handlers }) {
  const src = entry.source || {}
  const label = sourceLabel(src)
  const images = entry.content.filter(b => b.type === 'image')
  let text = entry.displayText || entry.content.filter(b => b.type === 'text').map(b => b.text).join('\n')
  if (src.kind === 'goal') text = ''
  if (src.kind === 'subagent' || src.kind === 'agent') {
    return (
      <div className="notice-row" onClick={() => handlers.openText(label, text)}>
        <Icon name="agent" size={14} /><span>{label}</span><Icon name="chevronRight" size={14} />
      </div>
    )
  }
  if (src.kind === 'continue') return <div className="notice-row"><Icon name="play" size={14} /><span>{label}</span></div>
  return (
    <div className="bubble-row">
      <div className="bubble">
        {label ? <div className="bubble-label">{label}</div> : null}
        {images.length ? <div className="bubble-images">{images.map((im, i) => <img key={i} src={`data:${im.mime};base64,${im.data}`} alt="" onClick={() => handlers.viewImage(im)} />)}</div> : null}
        {text ? <Holdable className="bubble-text" onHold={() => messageMenu({ text, draftId: handlers.draftId, editable: true })}>{text}</Holdable> : null}
      </div>
    </div>
  )
}

function Marker({ m, handlers, level }) {
  switch (m.kind) {
    case 'compacting': return <div className="marker"><Icon name="refresh" size={14} />{t('compacting')}</div>
    case 'compacted': return <div className="marker tappable" onClick={() => handlers.openText(t('contextCompacted'), m.summary)}><Icon name="archive" size={14} />{t('compacted', { n: m.items, t: fmtTokens(m.tokens) })}</div>
    case 'checkpoint': return null
    case 'plan-mode': return <div className="marker"><Icon name="plan" size={14} />{m.active ? t('mk_plan_on') : m.by === 'approval' ? t('mk_plan_approved') : t('mk_plan_off')}</div>
    case 'goal': return <div className="marker"><Icon name="goal" size={14} />{m.goal ? `${t('goal')} · ${m.goal.phase} · ${clip(m.goal.objective, 40)}` : t('mk_goal_cleared')}</div>
    case 'permission': return level === 'verbose' ? <div className="marker"><Icon name="shield" size={14} />{m.preset}</div> : null
    case 'model': return level === 'verbose' ? <div className="marker"><Icon name="model" size={14} />{m.sel.model} · {m.sel.effort || ''}</div> : null
    case 'subagent-finished': return null
    case 'context': return level === 'verbose' ? <div className="marker tappable" onClick={() => handlers.openText(m.source, m.text)}><Icon name="info" size={14} />{m.source}</div> : null
    case 'feedback': return null
    default: return null
  }
}

// ---------------------------------------------------------------- turns

function TurnView({ turn, live, isLast, agentStatus, handlers, settings, follow }) {
  const level = settings.workDetails || 'detailed'
  const running = turn.status === 'running'
  const [expanded, setExpanded] = useState(null)
  // final answer = text parts after the last tool part
  let lastTool = -1
  turn.parts.forEach((p, i) => { if (p.kind === 'tool' || p.kind === 'steer') lastTool = i })
  const work = turn.parts.slice(0, lastTool + 1)
  const tail = turn.parts.slice(lastTool + 1)
  const finalTexts = tail.filter(p => p.kind === 'text')
  const tailThinking = tail.filter(p => p.kind === 'thinking')
  const workItems = work.concat(tailThinking)
  // folded each time the conversation is opened, also while the turn is running
  const isOpen = expanded === null ? level === 'verbose' : expanded
  const duration = turn.durationMs || (turn.endedAt ? turn.endedAt - turn.startedAt : Date.now() - turn.startedAt)
  const finalText = finalTexts.map(p => p.text).join('\n\n')
  const showWork = workItems.length > 0
  const folded = showWork && !isOpen
  const current = running && folded ? work.filter(p => p.kind === 'tool' && !p.result).map(p => toolTitle(p.call, null)).pop() : null
  const [earlier, setEarlier] = useState(0) // steps shown beyond the newest ones
  const firstStep = Math.max(0, workItems.length - STEPS_SHOWN - earlier)
  const retry = running && turn.retries.length && !(live && live.blocks.length) ? turn.retries[turn.retries.length - 1] : null
  return (
    <div className="turn">
      {turn.inputs.map((e, i) => <InputBubble key={i} entry={e} handlers={handlers} />)}
      {turn.markers.filter(m => m.kind !== 'context' || level === 'verbose').map((m, i) => <Marker key={'m' + i} m={m} handlers={handlers} level={level} />)}
      {showWork ? (
        <div className={'work' + (isOpen ? ' open' : '')}>
          <div className="work-head" onClick={() => setExpanded(!isOpen)}>
            <Icon name={isOpen ? 'chevronDown' : 'chevronRight'} size={14} />
            <span>{running ? <span>{t('deepDiving')} <Elapsed since={turn.startedAt} /></span> : t(['aborted', 'interrupted', 'error'].indexOf(turn.status) >= 0 ? 'ranFor' : 'completedIn', { d: formatClock(duration) })}{turn.toolCount ? ' · ' + t('toolCalls', { n: turn.toolCount }) : ''}</span>
            {current ? <span className="work-now">{current.verb} {current.target}</span> : null}
          </div>
          {isOpen ? (
            <div className="work-body">
              {firstStep ? <button className="load-earlier" onClick={() => setEarlier(earlier + 100)}>{t('earlierSteps', { n: firstStep })}</button> : null}
              {workItems.slice(firstStep).map((p, k) => {
                const i = firstStep + k
                if (p.kind === 'thinking') return level === 'compact' ? null : <Frozen key={i} stamp="" draw={() => <Thinking text={p.text} />} />
                // a finished step never changes again; the running one shows live progress
                if (p.kind === 'tool') return p.result ? <Frozen key={i} stamp={p.rev + level} draw={() => <ToolRow part={p} live={null} h={handlers} detailLevel={level} />} /> : <ToolRow key={i} part={p} live={isLast ? live : null} h={handlers} detailLevel={level} />
                if (p.kind === 'steer') return <InputBubble key={i} entry={p.entry} handlers={handlers} />
                if (p.kind === 'text') return <Frozen key={i} stamp="" draw={() => <Answer className="work-text" text={p.text} handlers={handlers} />} />
                return null
              })}
            </div>
          ) : null}
        </div>
      ) : null}
      {running && folded ? work.filter(p => p.kind === 'steer').map(p => <InputBubble key={'s' + p.entry.seq} entry={p.entry} handlers={handlers} />) : null}
      {running && live ? <LiveBlocks live={live} handlers={handlers} follow={follow} quiet={folded} /> : null}
      {finalText ? (
        <div className="answer">
          <Answer text={finalText} handlers={handlers} />
          {turn.status !== 'aborted' && finalTexts.some(p => p.interrupted) ? <div className="muted small">（{t('cutOff')}）</div> : null}
        </div>
      ) : null}
      {turn.deliverables.length ? (
        <div className="deliverables">{turn.deliverables.map((f, i) => <div key={i} className="deliverable" onClick={() => handlers.openFile(f.path)}><Icon name="file" size={16} /><span>{base(f.path)}</span><span className="muted">{f.description}</span></div>)}</div>
      ) : null}
      {retry ? <div className="retry-row"><Icon name="refresh" size={14} />{retry.code === 'OFFLINE' ? t('offlineWaiting') : t('retrying', { n: retry.attempt, max: retry.max || '∞', s: Math.round(retry.delayMs / 1000) }) + ' · ' + retry.code}</div> : null}
      {running && !live && !folded && agentStatus === 'running' ? <div className="status-line"><span className="whale" />{t('deepDiving')} <Elapsed since={turn.startedAt} /> <Dots /></div> : null}
      {turn.status === 'error' ? (
        <div className="error-row">
          <Icon name="warning" size={16} />
          <div className="error-text">
            <div>{t('turnFailed')}{turn.error ? ' · ' + (t('error_' + turn.error.code) !== 'error_' + turn.error.code ? t('error_' + turn.error.code) : turn.error.code) : ''}</div>
            {turn.error && turn.error.message ? <div className="muted small">{clip(turn.error.message, 300)}</div> : null}
          </div>
          {isLast && turn.error && (CONTINUABLE.indexOf(turn.error.code) >= 0) ? <button className="btn btn-small" onClick={handlers.continueGen}><Icon name="play" size={14} />{t('continueGen')}</button> : null}
        </div>
      ) : null}
      {turn.status === 'interrupted' && isLast ? (
        <div className="warn-row interrupted-row">
          <Icon name="warning" size={16} /><span className="flex1">{t('turnInterrupted')}</span>
          <button className="btn btn-small" onClick={handlers.resumeTurn}><Icon name="play" size={14} />{t('resumeTurn')}</button>
        </div>
      ) : null}
      {turn.status === 'aborted' ? <div className="muted small stopped">{t('stopped')}</div> : null}
      {turn.maxTokens ? <div className="warn-row"><Icon name="warning" size={14} />{t('maxTokens')}</div> : null}
      {!running && finalText ? <TurnActions turn={turn} text={finalText} handlers={handlers} settings={settings} isLast={isLast} /> : null}
    </div>
  )
}

/** Steps of a long task drawn at first; the rest is a tap away. */
const STEPS_SHOWN = 40

function Answer({ text, handlers, className }) {
  let root = null
  return (
    <Holdable className={className} onHold={target => messageMenu({ markdown: text, text, block: blockTextAt(target, root), draftId: handlers.draftId })}>
      <div ref={(el) => { root = el }}><Markdown text={text} onLink={handlers.onLink} onCopy={handlers.copy} /></div>
    </Holdable>
  )
}

function TurnActions({ turn, text, handlers, settings, isLast }) {
  const u = turn.usage
  return (
    <div className="turn-actions">
      <button className="icon-btn small" onClick={() => copyText(plainText(text))} aria-label={t('copy')}><Icon name="copy" size={16} /></button>
      <button className="icon-btn small" onClick={() => navigate('select', { text, markdown: true })} aria-label={t('selectText')}><Icon name="select" size={16} /></button>
      <button className="icon-btn small" onClick={() => handlers.feedback(turn, 'good')} aria-label={t('goodResponse')}><Icon name="thumbUp" size={16} /></button>
      <button className="icon-btn small" onClick={() => handlers.feedback(turn, 'bad')} aria-label={t('badResponse')}><Icon name="thumbDown" size={16} /></button>
      {isLast ? <button className="icon-btn small" onClick={() => handlers.branch(turn)} aria-label={t('branch')}><Icon name="fork" size={16} /></button> : null}
      {u && settings.usageDisplay !== 'compact' ? (
        <span className="usage-chip" onClick={() => handlers.turnUsage(turn)}>{fmtTokens(u.input + u.cacheRead + u.cacheWrite)}↑ {fmtTokens(u.output)}↓</span>
      ) : null}
    </div>
  )
}

/** quiet: the folded steps above already say that the turn is running. */
function LiveBlocks({ live, handlers, follow, quiet }) {
  const blocks = live.blocks.filter(Boolean)
  if (!blocks.length && quiet) return null
  if (!blocks.length) return <div className="status-line"><span className="whale" />{t('deepDiving')} <Elapsed since={live.startedAt} /> <Dots /></div>
  return (
    <div className="live">
      {blocks.map((b, i) => {
        if (b.type === 'thinking') return <Thinking key={i} text={b.text} live />
        if (b.type === 'text') return <div key={i} className="answer streaming"><StreamingMarkdown text={b.text} follow={follow} onLink={handlers.onLink} onCopy={handlers.copy} /></div>
        if (b.type === 'tool-call') return <div key={i} className="tool-row running"><div className="tool-head"><Icon name={TOOL_ICON[b.name] || 'bolt'} size={16} /><span className="tool-verb">{b.name}</span><span className="tool-target muted">{b.text ? b.text.length + ' chars' : ''}</span><span className="tool-state"><Dots /></span></div></div>
        return null
      })}
    </div>
  )
}

/** follow: the page is scrolled to the end and stays there as text arrives. */
export function Transcript({ agent, handlers, settings, limit, follow }) {
  const items = timelineOf(agent.session)
  const turns = items
  const start = Math.max(0, turns.length - limit)
  const shown = turns.slice(start)
  let lastTurnIdx = -1
  shown.forEach((it, i) => { if (it.kind === 'turn') lastTurnIdx = i })
  return (
    <div className="transcript">
      {start > 0 ? <button className="load-earlier" onClick={handlers.loadEarlier}>{t('loadEarlier')}</button> : (agent.session.events.length ? <div className="muted small center">{t('startOfConversation')}</div> : null)}
      {shown.map((it, i) => {
        if (it.kind === 'turn') {
          const isLast = i === lastTurnIdx
          const draw = () => <TurnView turn={it} live={isLast ? agent.live : null} isLast={isLast} agentStatus={agent.status} handlers={handlers} settings={settings} follow={follow} />
          // only the running turn is redrawn while a reply streams in
          return <Frozen key={'t' + it.seq} stamp={it.status === 'running' ? {} : [it.rev, isLast, settings.workDetails, settings.usageDisplay, settings.language].join()} draw={draw} />
        }
        if (it.kind === 'input') return <InputBubble key={'i' + it.entry.seq} entry={it.entry} handlers={handlers} />
        if (it.kind === 'inherited') return <div key={'h' + it.seq} className="inherited">{t('inherited')}</div>
        return <Marker key={'x' + (it.seq || i)} m={it} handlers={handlers} level={settings.workDetails} />
      })}
      {agent.compacting ? <div className="marker"><Icon name="refresh" size={14} />{t('compacting')}</div> : null}
    </div>
  )
}
