import { readIdentities, whatsappGroups } from './bridge-client.js'
import { formatTime } from './cli-format.js'
import { normalizeSearchText as normalizeText } from './search-scope.js'

// Every group this account can name: the ones WhatsApp says it participates
// in (with their current title) plus groups that only exist in the local
// mirror, each with its last mirrored activity. Titles, counts and
// timestamps only; never message bodies.
export function mergeGroups(liveGroups, chats) {
  const byJid = new Map()
  for (const chat of chats || []) {
    if (!chat?.jid?.endsWith('@g.us')) continue
    byJid.set(chat.jid, {
      jid: chat.jid,
      subject: chat.name || null,
      mirrorName: chat.name || null,
      lastTimestamp: chat.lastTimestamp || null,
      messageCount: chat.messageCount || 0,
      participantCount: null,
      // Without the live list nobody knows; with it, a mirror-only group is
      // one WhatsApp no longer lists among this account's groups.
      participating: liveGroups ? false : null,
    })
  }
  for (const group of liveGroups || []) {
    if (!group?.jid) continue
    const known = byJid.get(group.jid) || { jid: group.jid, mirrorName: null, lastTimestamp: null, messageCount: 0 }
    byJid.set(group.jid, {
      ...known,
      subject: group.subject || known.subject || null,
      participantCount: Number.isFinite(group.participantCount) ? group.participantCount : null,
      participating: true,
    })
  }
  return [...byJid.values()]
}

// The live list needs WhatsApp connected; without it the mirror still knows
// every group that had activity, and the caller says which one it used.
export async function loadKnownGroups() {
  const [identities, live] = await Promise.all([
    readIdentities(),
    whatsappGroups().then((groups) => ({ groups, error: null }), (error) => ({ groups: null, error: error.message })),
  ])
  return { groups: mergeGroups(live.groups, identities.chats), liveError: live.error }
}

export function sortGroupsByActivity(groups) {
  return [...groups].sort((left, right) => (right.lastTimestamp || 0) - (left.lastTimestamp || 0)
    || String(left.subject || '').localeCompare(String(right.subject || ''), 'es'))
}

// Title matching folds case, accents and punctuation (structural, like every
// other name lookup). The current title counts first; the name the mirror last
// saw also matches, so a renamed group is still found by its old title.
export function groupsMatchingTitle(query, groups) {
  const needle = normalizeText(query)
  if (!needle) return []
  const scoreFor = (title) => {
    const value = normalizeText(title)
    if (!value) return 0
    return value === needle ? 900 : value.includes(needle) ? 700 : 0
  }
  return groups
    .map((group) => {
      const current = scoreFor(group.subject)
      const previous = group.mirrorName && group.mirrorName !== group.subject ? scoreFor(group.mirrorName) - 100 : 0
      return { ...group, score: Math.max(current, previous, 0), matchedPreviousTitle: previous > current }
    })
    .filter((group) => group.score > 0)
    .sort((left, right) => right.score - left.score || (right.lastTimestamp || 0) - (left.lastTimestamp || 0))
}

export function groupActivityLabel(group) {
  return group.lastTimestamp ? formatTime(group.lastTimestamp) : 'sin actividad en el mirror'
}

export function formatGroupLine(group) {
  const facts = [
    group.participantCount ? `${group.participantCount} participante${group.participantCount === 1 ? '' : 's'}` : null,
    group.participating === false ? 'no figura en tus grupos actuales' : null,
  ].filter(Boolean)
  return `${groupActivityLabel(group)} — ${group.subject || 'sin título'} (${group.jid})${facts.length ? ` · ${facts.join(' · ')}` : ''}`
}
