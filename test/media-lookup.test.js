import assert from 'node:assert/strict'
import test from 'node:test'
import { bridgeFreshness, formatMediaReport, latestMedia, mediaReport, parseMediaArguments } from '../src/media-lookup.js'

const NOW = 1_800_000_000

// Synthetic mirror: a busy group without audio, the group that holds the
// newest own audio, a person stored under both their LID and phone JID, an
// old group outside the window and a status broadcast that is never a chat.
function fixture() {
  const chats = [
    { jid: 'status@broadcast', lastTimestamp: NOW - 5 },
    { jid: 'busy@g.us', name: 'Muy activo', lastTimestamp: NOW - 10 },
    { jid: 'news@g.us', name: 'Charla', lastTimestamp: NOW - 15 },
    { jid: 'data@g.us', name: 'Data', lastTimestamp: NOW - 100 },
    { jid: '111@lid', name: 'Ana', lastTimestamp: NOW - 200 },
    { jid: '59899000111@s.whatsapp.net', name: 'Ana', lastTimestamp: NOW - 900 },
    { jid: 'old@g.us', name: 'Viejo', lastTimestamp: NOW - 30 * 86400 },
  ]
  const stored = {
    'status@broadcast': [{ jid: 'status@broadcast', id: 'S-1', type: 'imageMessage', fromMe: false, timestamp: NOW - 5 }],
    'busy@g.us': [
      { jid: 'busy@g.us', id: 'B-TEXT', type: 'conversation', fromMe: false, timestamp: NOW - 10, text: 'hola' },
      { jid: 'busy@g.us', id: 'B-IMG', type: 'imageMessage', fromMe: false, participant: '222@lid', pushName: 'Beto', timestamp: NOW - 20, imageRef: 'b.jpg' },
    ],
    'news@g.us': [{ jid: 'news@g.us', id: 'N-TEXT', type: 'conversation', fromMe: true, timestamp: NOW - 15, text: 'ok' }],
    'data@g.us': [
      { jid: 'data@g.us', id: 'D-AUD', type: 'audioMessage', fromMe: true, timestamp: NOW - 100, audioRef: 'd.ogg', media: { seconds: 42, voiceNote: true } },
    ],
    '111@lid': [
      { jid: '111@lid', id: 'A-AUD', type: 'audioMessage', fromMe: false, timestamp: NOW - 200, audioRef: null },
    ],
    '59899000111@s.whatsapp.net': [
      { jid: '59899000111@s.whatsapp.net', id: 'P-DOC', type: 'documentMessage', fromMe: true, timestamp: NOW - 900, documentRef: 'p.pdf', documentName: 'presupuesto.pdf' },
      { jid: '59899000111@s.whatsapp.net', id: 'P-AUD-OLD', type: 'audioMessage', fromMe: true, timestamp: NOW - 8 * 86400 },
    ],
    'old@g.us': [{ jid: 'old@g.us', id: 'O-AUD', type: 'audioMessage', fromMe: true, timestamp: NOW - 30 * 86400 }],
  }
  // Like the bridge, a direct chat is answered with both of its aliases.
  const aliases = { '111@lid': ['111@lid', '59899000111@s.whatsapp.net'], '59899000111@s.whatsapp.net': ['59899000111@s.whatsapp.net', '111@lid'] }
  const calls = []
  const fetchMessages = async (jid, since) => {
    calls.push({ jid, since })
    return (aliases[jid] || [jid]).flatMap((alias) => stored[alias] || []).filter((message) => message.timestamp >= since)
  }
  return { chats, fetchMessages, calls }
}

