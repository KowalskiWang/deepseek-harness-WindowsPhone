// Which part of the page is written down before a suspension and put back after a restart.

const RESTORE_WITHIN = 12 * 3600 * 1000
/** Pages that can be reopened from their (small) parameters. */
const RESTORABLE = { chat: 1, files: 1, preview: 1, automation: 1, plugins: 1, settings: 1, remote: 1, 'remote-chat': 1 }
/** ApplicationExecutionState.closedByUser: the user swiped the app away, so it starts afresh. */
const CLOSED_BY_USER = 4

/** The part of the navigation stack and the drafts worth keeping. */
export function uiSnapshot(stack, drafts) {
  const pages = []
  for (const p of stack.slice(1)) {
    if (!RESTORABLE[p.page]) break
    pages.push({ page: p.page, params: p.params })
  }
  const kept = {}
  for (const id in drafts || {}) if (drafts[id] && drafts[id].trim()) kept[id] = drafts[id]
  return { pages, drafts: kept }
}

/** Pages of a saved snapshot that still make sense, or none. */
export function restorablePages(saved, previousState, exists, now) {
  if (!saved || previousState === CLOSED_BY_USER || !Array.isArray(saved.pages) || !(now - saved.at < RESTORE_WITHIN)) return []
  const out = []
  for (const p of saved.pages) {
    if (!p || !RESTORABLE[p.page] || !exists(p)) break
    out.push({ page: p.page, params: p.params || {} })
  }
  return out
}
