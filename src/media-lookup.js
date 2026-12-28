import { offlineQueueDrained } from './chat-coverage.js'
import { formatTime } from './cli-format.js'
import { formatReviewLocalTimestamp } from './conversation-review.js'
import { chatKind, parseSince } from './search-scope.js'

// `wa media latest`: the newest attachments of a kind in any chat, for a
// request such as “te mandé un audio” that does not name the chat. Purely
// structural: WhatsApp message type, direction, chat kind and time.
//
// Each kind maps to the per-chat commands that list and download it, so the
// answer can print the exact follow-up command.
export const MEDIA_KINDS = {
  audio: { type: 'audioMessage', ref: 'audioRef', command: 'audio', label: 'audio' },
  image: { type: 'imageMessage', ref: 'imageRef', command: 'image', label: 'imagen' },
  video: { type: 'videoMessage', ref: 'videoRef', command: 'video', label: 'video' },
  file: { type: 'documentMessage', ref: 'documentRef', command: 'file', label: 'archivo' },
  sticker: { type: 'stickerMessage', ref: 'stickerRef', command: 'sticker', label: 'sticker' },
}
const KIND_ALIASES = { document: 'file' }
// Stickers are the most frequent attachment and rarely what “te mandé” means;
// they are included only when asked for.
export const DEFAULT_MEDIA_KINDS = ['audio', 'image', 'video', 'file']
export const DEFAULT_MEDIA_WINDOW = '7d'
export const MAX_MEDIA_LIMIT = 50
// The bridge's own cap for one /messages read.
export const MEDIA_FETCH_LIMIT = 10_000

export function parseMediaArguments(args, { nowSeconds = Math.floor(Date.now() / 1000) } = {}) {
  const options = { kinds: [], from: 'any', scope: 'all', window: DEFAULT_MEDIA_WINDOW, limit: 1, json: false }
  const rest = [...args]
  const valueFor = (option) => {
    const value = rest.shift()
    if (value === undefined || value.startsWith('--')) throw new Error(`${option} needs a value.`)
    return value
  }
  while (rest.length) {
    const argument = rest.shift()
    if (argument === '--type') {
      for (const name of valueFor(argument).split(',').map((value) => value.trim().toLocaleLowerCase()).filter(Boolean)) {
        const kind = KIND_ALIASES[name] || name
        if (!MEDIA_KINDS[kind]) throw new Error(`Unknown --type ${name}. Use ${Object.keys(MEDIA_KINDS).join('|')}.`)
        if (!options.kinds.includes(kind)) options.kinds.push(kind)
      }
    } else if (argument === '--from') {
      const value = valueFor(argument)
      if (!['me', 'incoming', 'any'].includes(value)) throw new Error('--from must be me, incoming or any.')
      options.from = value
    } else if (argument === '--from-me') options.from = 'me'
    else if (argument === '--incoming') options.from = 'incoming'
    else if (argument === '--since') {
      options.window = valueFor(argument)
      parseSince(options.window)
    } else if (argument === '--limit') {
      const limit = Number.parseInt(valueFor(argument), 10)
      if (!Number.isFinite(limit) || limit < 1 || limit > MAX_MEDIA_LIMIT) throw new Error(`--limit must be between 1 and ${MAX_MEDIA_LIMIT}.`)
      options.limit = limit
    } else if (argument === '--direct') options.scope = 'direct'
    else if (argument === '--groups') options.scope = 'groups'
    else if (argument === '--json') options.json = true
    else throw new Error(`Unknown option: ${argument}`)
  }
  if (!options.kinds.length) options.kinds = [...DEFAULT_MEDIA_KINDS]
  options.since = nowSeconds - parseSince(options.window)
  return options
}