test('media latest finds the newest own audio in any chat and stops once no chat can hold a newer one', async () => {
  const { chats, fetchMessages, calls } = fixture()
  const result = await latestMedia({ chats, fetchMessages, kinds: ['audio'], from: 'me', since: NOW - 7 * 86400, limit: 1 })
  assert.deepEqual(result.media.map(({ message, kind }) => [message.jid, message.id, kind]), [['data@g.us', 'D-AUD', 'audio']])
  assert.deepEqual(calls.map((call) => call.jid), ['busy@g.us', 'news@g.us', 'data@g.us'], 'chats older than the match are never read; status is not a chat')
  assert.equal(result.scannedChats, 3)
  assert.equal(result.candidateChats, 5, 'the group outside the window and the status broadcast are not candidates')
})

test('media latest filters by direction, kind, chat kind and window, and de-duplicates both aliases of a person', async () => {
  const { chats, fetchMessages, calls } = fixture()
  const since = NOW - 7 * 86400
  const incoming = await latestMedia({ chats, fetchMessages, kinds: ['audio'], from: 'incoming', since, limit: 5 })
  assert.deepEqual(incoming.media.map(({ message }) => message.id), ['A-AUD'])

  const all = await latestMedia({ chats, fetchMessages, kinds: ['audio', 'image', 'file'], since, limit: 10 })
  assert.deepEqual(all.media.map(({ message }) => message.id), ['B-IMG', 'D-AUD', 'A-AUD', 'P-DOC'], 'newest first, each message once, nothing older than the window')

  const direct = await latestMedia({ chats, fetchMessages, kinds: ['audio', 'image', 'file'], scope: 'direct', since, limit: 10 })
  assert.deepEqual(direct.media.map(({ message }) => message.id), ['A-AUD', 'P-DOC'])

  const groups = await latestMedia({ chats, fetchMessages, kinds: ['image'], scope: 'groups', since, limit: 10 })
  assert.deepEqual(groups.media.map(({ message }) => message.id), ['B-IMG'])

  calls.length = 0
  await latestMedia({ chats, fetchMessages, kinds: ['image'], since, limit: 1 })
  assert.deepEqual(calls, [{ jid: 'busy@g.us', since }, { jid: 'news@g.us', since: NOW - 20 }], 'after a match, later chats are read only from the match onward, and older chats not at all')
})

test('media arguments default to a 7-day window and the common kinds, and reject what they do not know', () => {
  const defaults = parseMediaArguments([], { nowSeconds: NOW })
  assert.deepEqual(defaults.kinds, ['audio', 'image', 'video', 'file'])
  assert.equal(defaults.from, 'any')
  assert.equal(defaults.since, NOW - 7 * 86400)
  assert.equal(defaults.limit, 1)

  const parsed = parseMediaArguments(['--type', 'audio,document', '--from-me', '--since', '2h', '--groups', '--limit', '3', '--json'], { nowSeconds: NOW })
  assert.deepEqual(parsed.kinds, ['audio', 'file'])
  assert.equal(parsed.from, 'me')
  assert.equal(parsed.since, NOW - 7200)
  assert.equal(parsed.scope, 'groups')
  assert.equal(parsed.limit, 3)
  assert.equal(parsed.json, true)
  assert.equal(parseMediaArguments(['--incoming'], { nowSeconds: NOW }).from, 'incoming')
  assert.equal(parseMediaArguments(['--from', 'incoming'], { nowSeconds: NOW }).from, 'incoming')

  assert.throws(() => parseMediaArguments(['--type', 'gif']), /Unknown --type gif/)
  assert.throws(() => parseMediaArguments(['--from', 'ana']), /--from must be me, incoming or any/)
  assert.throws(() => parseMediaArguments(['--limit', '0']), /--limit must be between 1 and 50/)
  assert.throws(() => parseMediaArguments(['--since', 'ayer']), /--since/)
  assert.throws(() => parseMediaArguments(['--chat', 'ana']), /Unknown option: --chat/)
})

