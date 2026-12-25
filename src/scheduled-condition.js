import { jidNormalizedUser } from 'baileys'

// "Send this only if they have not written before": everything here reads
// structural metadata (sender, chat, type, time) and never message text.
//
// A condition watches one chat (direct) or a group plus the direct chat of
// each named person. Per chat it keeps what was already there when the message
// was scheduled, so only something newer counts, and up to which point the
// local mirror is known to be complete (`coveredThrough`).

// What a person or a business account can send. Reactions, key distribution,
// protocol and group events are not messages and never count as an answer.
const USER_MESSAGE_TYPES = new Set([
  'conversation', 'extendedTextMessage', 'imageMessage', 'videoMessage', 'ptvMessage',
  'audioMessage', 'documentMessage', 'documentWithCaptionMessage', 'stickerMessage',
  'lottieStickerMessage', 'stickerPackMessage', 'albumMessage', 'locationMessage',
  'liveLocationMessage', 'contactMessage', 'contactsArrayMessage',
  'pollCreationMessage', 'pollCreationMessageV2', 'pollCreationMessageV3',
  'pollCreationMessageV4', 'pollCreationMessageV5', 'eventMessage', 'groupInviteMessage',
  'productMessage', 'orderMessage', 'sendPaymentMessage', 'requestPaymentMessage',
  'commentMessage', 'encCommentMessage', 'questionMessage', 'questionReplyMessage',
  'questionResponseMessage', 'invoiceMessage', 'paymentInviteMessage',
  'buttonsMessage', 'buttonsResponseMessage', 'listMessage', 'listResponseMessage',
  'templateMessage', 'templateButtonReplyMessage', 'highlyStructuredMessage',
  'interactiveMessage', 'interactiveResponseMessage', 'richResponseMessage',
  'scheduledCallCreationMessage',
  'viewOnceMessage', 'viewOnceMessageV2', 'viewOnceMessageV2Extension',
])

// A live message can carry a server time slightly behind the newest one we had.
const LIVE_ORDER_TOLERANCE_SECONDS = 60
// WhatsApp lets a message be edited for 15 minutes. Remembering the ids of that
// window tells an edit of an old message apart from a new message.
const EDITABLE_WINDOW_SECONDS = 20 * 60

export class ConditionError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'ConditionError'
    this.code = code
  }
}

const seconds = (value) => Number(value) || 0
const normalized = (jid) => (typeof jid === 'string' && jid ? jidNormalizedUser(jid) || jid : null)

export function isUserMessage(message) {
  return Boolean(message.undecrypted || message.viewOnce || message.interactiveResponse)
    || USER_MESSAGE_TYPES.has(message.originalType || message.type)
}

export function mergeJids(...lists) {
  return [...new Set(lists.flat().map(normalized).filter(Boolean))]
}

// The local mirror of one chat, across its phone and LID identities.
function mirrorOf(jids, { messages, chats }) {
  const own = messages.filter((message) => jids.includes(normalized(message.jid)))
  return {
    messages: own,
    latestMessageAt: own.reduce((latest, message) => Math.max(latest, seconds(message.timestamp)), 0),
    remoteLatestAt: jids.reduce((latest, jid) => Math.max(latest, seconds(chats[jid]?.remoteLastTimestamp)), 0),
  }
}

// Where a watched chat stands when the message is scheduled. Refuses a chat
// whose newest message is missing here: what happened in it is unknown, so
// "since now" would be too. A chat whose messages were all pruned is fine.
export function chatBaseline({ jids, createdAt, retainedSince, ...mirror }) {
  const { messages, latestMessageAt, remoteLatestAt } = mirrorOf(jids, mirror)
  if (remoteLatestAt > latestMessageAt && remoteLatestAt >= retainedSince) return null
  const lastKnownTimestamp = latestMessageAt || createdAt
  const from = Math.min(lastKnownTimestamp - LIVE_ORDER_TOLERANCE_SECONDS, createdAt - EDITABLE_WINDOW_SECONDS)
  return {
    lastKnownTimestamp,
    coveredThrough: Math.max(lastKnownTimestamp, remoteLatestAt),
    knownIds: messages.filter((message) => seconds(message.timestamp) >= from).map((message) => message.id),
  }
}