// Walks chats from the most recently active down and stops as soon as no
// remaining chat can hold anything newer than what was already found: a
// chat's lastTimestamp only moves forward with each stored message, so it
// bounds every message in it. A direct chat can appear twice (current LID and
// phone JID) and the bridge answers each with both aliases' messages, hence
// the de-duplication by stored chat and message ID.
export async function latestMedia({ chats, fetchMessages, kinds, from = 'any', scope = 'all', since, limit = 1 }) {
  const kindByType = new Map(kinds.map((kind) => [MEDIA_KINDS[kind].type, kind]))
  const candidates = (chats || [])
    .filter((chat) => {
      const kind = chatKind(chat.jid)
      return kind && (scope === 'all' || (scope === 'groups' ? kind === 'group' : kind === 'direct')) && (chat.lastTimestamp || 0) >= since
    })
    .sort((left, right) => (right.lastTimestamp || 0) - (left.lastTimestamp || 0))
  const found = new Map()
  const truncatedChats = []
  let scannedChats = 0
  const newestFirst = (left, right) => right.message.timestamp - left.message.timestamp
  for (const chat of candidates) {
    const ranked = [...found.values()].sort(newestFirst)
    const threshold = ranked.length >= limit ? ranked[limit - 1].message.timestamp : since
    if ((chat.lastTimestamp || 0) < threshold) break
    const messages = await fetchMessages(chat.jid, threshold)
    scannedChats += 1
    if (messages.length >= MEDIA_FETCH_LIMIT) truncatedChats.push(chat.jid)
    for (const message of messages) {
      const kind = kindByType.get(message.type)
      if (!kind || !(message.timestamp >= since)) continue
      if (from === 'me' && !message.fromMe) continue
      if (from === 'incoming' && message.fromMe) continue
      const key = `${message.jid || chat.jid}\u0000${message.id}`
      // foundIn names the chat that was read: for a message stored under a
      // person's older phone JID it is the current LID, which has the name.
      if (!found.has(key)) found.set(key, { message: { ...message, jid: message.jid || chat.jid }, kind, foundIn: chat.jid })
    }
  }
  return {
    media: [...found.values()].sort(newestFirst).slice(0, limit),
    candidateChats: candidates.length,
    scannedChats,
    truncatedChats,
  }
}

// What the bridge itself says about being caught up, independent of any one
// chat: connected, link and ingestion healthy, and this connection's offline
// queue delivered. Per-chat coverage of each result is reported separately.
export function bridgeFreshness(health) {
  const reasons = []
  if (health?.connection !== 'open') reasons.push('bridge_not_connected')
  if (health?.healthy === false) reasons.push(...(health.linkHealth?.reasons?.length ? health.linkHealth.reasons : ['link_unhealthy']))
  if (health?.ingestionHealthy === false) reasons.push('ingestion_unhealthy')
  if (health?.connection === 'open' && !offlineQueueDrained(health)) reasons.push('offline_queue_not_drained')
  const unique = [...new Set(reasons)]
  return { connection: health?.connection || null, fresh: unique.length === 0, reasons: unique }
}

function chatNameFor(jid, identities) {
  return identities?.contacts?.[jid]?.name || identities?.chats?.find((chat) => chat.jid === jid)?.name || null
}

function followUpCommands(kind, jid, id) {
  const command = MEDIA_KINDS[kind].command
  return {
    download: `wa ${command} ${jid} ${id}`,
    ...(kind === 'audio' ? { transcribe: `wa transcribe ${jid} ${id}` } : {}),
  }
}

export function mediaReport({ result, options, identities, coverageByJid, bridge, nowSeconds = Math.floor(Date.now() / 1000) }) {
  const media = result.media.map(({ message, kind, foundIn }) => {
    const coverage = coverageByJid.get(message.jid) || null
    const details = message.media || {}
    return {
      chat: message.jid,
      chatName: chatNameFor(message.jid, identities) || (foundIn ? chatNameFor(foundIn, identities) : null),
      chatKind: chatKind(message.jid),
      id: message.id,
      type: kind,
      messageType: message.type,
      timestamp: message.timestamp,
      localTimestamp: formatReviewLocalTimestamp(message.timestamp),
      fromMe: Boolean(message.fromMe),
      sender: message.fromMe ? null : (message.participant || message.jid),
      pushName: message.pushName || null,
      available: Boolean(message[MEDIA_KINDS[kind].ref]),
      deleted: Boolean(message.deleted),
      seconds: details.seconds ?? message.videoSeconds ?? null,
      voiceNote: kind === 'audio' ? Boolean(details.voiceNote) : null,
      fileName: message.documentName || details.fileName || null,
      mimetype: details.mimetype || message[`${kind === 'file' ? 'document' : kind}Mimetype`] || null,
      caption: message.text || null,
      coverage: coverage ? { status: coverage.status, fresh: Boolean(coverage.fresh), reasons: coverage.reasons || [] } : null,
      commands: followUpCommands(kind, message.jid, message.id),
    }
  })
  const staleChats = [...new Set(media.filter((item) => item.coverage && !item.coverage.fresh).map((item) => item.chat))]
  return {
    schema: 'wa-media.v1',
    generatedAt: new Date(nowSeconds * 1000).toISOString(),
    query: {
      types: options.kinds,
      from: options.from,
      scope: options.scope,
      window: options.window,
      since: options.since,
      localSince: formatReviewLocalTimestamp(options.since),
      limit: options.limit,
    },
    coverage: { fresh: bridge.fresh && !staleChats.length, bridge, staleChats },
    candidateChats: result.candidateChats,
    scannedChats: result.scannedChats,
    truncatedChats: result.truncatedChats,
    count: media.length,
    media,
    note: 'Búsqueda estructural por tipo de adjunto, dirección y hora. El CLI no interpreta el contenido; usá los comandos de cada resultado para bajarlo o transcribirlo.',
  }
}

