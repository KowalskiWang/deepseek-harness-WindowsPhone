// The conversation as the page shows it, derived from the session's events.

const HIDDEN_SOURCES = { 'runtime-context': 1, instructions: 1, 'instructions-update': 1, skills: 1, 'time-context': 1, notice: 1, 'repeat-tool-reminder': 1, 'tool-context': 1 }

/**
 * Turns and markers derived from session events. update() reads only the events
 * added since the last call; `rev` of a turn goes up whenever the turn changes,
 * so the page redraws that one alone.
 */
export function createTimeline() {
  const items = []
  const calls = {}
  let turn = null
  let at = 0
  const pushMarker = (m) => { (turn ? turn.markers : items).push(m) }
  const apply = (ev) => {
    const d = ev.data || {}
    if (turn) turn.rev++
    switch (ev.type) {
      case 'turn/start':
        turn = { kind: 'turn', rev: 0, turn: d.turn, seq: ev.seq, startedAt: ev.time, inputs: [], parts: [], markers: [], status: 'running', toolCount: 0, usage: null, deliverables: [], retries: [] }
        items.push(turn)
        break
      case 'user/message': {
        const src = d.source || { kind: 'human' }
        if (ev.replace || src.kind === 'compaction') { (turn ? turn.markers : items).push({ kind: 'checkpoint', seq: ev.seq, text: (d.content && d.content[0] && d.content[0].text) || '' }); break }
        const entry = { seq: ev.seq, time: ev.time, source: src, content: d.content || [], displayText: d.displayText }
        if (HIDDEN_SOURCES[src.kind]) { pushMarker({ kind: 'context', seq: ev.seq, source: src.kind, text: (d.content && d.content[0] && d.content[0].text) || '' }); break }
        if (turn && turn.status === 'running') {
          if (turn.parts.length) turn.parts.push({ kind: 'steer', entry })
          else turn.inputs.push(entry)
        } else items.push({ kind: 'input', entry })
        break
      }
      case 'assistant/message': {
        if (!turn) break
        turn.retries = [] // the request got through
        for (const b of d.content || []) {
          if (b.type === 'thinking') { if (b.text) turn.parts.push({ kind: 'thinking', text: b.text, seq: ev.seq }) }
          else if (b.type === 'text') turn.parts.push({ kind: 'text', text: b.text, seq: ev.seq, interrupted: d.interrupted })
          else if (b.type === 'tool-call') {
            const part = { kind: 'tool', call: b, result: null, seq: ev.seq, rev: 0 }
            calls[b.id] = { part, turn }
            turn.parts.push(part)
            turn.toolCount++
          }
        }
        if (d.usage) {
          const u = turn.usage || (turn.usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, requests: 0, model: d.model, provider: d.provider })
          u.input += d.usage.input || 0; u.output += d.usage.output || 0; u.cacheRead += d.usage.cacheRead || 0; u.cacheWrite += d.usage.cacheWrite || 0; u.reasoning += d.usage.reasoning || 0; u.requests++
          u.model = d.model; u.provider = d.provider
        }
        if (d.stopReason === 'length') turn.maxTokens = true
        break
      }
      case 'tool/call': if (calls[d.id]) calls[d.id].part.startedAt = d.startedAt; break
      case 'tool/result': {
        const c = calls[d.callId]
        if (!c) break
        c.part.result = ev.replace ? Object.assign({}, c.part.result, { pruned: true }) : d
        c.part.rev++
        if (c.turn !== turn) c.turn.rev++ // a result pruned after its turn ended
        break
      }
      case 'llm/retry': if (turn) turn.retries.push(d); break
      case 'turn/end':
        if (turn) { turn.status = d.reason; turn.error = d.error; turn.endedAt = ev.time; turn.durationMs = d.durationMs }
        turn = null
        break
      case 'compaction/start': pushMarker({ kind: 'compacting', seq: ev.seq, id: d.compactionId }); break
      case 'compaction/summary': pushMarker({ kind: 'compacted', seq: ev.seq, items: d.items, tokens: d.shadowedTokenCount, summary: d.summary }); break
      case 'plan/mode': pushMarker({ kind: 'plan-mode', seq: ev.seq, active: d.active, by: d.by }); break
      case 'goal/change': pushMarker({ kind: 'goal', seq: ev.seq, goal: d.goal, reason: d.reason }); break
      case 'permission/preset': pushMarker({ kind: 'permission', seq: ev.seq, preset: d.preset }); break
      case 'model/selection': pushMarker({ kind: 'model', seq: ev.seq, sel: d }); break
      case 'session/end-seed': items.push({ kind: 'inherited', seq: ev.seq }); break
      case 'subagent/finished': pushMarker({ kind: 'subagent-finished', seq: ev.seq, name: d.name, reason: d.reason, sessionId: d.sessionId }); break
      case 'deliverables/present': if (turn) turn.deliverables = turn.deliverables.concat(d.files || []); break
      case 'feedback': pushMarker({ kind: 'feedback', seq: ev.seq, rating: d.rating }); break
      default: break
    }
  }
  return {
    items,
    update(events) {
      for (; at < events.length; at++) apply(events[at])
      return items
    },
  }
}

export function buildTimeline(events) { return createTimeline().update(events) }

/**
 * Items of a desktop dsh session with neighbouring thoughts, tool calls and answered
 * permissions put together as { kind: 'steps', at, items }; a step on its own stays as it is.
 */
export function foldSteps(items) {
  const out = []
  let steps = null
  items.forEach((it, at) => {
    if (it.kind === 'permission' && !it.decided) return // shown below the conversation
    if (it.kind !== 'thought' && it.kind !== 'tool' && it.kind !== 'permission') { steps = null; out.push({ kind: 'item', at, item: it }); return }
    if (!steps) { steps = { kind: 'steps', at, items: [] }; out.push(steps) }
    steps.items.push(it)
  })
  return out.map(x => (x.kind === 'steps' && x.items.length === 1 ? { kind: 'item', at: x.at, item: x.items[0] } : x))
}

/** The timeline of a session, kept with the session. */
export function timelineOf(session) {
  if (!session.timeline) session.timeline = createTimeline()
  return session.timeline.update(session.events)
}