test('bridge freshness requires a connected, healthy link whose offline queue was delivered', () => {
  const sync = { connectedAt: NOW - 600, lastConnectedAt: NOW - 600, pendingNotificationsFlushedAt: NOW - 598 }
  assert.deepEqual(bridgeFreshness({ connection: 'open', healthy: true, ingestionHealthy: true, ...sync }), { connection: 'open', fresh: true, reasons: [] })
  assert.deepEqual(bridgeFreshness({ connection: 'close', ...sync }).reasons, ['bridge_not_connected'])
  assert.deepEqual(bridgeFreshness({ connection: 'open', healthy: false, linkHealth: { reasons: ['offline_queue_not_flushed'] }, ingestionHealthy: false, ...sync }).reasons, ['offline_queue_not_flushed', 'ingestion_unhealthy'])
  assert.deepEqual(bridgeFreshness({ connection: 'open', connectedAt: NOW - 60, lastConnectedAt: NOW - 60, pendingNotificationsFlushedAt: null }).reasons, ['offline_queue_not_drained'])
})

test('the media report gives chat, JID, ID, availability and the exact follow-up command, and says when coverage is not fresh', async () => {
  const { chats, fetchMessages } = fixture()
  const options = parseMediaArguments(['--type', 'audio', '--from', 'me'], { nowSeconds: NOW })
  const result = await latestMedia({ chats, fetchMessages, ...options })
  const identities = { chats, contacts: {} }
  const fresh = { status: 'fresh', fresh: true, reasons: [] }
  const openBridge = { connection: 'open', fresh: true, reasons: [] }
  const report = mediaReport({ result, options, identities, coverageByJid: new Map([['data@g.us', fresh]]), bridge: openBridge, nowSeconds: NOW })
  assert.equal(report.schema, 'wa-media.v1')
  assert.equal(report.coverage.fresh, true)
  assert.deepEqual(
    { chat: report.media[0].chat, chatName: report.media[0].chatName, chatKind: report.media[0].chatKind, id: report.media[0].id, available: report.media[0].available, seconds: report.media[0].seconds, voiceNote: report.media[0].voiceNote },
    { chat: 'data@g.us', chatName: 'Data', chatKind: 'group', id: 'D-AUD', available: true, seconds: 42, voiceNote: true },
  )
  assert.deepEqual(report.media[0].commands, { download: 'wa audio data@g.us D-AUD', transcribe: 'wa transcribe data@g.us D-AUD' })
  const text = formatMediaReport(report)
  assert.match(text, /Búsqueda: audio · enviados por vos · chats directos y grupos · últimos 7 días/)
  assert.match(text, /— Data \(data@g\.us\) · grupo — Vos — audio · 0:42 · nota de voz — id D-AUD \(disponible\)/)
  assert.match(text, /^ {2}bajar: wa audio data@g\.us D-AUD$/m)
  assert.match(text, /^ {2}transcribir: wa transcribe data@g\.us D-AUD$/m)
  assert.match(text, /Cobertura: fresh · 3 chat\(s\) revisados/)
  assert.doesNotMatch(text, /Atención/)

  const stale = { status: 'stale', fresh: false, reasons: ['remote_chat_ahead_of_cache'] }
  const closed = { connection: 'close', fresh: false, reasons: ['bridge_not_connected'] }
  const warned = formatMediaReport(mediaReport({ result, options, identities, coverageByJid: new Map([['data@g.us', stale]]), bridge: closed, nowSeconds: NOW }))
  assert.match(warned, /^Atención: el bridge no está al día \(bridge_not_connected\)/)
  assert.match(warned, /cobertura del chat: stale \(remote_chat_ahead_of_cache\) → wa coverage data@g\.us/)
  assert.doesNotMatch(warned, /Cobertura: fresh/)

  const none = await latestMedia({ chats, fetchMessages, kinds: ['sticker'], since: options.since, limit: 1 })
  const empty = formatMediaReport(mediaReport({ result: none, options: { ...options, kinds: ['sticker'] }, identities, coverageByJid: new Map(), bridge: openBridge, nowSeconds: NOW }))
  assert.match(empty, /Sin resultados en la ventana \(5 chat\(s\) con actividad revisados\)\. Ampliá con --since 30d/)
})