function windowLabel(window) {
  const [, amount, unit] = window.match(/^(\d+)(h|d)$/)
  if (unit === 'h') return `últimas ${amount} h`
  return amount === '1' ? 'último día' : `últimos ${amount} días`
}

function durationLabel(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return null
  return `${Math.floor(seconds / 60)}:${String(Math.round(seconds % 60)).padStart(2, '0')}`
}

export function formatMediaReport(report) {
  const { query } = report
  const fromLabel = { me: 'enviados por vos', incoming: 'recibidos', any: 'enviados o recibidos' }[query.from]
  const scopeLabel = { all: 'chats directos y grupos', direct: 'sólo chats directos', groups: 'sólo grupos' }[query.scope]
  const lines = []
  if (!report.coverage.bridge.fresh) {
    lines.push(`Atención: el bridge no está al día (${report.coverage.bridge.reasons.join(', ')}); puede haber adjuntos más nuevos que todavía no llegaron. Ver: wa status`)
  }
  lines.push(`Búsqueda: ${query.types.join(', ')} · ${fromLabel} · ${scopeLabel} · ${windowLabel(query.window)} (desde ${formatTime(query.since)})`)
  if (!report.media.length) {
    lines.push(`Sin resultados en la ventana (${report.scannedChats} chat(s) con actividad revisados). Ampliá con --since 30d o probá otro --type/--from.`)
  }
  for (const item of report.media) {
    const chat = `${item.chatName || 'sin nombre'} (${item.chat})${item.chatKind === 'group' ? ' · grupo' : ''}`
    const author = item.fromMe ? 'Vos' : item.pushName || (item.chatKind === 'direct' ? item.chatName : item.sender) || 'Contacto'
    const detail = [
      MEDIA_KINDS[item.type].label,
      durationLabel(item.seconds),
      item.voiceNote ? 'nota de voz' : null,
      item.type === 'file' ? (item.fileName || item.mimetype) : null,
      item.type !== 'file' && item.caption ? `“${item.caption.slice(0, 120)}”` : null,
      item.deleted ? 'eliminado' : null,
    ].filter(Boolean).join(' · ')
    lines.push(`${formatTime(item.timestamp)} — ${chat} — ${author} — ${detail} — id ${item.id} (${item.available ? 'disponible' : 'sin captura local'})`)
    lines.push(`  bajar: ${item.commands.download}`)
    if (item.commands.transcribe) lines.push(`  transcribir: ${item.commands.transcribe}`)
    if (item.coverage && !item.coverage.fresh) lines.push(`  cobertura del chat: ${item.coverage.status} (${item.coverage.reasons.join(', ')}) → wa coverage ${item.chat}`)
  }
  if (report.truncatedChats.length) {
    lines.push(`Ojo: ${report.truncatedChats.length} chat(s) tienen más de ${MEDIA_FETCH_LIMIT} mensajes en la ventana y sólo se revisaron los más nuevos; acotá con --since.`)
  }
  if (report.coverage.fresh) lines.push(`Cobertura: fresh · ${report.scannedChats} chat(s) revisados`)
  return lines.join('\n')
}
