import { normalizeSearchText } from './search-scope.js'

// `wa schedule add` arguments. An unknown option is an error instead of
// becoming part of a private message: a mistyped --if-no-reply must never
// schedule something that always goes out. Quoted text with spaces is text
// even when it starts with dashes, and `--` ends the options.
export function parseScheduleAdd(args) {
  const options = { at: null, ifNoReply: false, ifNoReplyFrom: [], target: null, text: '' }
  const positional = []
  const pending = [...args]
  while (pending.length) {
    const token = pending.shift()
    if (token === '--') { positional.push(...pending.splice(0)); break }
    if (!token.startsWith('--') || /\s/.test(token)) { positional.push(token); continue }
    if (token === '--if-no-reply') { options.ifNoReply = true; continue }
    if (token !== '--at' && token !== '--if-no-reply-from') {
      throw new Error(`Opción desconocida: ${token}. No programé nada. Si es parte del mensaje, poné -- antes del contacto.`)
    }
    const value = pending.shift()
    if (!value || value.startsWith('--')) throw new Error(`Use ${token} <value>`)
    if (token === '--at') options.at = value
    else options.ifNoReplyFrom.push(value)
  }
  options.target = positional.shift() || null
  options.text = positional.join(' ').trim()
  return options
}

export function participantLabel(participant) {
  const address = participant.phoneNumber || participant.jid
  return participant.name ? `${participant.name} (${address})` : address
}

const words = (value) => String(value || '').split(/\s+/).map(normalizeSearchText).filter(Boolean)

// The person a name refers to inside one group, or null when no participant
// has it. A full name wins over a part of one, only whole words count ("ana"
// is not "Mariana"), and two candidates are an error.
export function participantByName(query, participants) {
  const wanted = words(query)
  if (!wanted.length) return null
  const named = participants.map((participant) => ({ participant, name: words(participant.name) }))
  const exact = named.filter(({ name }) => name.join(' ') === wanted.join(' '))
  const matches = exact.length ? exact : named.filter(({ name }) => wanted.every((word) => name.includes(word)))
  if (matches.length > 1) {
    throw new Error(`“${query}” puede ser más de una persona del grupo: ${matches.map(({ participant }) => participantLabel(participant)).join(', ')}. Usá el teléfono, el JID o un alias.`)
  }
  return matches[0]?.participant || null
}