// Times have one-second resolution, so an automatic reply can share the second
// of the baseline. `knownIds` holds everything that was there in that second.
function isNew(message, chat, condition) {
  if (chat.knownIds.includes(message.id)) return false
  const at = seconds(message.timestamp)
  return at >= chat.lastKnownTimestamp
    || (message.source === 'live' && seconds(message.capturedAt) >= condition.createdAt && at >= chat.lastKnownTimestamp - LIVE_ORDER_TOLERANCE_SECONDS)
}

function answerIn(chat, condition, mirror, isScheduledSend) {
  const ids = new Set(mirror.messages.map((message) => message.id))
  return mirror.messages
    .filter((message) => {
      if (!isUserMessage(message) || !isNew(message, chat, condition)) return false
      // An edit travels as a message of its own. The original decides, unless
      // it never got here: then the edit is the only trace of that message.
      if (message.editOfMessageId && (chat.knownIds.includes(message.editOfMessageId) || ids.has(message.editOfMessageId))) return false
      if (chat.kind === 'group') return !message.fromMe && condition.people.some((person) => person.jids.includes(normalized(message.participant)))
      // Writing in the direct chat oneself makes the follow-up stale too, but
      // only from then on: the late echo of an earlier message does not, and
      // neither does another scheduled message going out (a greeting, or the
      // first of two follow-ups). In a group condition the direct chats only
      // show whether the person wrote.
      if (message.fromMe) return condition.chats[0].kind === 'direct' && seconds(message.timestamp) > condition.createdAt && !isScheduledSend(message.id)
      return true
    })
    .sort((a, b) => seconds(a.timestamp) - seconds(b.timestamp))[0] || null
}

function cancelReason(message, chat, condition) {
  const person = chat.kind === 'group'
    ? condition.people.find((entry) => entry.jids.includes(normalized(message.participant)))
    : condition.people[chat.person]
  return {
    code: message.fromMe ? 'owner_messaged' : 'replied',
    person: message.fromMe ? null : person?.label || null,
    chat: message.jid,
    chatKind: chat.kind,
    chatLabel: chat.label,
    messageId: message.id,
    at: new Date(seconds(message.timestamp) * 1000).toISOString(),
  }
}

// Why this device may be missing messages right now, or null.
// `link` is { connected, healthy, ingestionHealthy, settled }.
export function linkProblem(link) {
  if (!link.connected) return 'disconnected'
  if (!link.ingestionHealthy) return 'ingestion_unhealthy'
  if (!link.healthy) return 'link_unhealthy'
  return link.settled ? null : 'link_settling'
}

// Decides synchronously from what is in memory:
//   replied — conclusive even with a bad link; the message is canceled.
//   waiting — an answer may exist that this device has not seen; not sent.
//   clear   — the link and every watched chat are complete, and nobody wrote.
// `jid`, when given, is the chat the message is about to be sent to.
// `isScheduledSend` tells own scheduled messages from those written by hand.
export function evaluateCondition(condition, { messages, chats, link, jid = null, isScheduledSend = () => false }) {
  const mirrors = condition.chats.map((chat) => mirrorOf(chat.jids, { messages, chats }))
  for (const [index, chat] of condition.chats.entries()) {
    const answer = answerIn(chat, condition, mirrors[index], isScheduledSend)
    if (answer) return { state: 'replied', reason: cancelReason(answer, chat, condition) }
  }
  const waiting = (reason) => ({ state: 'waiting', reason })
  if (linkProblem(link)) return waiting(linkProblem(link))
  if (jid && !condition.chats[0].jids.includes(normalized(jid))) return waiting('recipient_changed')
  const coveredThrough = []
  for (const [index, chat] of condition.chats.entries()) {
    const { latestMessageAt, remoteLatestAt } = mirrors[index]
    const known = Math.max(chat.coveredThrough, latestMessageAt)
    if (remoteLatestAt > known) return waiting('chat_behind')
    coveredThrough.push(known)
  }
  return { state: 'clear', coveredThrough }
}

// A person can gain their other identity (phone or LID) at any time, and with
// it their direct chat.
export async function refreshIdentities(condition, aliasesOf) {
  const people = await Promise.all(condition.people.map(async (person) => ({
    ...person, jids: mergeJids(person.jids, ...await Promise.all(person.jids.map((jid) => aliasesOf(jid)))),
  })))
  return { ...condition, people, chats: condition.chats.map((chat) => (chat.kind === 'group' ? chat : { ...chat, jids: people[chat.person].jids })) }
}
