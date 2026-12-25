import crypto from 'node:crypto'
import http from 'node:http'
import fs from 'node:fs/promises'
import path from 'node:path'
import { deserialize, serialize } from 'node:v8'
import makeWASocket, {
  DEFAULT_CONNECTION_CONFIG,
  DisconnectReason,
  decryptPollVote,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  generateMessageIDV2,
  getKeyAuthor,
  jidNormalizedUser,
  makeCacheableSignalKeyStore,
  proto,
  useMultiFileAuthState,
} from 'baileys'
import { Boom } from '@hapi/boom'
import pino from 'pino'
import { LinkState, hasEstablishedSession, linkOptions, shouldReconnect } from './link-state.js'
import { mimeTypeForFile } from './file-mime.js'
import { safeMessage } from './message-normalizer.js'
import { applyGroupParticipantUpdates } from './group-events.js'
import { applyDirectStatus, applyPollVote, applyReaction, applyReceipt } from './message-engagement.js'
import { bridgeBaseUrl, bridgePort } from './bridge-endpoint.js'
import { chatNameFromMessage, repairedChatNames } from './chat-identity.js'
import { IdempotentSender, validOutboundRequestId } from './outbound-idempotency.js'
import { GROUP_PHOTO_MAX_BYTES, createdGroupSummary, creationParticipants, markAmbiguousCreateFailure, validateGroupCreate, validateGroupPhoto, validateMemberAddMode } from './group-admin.js'
import { contactPhotoUnavailableMessage, fetchContactPhoto, validateContactPhoto } from './contact-photo.js'
import { quotedReplyEnvelope } from './quoted-reply.js'
import { searchAllMatches } from './search-scope.js'
import { coverageForChat } from './chat-coverage.js'
import { ConditionalSchedule } from './conditional-schedule.js'
import { loadHistoryPolicy } from './history-policy.js'
import { MirrorStore, messageKey } from './mirror-store.js'
import { processEventBatch } from './event-batch.js'
import { HistoryBackfill } from './history-backfill.js'
import { ftsQuery } from './search-query.js'
import { VERSION_TIMEOUT_MS, resolveWaVersion } from './wa-version.js'
import { paths } from './runtime-paths.js'
import { AgentProfiles } from './agent-providers.js'
import { runPromptAutomation } from './agent-provider-runner.js'
import { AutomationCapabilities } from './automation-capabilities.js'
import { PromptAutomationRules } from './prompt-automation-rules.js'
import { AutomationWorker } from './automation-worker.js'
import { AutomationHuman } from './automation-human.js'
import { AutomationReviews } from './automation-reviews.js'
import { dispatchScheduledMessages, scheduledRecipient } from './scheduled-dispatch.js'
import { RECEIPT_STATUS, ScheduledMessages } from './scheduled-messages.js'
import { DeliveryAlerts } from './delivery-alerts.js'
import { verifiedSend } from './verified-send.js'
import { ackStatusStanzas, baileysHandlesStatusStanzas } from './status-stanza-ack.js'
import { assessLinkHealth, linkClosed, linkOpened, offlineQueueFlushed, tickLinkAlert } from './link-health.js'

const { authDir, dataDir, stateRoot } = paths
const cachePath = path.join(dataDir, 'messages.json')
const mirrorPath = path.join(dataDir, 'mirror.sqlite')
const tokenPath = path.join(dataDir, 'bridge-token')
const linkState = new LinkState()
let automationReviews = null
let automationHuman = null
let authRegistered = false
let pairingRestarts = 0
async function clearQrFiles() {
  const names = await fs.readdir(dataDir)
  await Promise.all(names.filter(name => /^link-qr(?:-[a-f0-9-]+)?\.(png|txt)$/.test(name))
    .map(name => fs.rm(path.join(dataDir, name), { force: true })))
}
const audioEnvelopeDir = path.join(dataDir, 'audio-envelopes')
const downloadedAudioDir = path.join(dataDir, 'audio')
const imageEnvelopeDir = path.join(dataDir, 'image-envelopes')
const downloadedImageDir = path.join(dataDir, 'images')
const documentEnvelopeDir = path.join(dataDir, 'document-envelopes')
const downloadedDocumentDir = path.join(dataDir, 'documents')
const videoEnvelopeDir = path.join(dataDir, 'video-envelopes')
const downloadedVideoDir = path.join(dataDir, 'videos')
const stickerEnvelopeDir = path.join(dataDir, 'sticker-envelopes')
const scheduledMessagesPath = path.join(dataDir, 'scheduled-messages.json')
// Apart from the queue above on purpose: an older bridge does not know about
// conditions and would send these entries unconditionally.
const conditionalMessagesPath = path.join(dataDir, 'scheduled-conditional.json')
const aliasesPath = path.join(dataDir, 'aliases.json')
const deliveryAlerts = new DeliveryAlerts(path.join(dataDir, 'delivery-alerts.json'))
const promptAutomationsPath = path.join(dataDir, 'prompt-automations.json')
const downloadedStickerDir = path.join(dataDir, 'stickers')
// Keep a bounded local context. Seven days is the privacy-safe default; a user
// may deliberately widen the window through the private history policy.
let MAX_MESSAGES = 10000
let RETENTION_DAYS = 7
let historyPolicy = null

let connection = 'starting'
let lastError = null
let socket = null
let reconnectTimer = null
let historyBackfill = null
let linkVersion = null
let cache = { messages: [], chats: {}, contacts: {}, groupEvents: [], callEvents: [], sync: {} }
let cacheSaveQueue = Promise.resolve()
// O(1) message lookups and a bounded persist write set. Every code path that
// mutates a cached message must call touchMessage so the mirror stays exact;
// the periodic sweep and shutdown do a full persist as a safety net.
let messageIndex = new Map()
let dirtyMessageKeys = new Set()
let fullPersistPending = true
let lastLiveMessageAt = null
let mirrorStore = null
let msgRetryCounterCache = null
let outboundSender = null
let outboundRetryStore = null
let scheduledMessages = null
let scheduledDispatchRunning = false
// WhatsApp IDs of sent scheduled messages and the queue each one belongs to, so
// a delivery/read receipt can be recorded on its entry without reading the
// queues for every receipt.
const scheduledSentIds = new Map()
// IDs reserved for scheduled messages about to be sent: WhatsApp can echo one
// before its queue entry says it was sent.
const scheduledReservedIds = new Set()
let conditionalSchedule = null
let conditionalDispatchRunning = false
// Event batches Baileys already handed over that are still being ingested.
let eventBatchesInFlight = 0
// After WhatsApp says the offline queue is flushed, its last messages can
// still be on their way through decryption.
const INBOUND_SETTLE_SECONDS = 30
let promptAutomations = null
let automationWorker = null
let promptAutomationDisabledReason = null
let agentProfiles = null
let automationCapabilities = null

const logger = pino({ level: process.env.LOG_LEVEL || 'warn' })

// libsignal currently logs full session objects through console.info when it
// rotates a ratchet. Those objects include key material, so never let them
// reach the LaunchAgent logs.
const consoleInfo = console.info.bind(console)
console.info = (...args) => {
  if (args[0] === 'Closing session:') {
    logger.debug('Suppressed sensitive libsignal session rotation log')
    return
  }
  consoleInfo(...args)
}

async function ensurePrivateDir(directory) {
  await fs.mkdir(directory, { recursive: true, mode: 0o700 })
  await fs.chmod(directory, 0o700)
}

async function readJson(file, fallback) {
  try {
    const contents = await fs.readFile(file, 'utf8')
    try {
      return JSON.parse(contents)
    } catch (error) {
      // A prior process could have been interrupted while replacing the cache.
      // Recover the first complete JSON value rather than discarding chat history.
      let depth = 0
      let quoted = false
      let escaped = false
      let end = -1
      for (let index = 0; index < contents.length; index += 1) {
        const character = contents[index]
        if (quoted) {
          if (escaped) escaped = false
          else if (character === '\\') escaped = true
          else if (character === '"') quoted = false
          continue
        }
        if (character === '"') quoted = true
        else if (character === '{' || character === '[') depth += 1
        else if ((character === '}' || character === ']') && --depth === 0) {
          end = index + 1
          break
        }
      }
      if (end <= 0) throw error
      const recovered = JSON.parse(contents.slice(0, end))
      await fs.writeFile(file, JSON.stringify(recovered), { mode: 0o600 })
      console.warn(`Recovered a truncated local cache at ${file}`)
      return recovered
    }
  } catch (error) {
    if (error.code === 'ENOENT') return fallback
    throw error
  }
}

function indexMessages() {
  messageIndex = new Map(cache.messages.map((message) => [messageKey(message.jid, message.id), message]))
}

function findMessage(jid, id) {
  return messageIndex.get(messageKey(jid, id))
}

function touchMessage(message) {
  if (message?.jid && message?.id) dirtyMessageKeys.add(messageKey(message.jid, message.id))
}

function saveCache({ full = false } = {}) {
  if (full) fullPersistPending = true
  cacheSaveQueue = cacheSaveQueue.catch(() => {}).then(async () => {
    const dirty = fullPersistPending ? null : dirtyMessageKeys
    fullPersistPending = false
    dirtyMessageKeys = new Set()
    try {
      mirrorStore.persist(cache, undefined, { dirtyMessageKeys: dirty })
    } catch (error) {
      // Never lose a pending write: retry the whole window on the next persist.
      fullPersistPending = true
      throw error
    }
  })
  return cacheSaveQueue
}

function ensureCacheShape() {
  cache.messages = Array.isArray(cache.messages) ? cache.messages : []
  cache.chats = cache.chats && typeof cache.chats === 'object' ? cache.chats : {}
  cache.contacts = cache.contacts && typeof cache.contacts === 'object' ? cache.contacts : {}
  cache.groupEvents = Array.isArray(cache.groupEvents) ? cache.groupEvents : []
  cache.callEvents = Array.isArray(cache.callEvents) ? cache.callEvents : []
  cache.sync = cache.sync && typeof cache.sync === 'object' ? cache.sync : {}
}

function nowSeconds() {
  return Math.floor(Date.now() / 1000)
}

function markBridgeProcessStarted() {
  // The durable mirror survives restarts. Connection health is observable but
  // never requires the user to link the companion again.
  cache.sync = {
    ...cache.sync,
    observerStartedAt: nowSeconds(),
    ingestionHealthy: true,
    lastIngestError: null,
  }
}

function chatCoverage(jid) {
  return coverageForChat({
    chat: cache.chats[jid],
    messages: cache.messages.filter((message) => message.jid === jid),
    connection,
    sync: cache.sync,
    retentionDays: RETENTION_DAYS,
    linkHealth: currentLinkHealth(),
  })
}

async function loadToken() {
  try {
    return (await fs.readFile(tokenPath, 'utf8')).trim()
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    const token = crypto.randomBytes(32).toString('base64url')
    await fs.writeFile(tokenPath, `${token}\n`, { mode: 0o600 })
    console.log(`Created local API token in ${tokenPath}`)
    return token
  }
}

async function cacheAudioEnvelope(rawMessage, message) {
  if (message.type !== 'audioMessage') return
  const filename = `${message.id}.bin`
  const target = path.join(audioEnvelopeDir, filename)
  try {
    await fs.access(target)
  } catch {
    const temp = `${target}.${crypto.randomUUID()}.tmp`
    await fs.writeFile(temp, serialize(rawMessage), { mode: 0o600 })
    await fs.rename(temp, target)
  }
  message.audioRef = filename
}

async function cacheImageEnvelope(rawMessage, message) {
  if (message.type !== 'imageMessage') return
  const filename = `${message.id}.bin`
  const target = path.join(imageEnvelopeDir, filename)
  try {
    await fs.access(target)
  } catch {
    const temp = `${target}.${crypto.randomUUID()}.tmp`
    await fs.writeFile(temp, serialize(rawMessage), { mode: 0o600 })
    await fs.rename(temp, target)
  }
  message.imageRef = filename
}

async function cacheDocumentEnvelope(rawMessage, message) {
  if (message.type !== 'documentMessage') return
  const filename = `${message.id}.bin`
  const target = path.join(documentEnvelopeDir, filename)
  try { await fs.access(target) } catch {
    const temp = `${target}.${crypto.randomUUID()}.tmp`
    await fs.writeFile(temp, serialize(rawMessage), { mode: 0o600 })
    await fs.rename(temp, target)
  }
  message.documentRef = filename
}

async function cacheVideoEnvelope(rawMessage, message) {
  if (message.type !== 'videoMessage') return
  const filename = `${message.id}.bin`
  const target = path.join(videoEnvelopeDir, filename)
  try { await fs.access(target) } catch {
    const temp = `${target}.${crypto.randomUUID()}.tmp`
    await fs.writeFile(temp, serialize(rawMessage), { mode: 0o600 })
    await fs.rename(temp, target)
  }
  message.videoRef = filename
}

async function cacheStickerEnvelope(rawMessage, message) {
  if (message.type !== 'stickerMessage') return
  const filename = `${message.id}.bin`
  const target = path.join(stickerEnvelopeDir, filename)
  try { await fs.access(target) } catch {
    const temp = `${target}.${crypto.randomUUID()}.tmp`
    await fs.writeFile(temp, serialize(rawMessage), { mode: 0o600 })
    await fs.rename(temp, target)
  }
  message.stickerRef = filename
}

function auditMessageEvent(raw, event, detail = null) {
  try {
    mirrorStore?.recordEvent({
      event,
      jid: raw?.key?.remoteJid || null,
      messageId: raw?.key?.id || null,
      messageTimestamp: Number(raw?.messageTimestamp || 0) || null,
      messageType: Object.keys(raw?.message || {})[0] || null,
      detail,
    })
  } catch (error) {
    // Auditing must never interfere with WhatsApp message delivery.
    logger.warn({ err: error }, 'Could not record WhatsApp event audit')
  }
}

function retainMessageContent(raw) {
  const jid = raw?.key?.remoteJid
  const id = raw?.key?.id
  if (!jid || !id || !raw?.message || Object.keys(raw.message).length === 0) return
  mirrorStore?.saveMessageContent({
    jid,
    id,
    timestamp: Number(raw.messageTimestamp || nowSeconds()),
    payload: serialize(raw.message),
  })
}

function retainPollSecret(raw, message) {
  if (!message?.poll) return
  const secret = raw?.messageContextInfo?.messageSecret || raw?.message?.messageContextInfo?.messageSecret
  if (secret) mirrorStore?.savePollSecret({ jid: message.jid, id: message.id, timestamp: message.timestamp, secret })
}

// A group lists people by phone or LID; the name may be known under the other.
function participantName({ id, phoneNumber, lid }) {
  return [id, phoneNumber, lid].filter(Boolean)
    .map((jid) => cache.contacts[jid]?.name || cache.chats[jid]?.name)
    .find(Boolean) || null
}

function rememberIdentity(jid, name) {
  if (!jid || !name) return
  const previous = cache.contacts[jid] || {}
  cache.contacts[jid] = { ...previous, id: jid, name, updatedAt: nowSeconds() }
}

async function getMessageFromMirror(key) {
  const jid = key?.remoteJid
  const id = key?.id
  if (!jid || !id) return undefined
  try {
    const payload = mirrorStore?.loadMessageContent({ jid, id })
    return payload ? deserialize(payload) : undefined
  } catch (error) {
    auditMessageEvent({ key }, 'message.content_load_failed', { error: error.message })
    logger.warn({ err: error, jid, messageId: id }, 'Could not load message content for Baileys retry')
    return undefined
  }
}

// A direct chat can hold messages under its phone JID and under its LID (for
// example history delivered before Baileys learned the mapping). Owner reads
// merge both aliases so older messages stored under the other one are found.
async function chatAliases(jid) {
  const aliases = new Set([jid])
  const mapping = socket?.signalRepository?.lidMapping
  try {
    if (jid?.endsWith('@lid') && mapping?.getPNForLID) {
      const phone = await mapping.getPNForLID(jid)
      if (phone) aliases.add(jidNormalizedUser(phone))
    } else if (jid?.endsWith('@s.whatsapp.net') && mapping?.getLIDForPN) {
      const lid = await mapping.getLIDForPN(jid)
      if (lid) aliases.add(jidNormalizedUser(lid))
    }
  } catch (error) {
    logger.warn({ err: error, jid }, 'Could not resolve the other alias of a chat')
  }
  return [...aliases]
}

function isUndecryptedPlaceholder(message) {
  if (message.deleted) return false
  if (message.undecrypted !== undefined) return message.undecrypted === true
  // Stored before 0.12 recorded the flag: an empty unknown message is the best
  // available signal (it can also be a system event the phone will ignore).
  return message.type === 'unknown' && !message.text && !message.reactionText && !message.call && !message.location && !message.poll
}

async function resolveCurrentJid(jid) {
  if (!jid || !jid.endsWith('@s.whatsapp.net')) return jid
  const mapping = socket?.signalRepository?.lidMapping
  if (!mapping?.getLIDForPN) return jid
  try {
    const resolvedJid = (await mapping.getLIDForPN(jid)) || jid
    if (resolvedJid === jid) return jid

    // A newly linked client can receive its initial history under the phone
    // JID before Baileys has materialized the equivalent LID chat locally.
    // Never redirect a read to an empty alias: use the freshest local alias.
    const cacheRecency = (candidate) => {
      const chat = cache.chats[candidate]
      const messageTimestamp = cache.messages
        .filter((message) => message.jid === candidate)
        .reduce((latest, message) => Math.max(latest, Number(message.timestamp) || 0), 0)
      return Math.max(Number(chat?.lastTimestamp) || 0, Number(chat?.remoteLastTimestamp) || 0, messageTimestamp)
    }
    const requestedRecency = cacheRecency(jid)
    const resolvedRecency = cacheRecency(resolvedJid)
    return resolvedRecency >= requestedRecency || requestedRecency === 0 ? resolvedJid : jid
  } catch (error) {
    logger.warn({ err: error, jid }, 'Could not resolve current WhatsApp LID for phone JID')
    return jid
  }
}

function mergeIncomingMessage(existing, incoming) {
  const refs = {
    audioRef: existing.audioRef,
    imageRef: existing.imageRef,
    documentRef: existing.documentRef,
    videoRef: existing.videoRef,
    stickerRef: existing.stickerRef,
  }
  const engagement = {
    receipts: existing.receipts,
    reactions: existing.reactions,
    status: existing.status,
    statusAt: existing.statusAt,
    pollVotes: existing.pollVotes,
    deleted: existing.deleted,
    deletedAt: existing.deletedAt,
  }
  const hasUsableContent = incoming.type !== 'unknown' || incoming.text || incoming.reactionText
  if (hasUsableContent) Object.assign(existing, incoming)
  Object.assign(existing, refs)
  if (!Object.keys(incoming.receipts || {}).length) existing.receipts = engagement.receipts || {}
  if (!incoming.reactions?.length) existing.reactions = engagement.reactions || []
  if (!incoming.pollVotes?.length) existing.pollVotes = engagement.pollVotes || []
  existing.status = engagement.status ?? existing.status
  existing.statusAt = engagement.statusAt ?? existing.statusAt
  existing.deleted = engagement.deleted ?? existing.deleted
  existing.deletedAt = engagement.deletedAt ?? existing.deletedAt
}

function namesForPollVote(poll, selectedOptions) {
  const byHash = new Map((poll?.options || []).map((option) => [crypto.createHash('sha256').update(option).digest().toString(), option]))
  return (selectedOptions || []).map((option) => byHash.get(Buffer.from(option).toString()) || null).filter(Boolean)
}

function applyIncomingPollVote(raw) {
  const update = raw?.message?.pollUpdateMessage
  const targetKey = update?.pollCreationMessageKey
  const targetJid = targetKey?.remoteJid || raw?.key?.remoteJid
  if (!update?.vote || !targetKey?.id || !targetJid) return false
  const message = findMessage(targetJid, targetKey.id)
  const secret = mirrorStore?.loadPollSecret({ jid: targetJid, id: targetKey.id })
  if (!message?.poll || !secret || !socket?.user?.id) return false
  try {
    const vote = decryptPollVote(update.vote, {
      pollCreatorJid: getKeyAuthor(targetKey, socket.user.id),
      pollMsgId: targetKey.id,
      pollEncKey: secret,
      voterJid: getKeyAuthor(raw.key, socket.user.id),
    })
    const changed = applyPollVote(message, {
      participant: getKeyAuthor(raw.key, socket.user.id),
      options: namesForPollVote(message.poll, vote.selectedOptions),
      senderTimestampMs: update.senderTimestampMs,
    })
    if (changed) touchMessage(message)
    return changed
  } catch (error) {
    mirrorStore?.recordEvent({ event: 'poll_vote_decrypt_failed', jid: targetJid, messageId: targetKey.id, detail: { error: error.message } })
    logger.warn({ err: error, messageId: targetKey.id }, 'Could not decrypt WhatsApp poll vote')
    return false
  }
}

function applyDecodedPollUpdates(message, updates) {
  if (!message?.poll || !socket?.user?.id) return false
  let changed = false
  for (const update of updates || []) {
    const key = update.pollUpdateMessageKey
    if (!key) continue
    changed = applyPollVote(message, {
      participant: getKeyAuthor(key, socket.user.id),
      options: namesForPollVote(message.poll, update.vote?.selectedOptions),
      senderTimestampMs: update.senderTimestampMs,
    }) || changed
  }
  return changed
}

async function ingestMessages(messages, source = 'history') {
  let changed = false
  // Full history can reach far past the window: never store content or media
  // envelopes for messages retention would delete right away.
  const cutoff = nowSeconds() - (RETENTION_DAYS * 24 * 60 * 60)
  for (const raw of messages) {
    try {
      const sentAt = Number(raw?.messageTimestamp || 0)
      if (sentAt && sentAt < cutoff) continue
      auditMessageEvent(raw, `messages.${source}`)
      const pollChanged = applyIncomingPollVote(raw)
      if (raw?.message?.pollUpdateMessage) {
        changed = pollChanged || changed
        continue
      }
      retainMessageContent(raw)
      const message = safeMessage(raw, { source })
      if (!message) continue
      retainPollSecret(raw, message)
      rememberIdentity(message.participant || (!message.fromMe ? message.jid : null), message.pushName)
      const existing = findMessage(message.jid, message.id)
      if (existing) {
      const wasUndecrypted = existing.undecrypted || (existing.type === 'unknown' && !existing.text)
      mergeIncomingMessage(existing, message)
      touchMessage(existing)
      if (wasUndecrypted && (existing.type !== 'unknown' || existing.text)) {
        // A resend or a history page delivered the content of a placeholder.
        existing.undecrypted = false
        cache.sync.recoveredMessages = Number(cache.sync.recoveredMessages || 0) + 1
        auditMessageEvent(raw, 'message.recovered', { source })
        changed = true
      }
      if (message.pushName && !existing.pushName) {
        existing.pushName = message.pushName
        const previousChat = cache.chats[message.jid] || { jid: message.jid }
        const chatName = chatNameFromMessage(message)
        if (!previousChat.name && chatName) cache.chats[message.jid] = { ...previousChat, name: chatName }
        changed = true
      }
      if (source === 'live' && existing.source !== 'live') {
        existing.source = 'live'
        existing.capturedAt = message.capturedAt
        changed = true
      }
      if (source === 'live') {
        const previousChat = cache.chats[message.jid] || { jid: message.jid }
        cache.chats[message.jid] = { ...previousChat, lastObservedLiveAt: nowSeconds(), lastObservedLiveMessageId: message.id }
        changed = true
      }
      if (source === 'history') {
        const previousChat = cache.chats[message.jid] || { jid: message.jid }
        cache.chats[message.jid] = { ...previousChat, lastObservedHistoryAt: nowSeconds(), lastObservedHistoryMessageId: message.id }
        changed = true
      }
      if (message.type === 'audioMessage' && !existing.audioRef) {
        try {
          await cacheAudioEnvelope(raw, existing)
          changed = true
        } catch (error) {
          logger.warn({ err: error, messageId: message.id }, 'Could not retain replayed audio envelope')
        }
      }
      if (message.type === 'imageMessage' && !existing.imageRef) {
        try {
          await cacheImageEnvelope(raw, existing)
          changed = true
        } catch (error) {
          logger.warn({ err: error, messageId: message.id }, 'Could not retain replayed image envelope')
        }
      }
      if (message.type === 'documentMessage' && !existing.documentRef) {
        try { await cacheDocumentEnvelope(raw, existing); changed = true } catch (error) { logger.warn({ err: error, messageId: message.id }, 'Could not retain replayed document envelope') }
      }
      if (message.type === 'videoMessage' && !existing.videoRef) {
        try { await cacheVideoEnvelope(raw, existing); changed = true } catch (error) { logger.warn({ err: error, messageId: message.id }, 'Could not retain replayed video envelope') }
      }
      if (message.type === 'stickerMessage' && !existing.stickerRef) {
        try { await cacheStickerEnvelope(raw, existing); changed = true } catch (error) { logger.warn({ err: error, messageId: message.id }, 'Could not retain replayed sticker envelope') }
      }
        await enqueuePromptAutomation(message)
        continue
      }
      try {
        await cacheAudioEnvelope(raw, message)
      } catch (error) {
        logger.warn({ err: error, messageId: message.id }, 'Could not retain audio envelope')
      }
      try {
        await cacheImageEnvelope(raw, message)
      } catch (error) {
        logger.warn({ err: error, messageId: message.id }, 'Could not retain image envelope')
      }
      try { await cacheDocumentEnvelope(raw, message) } catch (error) { logger.warn({ err: error, messageId: message.id }, 'Could not retain document envelope') }
      try { await cacheVideoEnvelope(raw, message) } catch (error) { logger.warn({ err: error, messageId: message.id }, 'Could not retain video envelope') }
      try { await cacheStickerEnvelope(raw, message) } catch (error) { logger.warn({ err: error, messageId: message.id }, 'Could not retain sticker envelope') }
      cache.messages.push(message)
      messageIndex.set(messageKey(message.jid, message.id), message)
      touchMessage(message)
      const previousChat = cache.chats[message.jid] || {}
      // History pages arrive oldest-last; the chat summary only moves forward.
      const newest = !Number(previousChat.lastTimestamp) || message.timestamp >= Number(previousChat.lastTimestamp)
      cache.chats[message.jid] = {
        ...previousChat,
        jid: message.jid,
        name: chatNameFromMessage(message) || cache.contacts[message.jid]?.name || previousChat.name || null,
        lastTimestamp: newest ? message.timestamp : previousChat.lastTimestamp,
        lastMessage: newest ? message.text.slice(0, 240) : previousChat.lastMessage,
        remoteLastTimestamp: Math.max(Number(previousChat.remoteLastTimestamp || 0), message.timestamp),
        lastObservedLiveAt: source === 'live' ? nowSeconds() : previousChat.lastObservedLiveAt || null,
        lastObservedLiveMessageId: source === 'live' ? message.id : previousChat.lastObservedLiveMessageId || null,
        lastObservedHistoryAt: source === 'history' ? nowSeconds() : previousChat.lastObservedHistoryAt || null,
        lastObservedHistoryMessageId: source === 'history' ? message.id : previousChat.lastObservedHistoryMessageId || null,
      }
      changed = true
      await enqueuePromptAutomation(message)
    } catch (error) {
      auditMessageEvent(raw, 'message.ingest_failed', { error: error.message })
      logger.error({ err: error, messageId: raw?.key?.id, jid: raw?.key?.remoteJid }, 'Skipped malformed WhatsApp payload; bridge remains connected')
    }
  }
  pruneMessages()
  return changed
}

async function prunePrivateMedia() {
  const cutoff = Date.now() - (RETENTION_DAYS * 24 * 60 * 60 * 1000)
  for (const directory of [audioEnvelopeDir, downloadedAudioDir, imageEnvelopeDir, downloadedImageDir, documentEnvelopeDir, downloadedDocumentDir, videoEnvelopeDir, downloadedVideoDir, stickerEnvelopeDir, downloadedStickerDir]) {
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      if (!entry.isFile()) continue
      const file = path.join(directory, entry.name)
      if ((await fs.stat(file)).mtimeMs < cutoff) await fs.rm(file, { force: true })
    }
  }
}

async function downloadAudio(message) {
  if (!socket?.updateMediaMessage) throw new Error('WhatsApp is not connected.')
  if (!message.audioRef) throw new Error('This audio was received before media capture was enabled.')
  const raw = deserialize(await fs.readFile(path.join(audioEnvelopeDir, message.audioRef)))
  const bytes = await downloadMediaMessage(raw, 'buffer', {}, { logger, reuploadRequest: socket.updateMediaMessage })
  const filename = `${message.id}.ogg`
  const target = path.join(downloadedAudioDir, filename)
  await fs.writeFile(target, bytes, { mode: 0o600 })
  return { filename, path: target }
}

function imageExtension(mimetype) {
  if (mimetype === 'image/png') return 'png'
  if (mimetype === 'image/webp') return 'webp'
  return 'jpg'
}

async function downloadImage(message) {
  if (!socket?.updateMediaMessage) throw new Error('WhatsApp is not connected.')
  if (!message.imageRef) throw new Error('This image was received before image capture was enabled. Ask the sender to forward it again.')
  const raw = deserialize(await fs.readFile(path.join(imageEnvelopeDir, message.imageRef)))
  const bytes = await downloadMediaMessage(raw, 'buffer', {}, { logger, reuploadRequest: socket.updateMediaMessage })
  const filename = `${message.id}.${imageExtension(message.imageMimetype)}`
  const target = path.join(downloadedImageDir, filename)
  await fs.writeFile(target, bytes, { mode: 0o600 })
  return { filename, path: target, mimetype: message.imageMimetype || 'image/jpeg' }
}

async function downloadDocument(message) {
  if (!socket?.updateMediaMessage) throw new Error('WhatsApp is not connected.')
  if (!message.documentRef) throw new Error('This document was received before document capture was enabled. Ask the sender to forward it again.')
  const raw = deserialize(await fs.readFile(path.join(documentEnvelopeDir, message.documentRef)))
  const bytes = await downloadMediaMessage(raw, 'buffer', {}, { logger, reuploadRequest: socket.updateMediaMessage })
  const safeName = (message.documentName || `${message.id}.bin`).replace(/[^a-zA-Z0-9._-]/g, '_')
  const target = path.join(downloadedDocumentDir, `${message.id}-${safeName}`)
  await fs.writeFile(target, bytes, { mode: 0o600 })
  return { filename: path.basename(target), path: target, mimetype: message.documentMimetype || 'application/octet-stream' }
}

function mediaExtension(mimetype, fallback) {
  if (mimetype === 'video/mp4') return 'mp4'
  if (mimetype === 'video/3gpp') return '3gp'
  if (mimetype === 'image/webp') return 'webp'
  if (mimetype === 'image/gif') return 'gif'
  return fallback
}

async function downloadVideo(message) {
  if (!socket?.updateMediaMessage) throw new Error('WhatsApp is not connected.')
  if (!message.videoRef) throw new Error('This video was received before video capture was enabled. Ask the sender to forward it again.')
  const raw = deserialize(await fs.readFile(path.join(videoEnvelopeDir, message.videoRef)))
  const bytes = await downloadMediaMessage(raw, 'buffer', {}, { logger, reuploadRequest: socket.updateMediaMessage })
  const filename = `${message.id}.${mediaExtension(message.videoMimetype, 'mp4')}`
  const target = path.join(downloadedVideoDir, filename)
  await fs.writeFile(target, bytes, { mode: 0o600 })
  return { filename, path: target, mimetype: message.videoMimetype || 'video/mp4' }
}

async function downloadSticker(message) {
  if (!socket?.updateMediaMessage) throw new Error('WhatsApp is not connected.')
  if (!message.stickerRef) throw new Error('This sticker was received before sticker capture was enabled. Ask the sender to forward it again.')
  const raw = deserialize(await fs.readFile(path.join(stickerEnvelopeDir, message.stickerRef)))
  const bytes = await downloadMediaMessage(raw, 'buffer', {}, { logger, reuploadRequest: socket.updateMediaMessage })
  const filename = `${message.id}.${mediaExtension(message.stickerMimetype, 'webp')}`
  const target = path.join(downloadedStickerDir, filename)
  await fs.writeFile(target, bytes, { mode: 0o600 })
  return { filename, path: target, mimetype: message.stickerMimetype || 'image/webp' }
}

function pruneMessages() {
  const cutoff = Math.floor(Date.now() / 1000) - (RETENTION_DAYS * 24 * 60 * 60)
  const before = cache.messages.length
  cache.messages = cache.messages.filter((message) => message.timestamp >= cutoff)
  cache.messages.sort((a, b) => a.timestamp - b.timestamp)
  if (MAX_MESSAGES && cache.messages.length > MAX_MESSAGES) cache.messages = cache.messages.slice(-MAX_MESSAGES)
  if (cache.messages.length !== before) indexMessages()
}

// Returns Baileys send options quoting an existing cached message, {} when no
// reply target was requested, or null when the target is unknown.
function quotedSendOptions(jid, replyToMessageId) {
  if (!replyToMessageId) return {}
  const quoted = findMessage(jid, replyToMessageId)
  if (!quoted) return null
  return {
    quoted: quotedReplyEnvelope({
      jid,
      quoted,
      loadRawMessage: () => {
        try {
          const payload = mirrorStore?.loadMessageContent({ jid, id: quoted.id })
          return payload ? deserialize(payload) : null
        } catch (error) {
          logger.warn({ err: error, messageId: quoted.id }, 'Could not load raw quoted content; falling back to cached text')
          return null
        }
      },
    }),
  }
}

// A protocol action (edit, revoke, read receipt) targets a message through
// its original key; only messages still in the mirror can be targeted.
function messageActionKey(jid, message) {
  const key = { remoteJid: jid, id: message.id, fromMe: Boolean(message.fromMe) }
  if (message.participant) key.participant = message.participant
  return key
}

function normalizeLimit(value, fallback = 50, ceiling = 200) {
  const number = Number.parseInt(value || '', 10)
  return Number.isFinite(number) ? Math.min(Math.max(number, 1), ceiling) : fallback
}

function json(response, status, body) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  response.end(JSON.stringify(body, null, 2))
}

// Every new outbound message (send, reply, files, media, scheduled and
// automation sends) goes through this one verified path: the recipient must
// have a WhatsApp device (falling back to its equivalent phone/LID) and the
// server must ack the exact message ID. See verified-send.js.
function deliver(jid, content, options = {}) {
  return verifiedSend({ socket, jid, content, options, logger })
}

function sendFailure(response, error, code) {
  return json(response, 422, { error: code, code: error.code || null, ambiguous: Boolean(error.ambiguous), message: error.message })
}

async function sendIdempotently({ requestId, send }) {
  if (requestId != null && !validOutboundRequestId(requestId)) throw new Error('invalid_send_request_id')
  const outcome = await outboundSender.execute(requestId || null, send)
  if (outcome.pending) return { pending: true, requestId: outcome.requestId }
  return { sent: true, id: outcome.result?.key?.id || null, replayed: outcome.replayed, delivery: outcome.result?.delivery || null }
}

// Creates a group with explicitly resolved people. Like a send, it goes
// through the idempotent outbound store: a lost loopback response must never
// make a retry create a second group, and an ambiguous failure stays pending.
async function createGroupIdempotently({ subject, participants, memberAddMode, requestId }) {
  if (requestId != null && !validOutboundRequestId(requestId)) throw new Error('invalid_send_request_id')
  const outcome = await outboundSender.execute(requestId || null, async () => {
    const requested = await Promise.all(participants.map(async (jid) => ({ jid, aliases: await chatAliases(jid) })))
    let metadata
    try {
      metadata = await socket.groupCreate(subject, creationParticipants(requested))
    } catch (error) {
      throw markAmbiguousCreateFailure(error)
    }
    const summary = createdGroupSummary(metadata, requested, jidNormalizedUser)
    // The group already exists at this point: a failed setting is reported,
    // never turned into a failed (and retryable) creation.
    if (memberAddMode && summary.jid) {
      try {
        await socket.groupMemberAddMode(summary.jid, memberAddMode)
        summary.memberAddMode = memberAddMode
      } catch (error) {
        summary.memberAddModeError = error.message
      }
    }
    return summary
  })
  if (outcome.pending) return { pending: true, requestId: outcome.requestId }
  return { created: true, replayed: outcome.replayed, group: outcome.result }
}

async function loadAliasesForDelivery() {
  try {
    return JSON.parse(await fs.readFile(aliasesPath, 'utf8'))
  } catch (error) {
    if (error.code !== 'ENOENT') logger.warn({ err: error }, 'Could not read aliases; scheduled messages use their stored identity')
    return {}
  }
}

async function resolveScheduledJid(message) {
  const recipient = scheduledRecipient(message, message.alias ? await loadAliasesForDelivery() : {})
  return recipient.phoneJid ? resolveCurrentJid(recipient.phoneJid) : recipient.jid
}

async function dispatchQueue(queue, options = {}) {
  const result = await dispatchScheduledMessages({
    queue,
    canSend: () => connection === 'open' && Boolean(socket?.sendMessage),
    resolveRecipient: resolveScheduledJid,
    send: (message, jid) => sendIdempotently({
      requestId: message.requestId,
      send: () => {
        const messageId = generateMessageIDV2(socket.user?.id)
        scheduledReservedIds.add(messageId)
        return deliver(jid, { text: message.text }, { messageId })
      },
    }),
    notify: (message) => deliveryAlerts.notify(message),
    logger,
    ...options,
  })
  for (const message of result.sent) {
    if (!message.messageId) continue
    scheduledSentIds.set(message.messageId, queue)
    // A receipt can arrive between the server ack and the queue update;
    // carry over whatever the mirror already observed for this message.
    const mirrored = findMessage(message.deliveredJid, message.messageId)
    if (mirrored?.status) recordScheduledReceipt(message.messageId, mirrored.status, mirrored.statusAt)
  }
  return result
}

async function processScheduledMessages() {
  if (!scheduledMessages || scheduledDispatchRunning) return
  scheduledDispatchRunning = true
  try {
    return await dispatchQueue(scheduledMessages)
  } finally {
    scheduledDispatchRunning = false
  }
}

async function processConditionalMessages() {
  if (!conditionalSchedule || conditionalDispatchRunning) return
  conditionalDispatchRunning = true
  try {
    for (const message of await conditionalSchedule.review()) {
      logger.info({ scheduledMessageId: message.id, code: message.cancelReason.code }, 'Canceled a conditional scheduled message: someone wrote first')
      notifyConditional(message).catch((error) => logger.error({ err: error, scheduledMessageId: message.id }, 'Could not deliver a scheduled-message alert'))
    }
    return await dispatchQueue(conditionalSchedule.queue, { ...conditionalSchedule.gate(), notify: notifyConditional })
  } finally {
    conditionalDispatchRunning = false
  }
}

// A conditional message that does not go out is only noticed through its
// alert, so an alert that reached nobody stays visible in the entry.
async function notifyConditional(message) {
  let problem = null
  try {
    if (await deliveryAlerts.notify(message) === 'none') problem = 'no salió: no hay un canal de avisos configurado (wa schedule alerts set)'
  } catch (error) {
    logger.error({ err: error, scheduledMessageId: message.id }, 'Could not deliver a scheduled-message alert')
    problem = `no salió: ${error.message}`
  }
  if (problem) await conditionalSchedule?.queue.recordAlertFailure(message.id, problem)
}

// What a condition needs to trust the mirror. Link health alone can be good
// while the last messages are still inside Baileys or being ingested.
function inboundLink() {
  const flushedAt = Number(cache.sync.pendingNotificationsFlushedAt) || 0
  return {
    connected: connection === 'open' && Boolean(socket?.sendMessage),
    healthy: currentLinkHealth().healthy,
    ingestionHealthy: cache.sync.ingestionHealthy !== false,
    settled: eventBatchesInFlight === 0 && !socket?.ev?.isBuffering?.() && nowSeconds() - flushedAt >= INBOUND_SETTLE_SECONDS,
  }
}

// The oldest time the mirror still keeps: a chat whose newest message is older
// than this was pruned, not missed.
function mirrorRetainedSince(messages, now) {
  const full = MAX_MESSAGES && messages.length >= MAX_MESSAGES
  const oldest = full ? messages.reduce((earliest, message) => Math.min(earliest, Number(message.timestamp) || 0), Infinity) : 0
  return Math.max(now - RETENTION_DAYS * 24 * 60 * 60, oldest)
}

async function recoverScheduledQueue(queue, notify) {
  for (const message of await queue.recoverInterrupted((requestId) => outboundRetryStore.get(requestId))) {
    logger.warn({ scheduledMessageId: message.id, status: message.status }, 'Recovered scheduled message after an interrupted bridge shutdown')
    if (message.status === 'uncertain') notify(message).catch((error) => logger.error({ err: error, scheduledMessageId: message.id }, 'Could not deliver a scheduled-message alert'))
  }
  for (const messageId of await queue.sentMessageIds()) scheduledSentIds.set(messageId, queue)
}

// A damaged file disables conditional messages only; the bridge and the
// ordinary queue keep working.
async function startConditionalSchedule() {
  conditionalSchedule = new ConditionalSchedule({
    queue: new ScheduledMessages(conditionalMessagesPath),
    mirror: () => ({ messages: cache.messages, chats: cache.chats }),
    link: inboundLink,
    isScheduledSend: (messageId) => scheduledReservedIds.has(messageId) || scheduledSentIds.has(messageId),
    retainedSince: mirrorRetainedSince,
    aliasesOf: chatAliases,
    groupOf: async (jid) => (await socket.groupFetchAllParticipating())[jid] || null,
    selfJids: () => [socket?.user?.id, socket?.user?.lid].filter(Boolean),
    resolveJid: resolveScheduledJid,
    logger,
  })
  try {
    await recoverScheduledQueue(conditionalSchedule.queue, notifyConditional)
  } catch (error) {
    conditionalSchedule = null
    logger.error({ err: error }, 'Conditional scheduled messages were disabled; the WhatsApp observer will continue normally')
  }
}

function recordScheduledReceipt(messageId, status, at) {
  if (!scheduledSentIds.has(messageId)) return
  scheduledSentIds.get(messageId).recordReceipt(messageId, status, at)
    .catch((error) => logger.warn({ err: error, messageId }, 'Could not record a receipt for a scheduled message'))
}

async function enqueuePromptAutomation(message) {
  if (!promptAutomations || message.source !== 'live') return
  try {
    await promptAutomations.enqueue(message, { resolveSourceJid: resolveCurrentJid })
  } catch (error) {
    // An automation never compromises live message ingestion. A malformed
    // private automation state is visible through health/CLI and no model is
    // invoked until the user repairs it.
    logger.error({ err: error, messageId: message.id, jid: message.jid }, 'Could not queue prompt automation')
  }
}

async function processPromptAutomations() {
  if (!automationWorker && promptAutomations && agentProfiles && automationCapabilities) {
    automationWorker = new AutomationWorker({ rules: promptAutomations, profiles: agentProfiles,
      capabilities: automationCapabilities, stateDir: stateRoot,
      connected: () => connection === 'open' && Boolean(socket?.sendMessage),
      coverage: chatCoverage, resolveJid: resolveCurrentJid, reviews: automationReviews, human: automationHuman, messages: () => cache.messages, logger })
  }
  await automationWorker?.tick()
}

function listenLocal(server) {
  return new Promise((resolve, reject) => {
    const onStartupError = (error) => {
      server.off('error', onStartupError)
      reject(error)
    }
    server.once('error', onStartupError)
    server.listen(bridgePort(), '127.0.0.1', () => {
      server.off('error', onStartupError)
      server.on('error', (error) => {
        lastError = `Local API error: ${error.message}`
        logger.error({ err: error }, 'Local WhatsApp API error; observer remains alive')
      })
      console.log(`Local WhatsApp API listening on ${bridgeBaseUrl()}`)
      resolve()
    })
  })
}

function installGracefulShutdown(server) {
  let stopping = false
  const shutdown = (signal) => {
    if (stopping) return
    stopping = true
    linkState.clear()
    connection = 'stopping'
    clearTimeout(reconnectTimer)
    automationWorker?.stop()
    Promise.resolve()
      .then(() => clearQrFiles())
      .then(() => saveCache({ full: true }))
      .catch((error) => logger.error({ err: error }, 'Could not persist mirror during shutdown'))
      .finally(() => {
        server.close(() => {
          mirrorStore?.close()
          process.exit(0)
        })
        setTimeout(() => process.exit(0), 5000).unref()
      })
    logger.info({ signal }, 'Stopping WhatsApp observer cleanly')
  }
  process.once('SIGTERM', () => shutdown('SIGTERM'))
  process.once('SIGINT', () => shutdown('SIGINT'))
}

function requestBody(request) {
  return new Promise((resolve, reject) => {
    let body = ''
    request.on('data', (chunk) => { body += chunk })
    request.on('end', () => {
      try { resolve(JSON.parse(body || '{}')) } catch (error) { reject(error) }
    })
    request.on('error', reject)
  })
}

function authorizationFor(request, token) {
  const supplied = request.headers.authorization?.replace(/^Bearer\s+/i, '') || ''
  return automationCapabilities?.authorization(supplied, token) || null
}

function capabilityForbidden(response) {
  return json(response, 403, { error: 'automation_capability_forbidden' })
}

function automationEndpointAllowed(request, url, { isAudioDownload, isImageDownload, isDocumentDownload, isVideoDownload, isStickerDownload, isMessageSend }) {
  return (request.method === 'GET' && ['/resolve', '/coverage', '/messages', '/identities'].includes(url.pathname))
    || (request.method === 'GET' && url.pathname === '/automation/context')
    || (request.method === 'GET' && ['/automation/draft', '/automation/human'].includes(url.pathname))
    || (request.method === 'POST' && ['/automation/decision', '/automation/result', '/automation/draft', '/automation/draft/decision', '/automation/human/ask', '/automation/human/decision'].includes(url.pathname))
    || isAudioDownload || isImageDownload || isDocumentDownload || isVideoDownload || isStickerDownload || isMessageSend
}

async function applyMessageUpdates(updates) {
  let changed = false
  for (const { key, update } of updates || []) {
    const jid = key?.remoteJid
    const id = key?.id
    if (!jid || !id) continue
    try {
      mirrorStore?.recordEvent({
        event: 'messages.update',
        jid,
        messageId: id,
        messageTimestamp: Number(update?.messageTimestamp || 0) || null,
        messageType: Object.keys(update?.message || {})[0] || null,
        detail: {
          hasContent: Boolean(update?.message && Object.keys(update.message).length),
          stubType: update?.messageStubType ?? null,
          status: update?.status ?? null,
        },
      })
      if (update?.status !== undefined && key.fromMe) recordScheduledReceipt(id, update.status, update.messageTimestamp)
      const existing = findMessage(jid, id)
      if (existing && update?.status !== undefined) {
        // Baileys forwards WhatsApp's receipt timestamp in messageTimestamp for
        // direct chats. Fall back only for updates that genuinely omit it.
        const applied = applyDirectStatus(existing, update.status, update.messageTimestamp, nowSeconds())
        if (applied) touchMessage(existing)
        changed = applied || changed
      }
      if (existing && update?.pollUpdates) {
        const applied = applyDecodedPollUpdates(existing, update.pollUpdates)
        if (applied) touchMessage(existing)
        changed = applied || changed
      }
      if (!update?.message || Object.keys(update.message).length === 0) continue
      const raw = {
        key,
        messageTimestamp: update.messageTimestamp || existing?.timestamp || nowSeconds(),
        message: update.message,
        pushName: existing?.pushName || null,
      }
      const ingested = await ingestMessages([raw], 'update')
      changed = changed || ingested
    } catch (error) {
      mirrorStore?.recordEvent({ event: 'messages.update_failed', jid, messageId: id, detail: { error: error.message } })
      logger.error({ err: error, jid, messageId: id }, 'Could not apply WhatsApp message update; bridge remains connected')
    }
  }
  return changed
}

async function applyReceiptUpdates(updates) {
  let changed = false
  for (const { key, receipt } of updates || []) {
    const jid = key?.remoteJid
    const id = key?.id
    if (!jid || !id) continue
    try {
      mirrorStore?.recordEvent({ event: 'message-receipt.update', jid, messageId: id, detail: { participant: receipt?.userJid || null, receiptTimestamp: Number(receipt?.receiptTimestamp || 0) || null, readTimestamp: Number(receipt?.readTimestamp || 0) || null, playedTimestamp: Number(receipt?.playedTimestamp || 0) || null } })
      if (receipt?.readTimestamp || receipt?.playedTimestamp) recordScheduledReceipt(id, receipt.playedTimestamp ? RECEIPT_STATUS.PLAYED : RECEIPT_STATUS.READ, receipt.playedTimestamp || receipt.readTimestamp)
      else if (receipt?.receiptTimestamp) recordScheduledReceipt(id, RECEIPT_STATUS.DELIVERY_ACK, receipt.receiptTimestamp)
      const message = findMessage(jid, id)
      const applied = applyReceipt(message, receipt)
      if (applied) touchMessage(message)
      changed = applied || changed
    } catch (error) {
      mirrorStore?.recordEvent({ event: 'message-receipt.update_failed', jid, messageId: id, detail: { error: error.message } })
      logger.error({ err: error, jid, messageId: id }, 'Could not apply WhatsApp receipt update; bridge remains connected')
    }
  }
  return changed
}

async function applyReactionUpdates(updates) {
  let changed = false
  for (const { key, reaction } of updates || []) {
    const jid = key?.remoteJid
    const id = key?.id
    if (!jid || !id) continue
    try {
      mirrorStore?.recordEvent({ event: 'messages.reaction', jid, messageId: id, detail: { emoji: reaction?.text || null, participant: reaction?.key?.participant || (reaction?.key?.fromMe ? 'self' : reaction?.key?.remoteJid || null) } })
      const message = findMessage(jid, id)
      const applied = applyReaction(message, reaction)
      if (applied) touchMessage(message)
      changed = applied || changed
    } catch (error) {
      mirrorStore?.recordEvent({ event: 'messages.reaction_failed', jid, messageId: id, detail: { error: error.message } })
      logger.error({ err: error, jid, messageId: id }, 'Could not apply WhatsApp reaction update; bridge remains connected')
    }
  }
  return changed
}

async function removeMessageMedia(message) {
  const files = [
    [audioEnvelopeDir, message.audioRef], [imageEnvelopeDir, message.imageRef], [documentEnvelopeDir, message.documentRef], [videoEnvelopeDir, message.videoRef], [stickerEnvelopeDir, message.stickerRef],
  ]
  await Promise.all(files.filter(([, filename]) => filename).map(([directory, filename]) => fs.rm(path.join(directory, filename), { force: true })))
  await Promise.all([downloadedAudioDir, downloadedImageDir, downloadedDocumentDir, downloadedVideoDir, downloadedStickerDir].map(async (directory) => {
    const entries = await fs.readdir(directory).catch(() => [])
    await Promise.all(entries.filter((filename) => filename.startsWith(message.id)).map((filename) => fs.rm(path.join(directory, filename), { force: true })))
  }))
}

async function applyMessageDeletes(deletion) {
  let changed = false
  const markDeleted = async (message) => {
    if (!message || message.deleted) return
    await removeMessageMedia(message)
    message.deleted = true
    message.deletedAt = nowSeconds()
    message.originalType = message.type
    message.type = 'revokedMessage'
    message.text = ''
    message.audioRef = null
    message.imageRef = null
    message.documentRef = null
    message.videoRef = null
    message.stickerRef = null
    touchMessage(message)
    changed = true
  }
  if (deletion?.all && deletion?.jid) {
    for (const message of cache.messages.filter((item) => item.jid === deletion.jid)) await markDeleted(message)
    mirrorStore?.recordEvent({ event: 'messages.delete_all', jid: deletion.jid })
    return changed
  }
  for (const key of deletion?.keys || []) {
    const message = findMessage(key.remoteJid, key.id)
    await markDeleted(message)
    mirrorStore?.recordEvent({ event: 'messages.delete', jid: key.remoteJid || null, messageId: key.id || null })
  }
  return changed
}

function appendGroupEvent(event) {
  if (!event?.groupJid) return false
  const item = { id: crypto.randomUUID(), timestamp: nowSeconds(), ...event }
  cache.groupEvents.push(item)
  const cutoff = nowSeconds() - (RETENTION_DAYS * 24 * 60 * 60)
  cache.groupEvents = cache.groupEvents.filter((entry) => entry.timestamp >= cutoff).slice(-2000)
  mirrorStore?.recordEvent({ event: `group.${event.kind}`, jid: event.groupJid, detail: { participant: event.participant || null, author: event.author || null, action: event.action || null } })
  return true
}

function applyGroupMetadataUpdates(updates, kind) {
  let changed = false
  for (const update of updates || []) {
    const groupJid = update.id
    if (!groupJid) continue
    changed = appendGroupEvent({ groupJid, kind, action: null, subject: update.subject || null }) || changed
  }
  return changed
}

function recordCalls(calls) {
  let changed = false
  for (const call of calls || []) {
    const event = {
      id: call.id || crypto.randomUUID(),
      timestamp: Number(call.date ? new Date(call.date).getTime() / 1000 : nowSeconds()) || nowSeconds(),
      chatId: call.chatId || null,
      groupJid: call.groupJid || null,
      from: call.from || null,
      callerPn: call.callerPn || null,
      status: call.status || null,
      video: Boolean(call.isVideo),
      group: Boolean(call.isGroup),
      offline: Boolean(call.offline),
      latencyMs: Number(call.latencyMs || 0) || null,
    }
    const index = cache.callEvents.findIndex((item) => item.id === event.id)
    if (index >= 0) cache.callEvents[index] = { ...cache.callEvents[index], ...event }
    else cache.callEvents.push(event)
    mirrorStore?.recordEvent({ event: 'call', jid: event.chatId || event.groupJid || event.from, messageId: event.id, detail: { status: event.status, video: event.video, group: event.group } })
    changed = true
  }
  const cutoff = nowSeconds() - (RETENTION_DAYS * 24 * 60 * 60)
  cache.callEvents = cache.callEvents.filter((event) => event.timestamp >= cutoff).slice(-2000)
  return changed
}

function mergeChat(chat) {
  if (!chat?.id) return false
  const previous = cache.chats[chat.id] || {}
  const remoteLastTimestamp = Number(chat.conversationTimestamp || 0)
  cache.chats[chat.id] = {
    ...previous,
    ...chat,
    jid: chat.id,
    name: chat.name || previous.name || null,
    lastTimestamp: Math.max(Number(previous.lastTimestamp || 0), remoteLastTimestamp),
    remoteLastTimestamp: Math.max(Number(previous.remoteLastTimestamp || 0), remoteLastTimestamp),
  }
  return true
}

function mergeContact(contact) {
  if (!contact?.id) return false
  const previous = cache.contacts[contact.id] || {}
  cache.contacts[contact.id] = {
    ...previous,
    id: contact.id,
    name: contact.name || contact.notify || contact.verifiedName || previous.name || null,
  }
  return true
}

async function handleHistorySet({ messages, chats, contacts, syncType, peerDataRequestSessionId }) {
  for (const chat of chats || []) mergeChat(chat)
  for (const contact of contacts || []) mergeContact(contact)
  cache.sync.lastHistorySyncAt = nowSeconds()
  cache.sync.lastHistorySyncType = syncType ?? null
  await ingestMessages(messages || [], 'history')
  cache.sync.lastPersistedAt = nowSeconds()
  await saveCache()
  // An on-demand set answers the single request wa backfill has in flight.
  if (syncType === proto.HistorySync.HistorySyncType.ON_DEMAND) {
    const jids = new Set([...(messages || []).map((raw) => raw?.key?.remoteJid), ...(chats || []).map((chat) => chat?.id)].filter(Boolean).map((jid) => jidNormalizedUser(jid)))
    historyBackfill?.notifyOnDemand({ sessionId: peerDataRequestSessionId || null, jids: [...jids] })
  }
}

// WhatsApp suppresses phone push notifications while a companion looks like
// the client the user is reading — that is decided by PRESENCE, not by the
// active/passive delivery mode. Marking presence unavailable keeps phone
// notifications flowing while the connection stays active, so messages are
// pushed in real time. (A passive delivery mode also preserved notifications
// but made the server batch message delivery every ~5 minutes.)
async function markPresenceUnavailable() {
  try {
    await socket.sendPresenceUpdate('unavailable')
    cache.sync.presenceUnavailableAssertedAt = nowSeconds()
    cache.sync.passiveModeAssertedAt = null
    logger.info('Marked presence unavailable so phone notifications keep arriving')
  } catch (error) {
    cache.sync.presenceUnavailableAssertedAt = null
    logger.warn({ err: error }, 'Could not mark presence unavailable')
  }
}

async function handleConnectionUpdate({ connection: next, lastDisconnect, qr, receivedPendingNotifications }) {
  if (receivedPendingNotifications) {
    // WhatsApp finished replaying this connection's offline queue: from here a
    // chat without new events is current, not unobserved.
    Object.assign(cache.sync, offlineQueueFlushed(cache.sync, nowSeconds()))
    await saveCache()
    console.log(JSON.stringify({ event: 'link.offline_flushed' }))
  }
  if (qr && next !== 'open' && next !== 'close') {
    linkState.publish(linkState.generation, qr)
    await clearQrFiles()
    console.log(JSON.stringify({ event: 'link.qr', expiresAt: linkState.pending(connection)?.expiresAt }))
  }
  if (next === 'open') {
    linkState.clear()
    authRegistered = true
    pairingRestarts = 0
    connection = 'open'
    lastError = null
    reconnectDelayMs = INITIAL_RECONNECT_DELAY_MS
    await markPresenceUnavailable()
    Object.assign(cache.sync, linkOpened(cache.sync, nowSeconds()))
    cache.sync.ingestionHealthy = true
    await saveCache()
    await clearQrFiles()
    console.log('WhatsApp bridge connected (read-only).')
  }
  if (next === 'close') {
    linkState.clear()
    await clearQrFiles()
    const statusCode = new Boom(lastDisconnect?.error)?.output?.statusCode
    connection = statusCode === DisconnectReason.loggedOut ? 'logged_out' : 'disconnected'
    lastError = statusCode ? `WhatsApp disconnect (${statusCode})` : 'WhatsApp disconnected'
    Object.assign(cache.sync, linkClosed(cache.sync, nowSeconds(), { statusCode, error: lastDisconnect?.error }))
    cache.sync.ingestionHealthy = false
    await saveCache()
    const retry = shouldReconnect({ registered: authRegistered, statusCode, pairingRestarts })
    const { unackedClass, unackedType } = cache.sync.recentDisconnects.at(-1)
    console.log(JSON.stringify({ event: 'link.closed', statusCode, unackedClass, unackedType, registered: authRegistered, retry }))
    if (retry) {
      if (!authRegistered) pairingRestarts++
      scheduleReconnect({ pairing: !authRegistered })
    } else console.error('Link stopped. Authentication and cache preserved; inspect wa doctor before a manual restart.')
  }
}

function currentLinkHealth() {
  return assessLinkHealth({ connection, sync: cache.sync, now: nowSeconds() })
}

// One owner alert when the link stops delivering and one when it recovers,
// through the same channel as scheduled-message alerts (wa schedule alerts).
// The alert state lives in cache.sync, so a daemon restart never repeats it.
let linkHealthCheckRunning = false
async function checkLinkHealth() {
  if (linkHealthCheckRunning) return
  linkHealthCheckRunning = true
  try {
    const now = nowSeconds()
    const health = assessLinkHealth({ connection, sync: cache.sync, now })
    const previous = cache.sync.linkHealthAlert || {}
    const next = await tickLinkAlert({ state: previous, health, now, notify: (alert) => deliveryAlerts.notifyLink(alert) })
    if (JSON.stringify(next) === JSON.stringify(previous)) return
    cache.sync.linkHealthAlert = next
    const alerted = Boolean(next.lastAlertAt) && next.lastAlertAt !== (previous.lastAlertAt || null)
    const alertFailed = Boolean(next.lastAlertError) && next.lastAlertError !== (previous.lastAlertError || null)
    if (next.open !== Boolean(previous.open) || alerted || alertFailed) {
      console.log(JSON.stringify({ event: 'link.health', status: health.status, reasons: health.reasons, alertOpen: next.open, alerted, alertError: next.lastAlertError || undefined }))
    }
    await saveCache()
  } catch (error) {
    logger.error({ err: error }, 'Could not evaluate link health')
  } finally {
    linkHealthCheckRunning = false
  }
}

const INITIAL_RECONNECT_DELAY_MS = 3000
const MAX_RECONNECT_DELAY_MS = 5 * 60 * 1000
let reconnectDelayMs = INITIAL_RECONNECT_DELAY_MS

// Established sessions retry transient failures with backoff. Initial linking
// stops after a failed attempt, apart from the required pair-success restart.
function scheduleReconnect({ pairing = false } = {}) {
  if (!authRegistered && !pairing) return
  clearTimeout(reconnectTimer)
  const delayMs = reconnectDelayMs
  reconnectDelayMs = Math.min(reconnectDelayMs * 2, MAX_RECONNECT_DELAY_MS)
  reconnectTimer = setTimeout(async () => {
    try {
      await connect()
    } catch (error) {
      lastError = `Reconnect failed: ${error.message}`
      logger.error({ err: error }, 'Could not reconnect to WhatsApp; retrying with backoff')
      scheduleReconnect()
    }
  }, delayMs)
}

let chatNamesRepaired = false

async function connect() {
  clearTimeout(reconnectTimer)
  const generation = linkState.begin()
  await clearQrFiles()
  connection = 'connecting'
  const { state, saveCreds } = await useMultiFileAuthState(authDir)
  authRegistered = hasEstablishedSession(state.creds)
  if (!chatNamesRepaired) {
    chatNamesRepaired = true
    const repairs = repairedChatNames({ chats: cache.chats, messages: cache.messages, contacts: cache.contacts, ownName: state.creds.me?.name || null })
    for (const repair of repairs) {
      cache.chats[repair.jid] = { ...cache.chats[repair.jid], name: repair.name }
      mirrorStore?.recordEvent({ event: 'chat.name_repaired', jid: repair.jid })
    }
    if (repairs.length) {
      console.log(`Repaired ${repairs.length} chat name(s) that carried the account owner's own display name.`)
      await saveCache()
    }
  }
  // Resolved once per process and refreshed every six hours: reconnects
  // (including the restart right after a QR scan) do not wait on the network.
  if (!linkVersion || linkVersion.resolvedAt < Date.now() - (6 * 60 * 60 * 1000)) {
    linkVersion = { ...await resolveWaVersion({
      fetchWeb: () => fetchLatestWaWebVersion({ signal: AbortSignal.timeout(VERSION_TIMEOUT_MS) }),
      fetchBaileys: () => fetchLatestBaileysVersion({ signal: AbortSignal.timeout(VERSION_TIMEOUT_MS) }),
      bundled: DEFAULT_CONNECTION_CONFIG.version,
    }), resolvedAt: Date.now() }
  }
  const { version, source: versionSource, failures: versionFailures } = linkVersion
  cache.sync.linkVersion = { version, source: versionSource }
  console.log(JSON.stringify({ event: 'link.start', node: process.version, version, versionSource, versionFailures: versionFailures.length ? versionFailures : undefined, browser: 'macOS/Chrome', registered: authRegistered, syncFullHistory: historyPolicy.syncFullHistory }))
  socket = makeWASocket({
    version,
    auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, logger) },
    logger,
    ...linkOptions(historyPolicy),
    qrTimeout: 60000,
    markOnlineOnConnect: false,
    getMessage: getMessageFromMirror,
    msgRetryCounterCache,
  })
  // Baileys rc14 never acks the new <status> stanza; an unacked one stalls the
  // offline queue and ends the stream every ~50 minutes (status-stanza-ack.js).
  const bridgeAcksStatus = ackStatusStanzas(socket, {
    logger,
    onAck: () => {
      cache.sync.statusStanzasAcked = (Number(cache.sync.statusStanzasAcked) || 0) + 1
      cache.sync.lastStatusStanzaAckedAt = nowSeconds()
    },
  })
  cache.sync.statusStanzaAck = bridgeAcksStatus ? 'bridge' : baileysHandlesStatusStanzas(socket) ? 'baileys' : 'unavailable'

  const persistIf = async (changed) => {
    if (!changed) return
    cache.sync.lastPersistedAt = nowSeconds()
    await saveCache()
  }
  const handlers = [
    ['creds.update', () => saveCreds()],
    ['connection.update', (update) => handleConnectionUpdate(update)],
    ['messaging-history.set', (history) => handleHistorySet(history)],
    ['messaging-history.status', async (status) => {
      cache.sync.historySync = { ...status, observedAt: nowSeconds() }
      await saveCache()
    }],
    ['chats.upsert', async (chats) => { if (chats.map(mergeChat).some(Boolean)) await saveCache() }],
    ['chats.update', async (chats) => { if (chats.map(mergeChat).some(Boolean)) await saveCache() }],
    ['contacts.upsert', async (contacts) => { if (contacts.map(mergeContact).some(Boolean)) await saveCache() }],
    ['contacts.update', async (contacts) => { if (contacts.map(mergeContact).some(Boolean)) await saveCache() }],
    ['messages.upsert', async (upsert) => {
      lastLiveMessageAt = nowSeconds()
      // Only answers to resends that wa backfill requested are past messages.
      // Baileys also asks the phone to resend fresh live messages it could not
      // decrypt; those answers carry a requestId too and must stay live.
      const messages = upsert.messages || []
      const repaired = upsert.requestId ? messages.filter((raw) => historyBackfill?.takeResendAnswer(raw?.key?.id)) : []
      const live = repaired.length ? messages.filter((raw) => !repaired.includes(raw)) : messages
      const changed = (repaired.length ? await ingestMessages(repaired, 'repair') : false) | (await ingestMessages(live, 'live'))
      cache.sync.ingestionHealthy = true
      cache.sync.lastIngestError = null
      cache.sync.lastPersistedAt = nowSeconds()
      if (changed) await saveCache()
    }],
    ['messages.update', async (updates) => persistIf(await applyMessageUpdates(updates))],
    ['message-receipt.update', async (updates) => persistIf(await applyReceiptUpdates(updates))],
    ['messages.reaction', async (reactions) => persistIf(await applyReactionUpdates(reactions))],
    ['messages.delete', async (deletion) => persistIf(await applyMessageDeletes(deletion))],
    ['group-participants.update', async (update) => { if (applyGroupParticipantUpdates(update, appendGroupEvent)) await saveCache() }],
    ['groups.update', async (updates) => { if (applyGroupMetadataUpdates(updates, 'metadata_update')) await saveCache() }],
    ['groups.upsert', async (groups) => { if (applyGroupMetadataUpdates(groups, 'metadata_upsert')) await saveCache() }],
    ['group.join-request', async (update) => {
      if (appendGroupEvent({ groupJid: update.id, kind: 'join_request', action: update.action || null, participant: update.participant || null, author: update.author || null })) await saveCache()
    }],
    ['group.member-tag.update', async (update) => {
      if (appendGroupEvent({ groupJid: update.groupId, kind: 'member_tag', action: update.label || null, participant: update.participant || null })) await saveCache()
    }],
    ['call', async (calls) => { if (recordCalls(calls)) await saveCache() }],
  ]

  socket.ev.process(async (events) => {
    if (generation !== linkState.generation) return
    eventBatchesInFlight += 1
    try {
      await processEventBatch(events, handlers, async (event, error) => {
        cache.sync.ingestionHealthy = false
        cache.sync.lastIngestError = `${event}: ${error.message}`
        await saveCache().catch(() => {})
        logger.error({ err: error, event }, 'Could not process a WhatsApp event; the rest of the batch continues')
      })
    } finally {
      eventBatchesInFlight -= 1
    }
  })
}

async function main() {
  await ensurePrivateDir(authDir)
  await ensurePrivateDir(dataDir)
  historyPolicy = await loadHistoryPolicy(dataDir)
  RETENTION_DAYS = historyPolicy.retentionDays
  MAX_MESSAGES = historyPolicy.maxMessages
  await ensurePrivateDir(audioEnvelopeDir)
  await ensurePrivateDir(downloadedAudioDir)
  await ensurePrivateDir(imageEnvelopeDir)
  await ensurePrivateDir(downloadedImageDir)
  await ensurePrivateDir(documentEnvelopeDir)
  await ensurePrivateDir(downloadedDocumentDir)
  await ensurePrivateDir(videoEnvelopeDir)
  await ensurePrivateDir(downloadedVideoDir)
  await ensurePrivateDir(stickerEnvelopeDir)
  await ensurePrivateDir(downloadedStickerDir)
  mirrorStore = new MirrorStore(mirrorPath, { retentionDays: RETENTION_DAYS })
  historyBackfill = new HistoryBackfill({
    fetchHistory: (count, key, timestampMs) => {
      if (connection !== 'open' || !socket?.fetchMessageHistory) throw new Error('not_connected')
      // Resolves to the request's message ID, matched against the answer's
      // peerDataRequestSessionId.
      return socket.fetchMessageHistory(count, key, timestampMs)
    },
    requestResend: (key, data) => {
      if (connection !== 'open' || !socket?.requestPlaceholderResend) throw new Error('not_connected')
      return socket.requestPlaceholderResend(key, data)
    },
    chats: () => {
      const latest = new Map()
      for (const message of cache.messages) latest.set(message.jid, Math.max(latest.get(message.jid) || 0, Number(message.timestamp) || 0))
      return [...latest].map(([jid, latestAt]) => ({ jid, latestAt }))
    },
    messagesFor: async (jid) => {
      const aliases = new Set(await chatAliases(jid))
      return cache.messages.filter((message) => aliases.has(message.jid))
    },
    undecrypted: () => cache.messages.filter(isUndecryptedPlaceholder),
    aliasesFor: (jid) => chatAliases(jid),
    logger,
  })
  msgRetryCounterCache = mirrorStore.createRetryCache('message-retry', { ttlSeconds: 60 * 60 })
  outboundRetryStore = mirrorStore.createRetryCache('outbound-send', { ttlSeconds: 24 * 60 * 60 })
  outboundSender = new IdempotentSender({ store: outboundRetryStore })
  scheduledMessages = new ScheduledMessages(scheduledMessagesPath)
  await recoverScheduledQueue(scheduledMessages, (message) => deliveryAlerts.notify(message))
  await startConditionalSchedule()
  try {
    promptAutomations = new PromptAutomationRules(promptAutomationsPath)
    agentProfiles = new AgentProfiles(path.join(dataDir, 'agent-profiles.json'))
    const recoveredPromptAutomations = await promptAutomations.recoverInterrupted()
    automationReviews = new AutomationReviews(promptAutomations, {
      connected: () => connection === 'open' && cache.sync.ingestionHealthy !== false && Boolean(socket?.sendMessage),
      coverage: chatCoverage, resolveJid: resolveCurrentJid,
      transport: (jid, text, messageId) => deliver(jid, { text }, { messageId }), logger,
    })
    await automationReviews.recover()
    automationHuman = new AutomationHuman(promptAutomations, { logger })
    for (const batch of recoveredPromptAutomations) logger.warn({ automationRule: batch.ruleName, batchId: batch.id, status: batch.status }, 'Recovered interrupted prompt automation without retrying it')
  } catch (error) {
    promptAutomations = null
    promptAutomationDisabledReason = `Prompt automations are disabled because their private state needs repair: ${error.message}`
    logger.error({ err: error }, 'Prompt automations were disabled; the WhatsApp observer will continue normally')
  }
  cache = mirrorStore.load()
  if (mirrorStore.isEmpty()) cache = await readJson(cachePath, cache)
  ensureCacheShape()
  indexMessages()
  markBridgeProcessStarted()
  pruneMessages()
  await saveCache()
  await prunePrivateMedia()
  // The retention window must also hold on a long-running daemon, not only
  // across restarts: sweep cached media and mirror cutoffs periodically.
  setInterval(() => {
    pruneMessages()
    Promise.resolve()
      .then(() => prunePrivateMedia())
      .then(() => saveCache({ full: true }))
      .catch((error) => logger.warn({ err: error }, 'Periodic retention sweep failed'))
  }, 6 * 60 * 60 * 1000).unref()
  setInterval(() => {
    processScheduledMessages().catch((error) => logger.error({ err: error }, 'Could not process scheduled WhatsApp messages'))
    processConditionalMessages().catch((error) => logger.error({ err: error }, 'Could not process conditional scheduled WhatsApp messages'))
  }, 15 * 1000).unref()
  setInterval(() => {
    processPromptAutomations().catch((error) => logger.error({ err: error }, 'Could not process prompt automations'))
  }, 1000).unref()
  setInterval(() => { checkLinkHealth() }, 60 * 1000).unref()
  const token = await loadToken()
  automationCapabilities = new AutomationCapabilities()

  const server = http.createServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1')
    const isAudioDownload = request.method === 'POST' && url.pathname === '/audio/download'
    const isImageDownload = request.method === 'POST' && url.pathname === '/images/download'
    const isDocumentDownload = request.method === 'POST' && url.pathname === '/documents/download'
    const isVideoDownload = request.method === 'POST' && url.pathname === '/videos/download'
    const isStickerDownload = request.method === 'POST' && url.pathname === '/stickers/download'
    const isMessageReaction = request.method === 'POST' && url.pathname === '/messages/react'
    const isMessageSend = request.method === 'POST' && url.pathname === '/messages/send'
    const isMessageEdit = request.method === 'POST' && url.pathname === '/messages/edit'
    const isMessageRevoke = request.method === 'POST' && url.pathname === '/messages/revoke'
    const isMessageRead = request.method === 'POST' && url.pathname === '/messages/read'
    const isDocumentSend = request.method === 'POST' && url.pathname === '/documents/send'
    const isMediaSend = request.method === 'POST' && url.pathname === '/media/send'
    const isAutomationWrite = request.method === 'POST' && ['/automation/decision', '/automation/result', '/automation/preview', '/automation/trigger', '/automation/draft', '/automation/draft/decision', '/automation/human/ask', '/automation/human/decision'].includes(url.pathname)
    const isGroupsList = request.method === 'GET' && url.pathname === '/groups'
    const isGroupCreate = request.method === 'POST' && url.pathname === '/groups/create'
    const isGroupPhoto = request.method === 'POST' && url.pathname === '/groups/photo'
    const isGroupMemberAddMode = request.method === 'POST' && url.pathname === '/groups/member-add-mode'
    const isContactPhoto = request.method === 'POST' && url.pathname === '/contacts/photo'
    const isScheduledCreate = request.method === 'POST' && url.pathname === '/scheduled'
    const isBackfillWrite = ['POST', 'DELETE'].includes(request.method) && url.pathname === '/history/backfill'
    if (request.method !== 'GET' && !isAudioDownload && !isImageDownload && !isDocumentDownload && !isVideoDownload && !isStickerDownload && !isMessageReaction && !isMessageSend && !isMessageEdit && !isMessageRevoke && !isMessageRead && !isDocumentSend && !isMediaSend && !isGroupCreate && !isGroupPhoto && !isGroupMemberAddMode && !isContactPhoto && !isAutomationWrite && !isBackfillWrite && !isScheduledCreate) return json(response, 405, { error: 'method_not_allowed' })
    if (url.pathname === '/health') {
      // Canary for WhatsApp payload drift: a rising unknown-type share means
      // the provider changed message shapes without breaking any Baileys API.
      const unknownTypeMessages = cache.messages.reduce((count, message) => count + (message.type === 'unknown' ? 1 : 0), 0)
      const undecryptedMessages = cache.messages.reduce((count, message) => count + (isUndecryptedPlaceholder(message) ? 1 : 0), 0)
      const backfill = historyBackfill?.status()
      const linkHealth = currentLinkHealth()
      return json(response, 200, {
        connection, healthy: linkHealth.healthy, lastError, qrPending: Boolean(linkState.pending(connection)), allowExplicitSend: true, cachedMessages: cache.messages.length, unknownTypeMessages, undecryptedMessages,
        ...cache.sync,
        // A stalled offline queue means messages are not arriving even though
        // no handler failed: never report ingestion as healthy then.
        ingestionHealthy: cache.sync.ingestionHealthy !== false && !linkHealth.reasons.includes('offline_queue_not_flushed'),
        linkHealth,
        lastLiveMessageAt, historyPolicy, retentionDays: RETENTION_DAYS, storage: 'sqlite',
        mirror: mirrorStore?.stats() || null,
        backfill: backfill ? { running: backfill.running, phase: backfill.phase, result: backfill.result, error: backfill.error, requests: backfill.requests, chatsDone: backfill.chats.done, chatsTotal: backfill.chats.total, finishedAt: backfill.finishedAt } : null,
        automation: { promptAutomations: promptAutomations ? 'ready' : 'disabled', detail: promptAutomationDisabledReason },
      })
    }
    const authorization = authorizationFor(request, token)
    if (!authorization) return json(response, 401, { error: 'unauthorized' })
    if (authorization.kind === 'automation' && !automationEndpointAllowed(request, url, { isAudioDownload, isImageDownload, isDocumentDownload, isVideoDownload, isStickerDownload, isMessageSend })) return capabilityForbidden(response)
    if (url.pathname.startsWith('/automation/')) {
      Promise.resolve().then(async () => {
        if (!promptAutomations) return json(response, 503, { error: 'automations_disabled' })
        if (url.pathname === '/automation/trigger' && request.method === 'POST') {
          if (authorization.kind !== 'full') return capabilityForbidden(response)
          const { name, key, reason } = await requestBody(request)
          const rule = await promptAutomations.get(name)
          if (!rule) throw new Error('Unknown automation rule.')
          const jid = await resolveCurrentJid(rule.sourceOriginalJid)
          if (!chatCoverage(jid).fresh) throw new Error('Trigger requires fresh source coverage.')
          return json(response, 200, await promptAutomations.trigger(name, key, reason, jid))
        }
        if (url.pathname === '/automation/preview' && request.method === 'POST') {
          if (authorization.kind !== 'full') return capabilityForbidden(response)
          const { name, messageIds } = await requestBody(request)
          const rule = await promptAutomations.get(name)
          if (!rule) throw new Error('Unknown automation rule.')
          const jid = await resolveCurrentJid(rule.sourceOriginalJid)
          if (!chatCoverage(jid).fresh) throw new Error('Preview requires fresh source coverage.')
          if (!Array.isArray(messageIds) || !messageIds.every((id) => findMessage(jid, id))) throw new Error('Every preview ID must exist in the configured source chat.')
          return json(response, 200, await promptAutomations.preview(name, messageIds, jid))
        }
        if (authorization.kind !== 'automation' || !authorization.batchId || !authorization.runId) return capabilityForbidden(response)
        if (url.pathname === '/automation/human' && request.method === 'GET' && ['execute', 'clarify'].includes(authorization.stage)) {
          const after = url.searchParams.has('after') ? Number(url.searchParams.get('after')) : null
          return json(response, 200, await automationHuman.context(authorization.batchId, authorization.runId, after, Number(url.searchParams.get('sourceAfter') || 0)))
        }
        if (url.pathname === '/automation/human/ask' && request.method === 'POST' && authorization.stage === 'execute') {
          return json(response, 200, await automationHuman.ask(authorization.batchId, authorization.runId, await requestBody(request)))
        }
        if (url.pathname === '/automation/human/decision' && request.method === 'POST' && authorization.stage === 'clarify') {
          return json(response, 200, await automationHuman.decide(authorization.batchId, authorization.runId, await requestBody(request)))
        }
        if (url.pathname === '/automation/draft' && request.method === 'GET' && authorization.stage === 'review') {
          await promptAutomations.assertRun(authorization.batchId, authorization.runId)
          return json(response, 200, await automationReviews.context(authorization.batchId))
        }
        if (url.pathname === '/automation/draft' && request.method === 'POST' && authorization.stage === 'execute') {
          const { text, reason } = await requestBody(request)
          const { rule } = await promptAutomations.assertRun(authorization.batchId, authorization.runId)
          const jid = await resolveCurrentJid(rule.destinationOriginalJid)
          return json(response, 200, await automationReviews.submit(authorization.batchId, authorization.runId, { text, reason, jid }))
        }
        if (url.pathname === '/automation/draft/decision' && request.method === 'POST' && authorization.stage === 'review') {
          return json(response, 200, await automationReviews.decide(authorization.batchId, authorization.runId, await requestBody(request)))
        }
        if (url.pathname === '/automation/context' && request.method === 'GET') {
          const batch = (await promptAutomations.load()).batches.find((item) => item.id === authorization.batchId)
          return json(response, 200, await promptAutomations.context(batch.ruleId))
        }
        if (url.pathname === '/automation/decision' && request.method === 'POST' && authorization.stage === 'judge') {
          const { route, reason } = await requestBody(request)
          return json(response, 200, await promptAutomations.decide(authorization.batchId, authorization.runId, route, reason))
        }
        if (url.pathname === '/automation/result' && request.method === 'POST' && authorization.stage === 'execute') {
          const { outcome, summary, resumeAfter } = await requestBody(request)
          return json(response, 200, await promptAutomations.report(authorization.batchId, authorization.runId, outcome, summary, resumeAfter))
        }
        return capabilityForbidden(response)
      }).catch((error) => json(response, 422, { error: 'automation_operation_failed', message: error.message }))
      return
    }
    if (request.method === 'GET' && url.pathname === '/qr') {
      response.setHeader('Cache-Control', 'no-store')
      const pending = linkState.pending(connection)
      return json(response, pending ? 200 : 409, pending || { error: 'no_live_qr' })
    }
    if (request.method === 'GET' && url.pathname === '/snapshot') return json(response, 200, cache)
    if (request.method === 'GET' && url.pathname === '/resolve') {
      const jid = url.searchParams.get('jid')
      if (!jid) return json(response, 400, { error: 'jid_required' })
      if (!automationCapabilities.canResolve(authorization, jid)) return capabilityForbidden(response)
      resolveCurrentJid(jid)
        .then((resolvedJid) => json(response, 200, { requestedJid: jid, jid: resolvedJid, remapped: resolvedJid !== jid }))
        .catch((error) => json(response, 422, { error: 'jid_resolution_failed', message: error.message }))
      return
    }
    if (isGroupsList) {
      if (!socket?.groupFetchAllParticipating) return json(response, 503, { error: 'whatsapp_not_connected' })
      socket.groupFetchAllParticipating()
        .then((groups) => {
          const requestedJid = url.searchParams.get('jid')
          const values = Object.values(groups)
          const group = requestedJid ? values.find((item) => item.id === requestedJid) : null
          if (requestedJid && !group) return json(response, 404, { error: 'group_not_found' })
          return json(response, 200, requestedJid ? {
            group: {
              jid: group.id,
              subject: group.subject || null,
              desc: group.desc || null,
              selfJid: socket.user?.id || null,
              memberAddMode: group.memberAddMode ? 'all_member_add' : 'admin_add',
              participants: (group.participants || []).map((participant) => ({
                jid: participant.id,
                admin: participant.admin || null,
                phoneNumber: participant.phoneNumber || null,
                lid: participant.lid || null,
                name: participantName(participant),
              })),
            },
          } : { groups: values.map((group) => ({
            jid: group.id,
            subject: group.subject || null,
            desc: group.desc || null,
            participantCount: group.participants?.length || 0,
          })) })
        })
        .catch((error) => json(response, 422, { error: 'groups_fetch_failed', message: error.message }))
      return
    }
    if (isGroupCreate) {
      requestBody(request).then(async (body) => {
        const valid = validateGroupCreate(body)
        if (valid.error) return json(response, 400, { error: valid.error })
        if (connection !== 'open' || !socket?.groupCreate) return json(response, 503, { error: 'whatsapp_not_connected' })
        const result = await createGroupIdempotently({ ...valid, requestId: body.requestId })
        json(response, result.pending ? 202 : 200, result)
      }).catch((error) => sendFailure(response, error, 'group_create_failed'))
      return
    }
    if (isGroupMemberAddMode) {
      requestBody(request).then(async (body) => {
        const valid = validateMemberAddMode(body)
        if (valid.error) return json(response, 400, { error: valid.error })
        if (connection !== 'open' || !socket?.groupMemberAddMode) return json(response, 503, { error: 'whatsapp_not_connected' })
        await socket.groupMemberAddMode(valid.jid, valid.mode)
        json(response, 200, { updated: true, jid: valid.jid, memberAddMode: valid.mode })
      }).catch((error) => json(response, 422, { error: 'member_add_mode_failed', message: error.message }))
      return
    }
    if (isGroupPhoto) {
      requestBody(request).then(async (body) => {
        const valid = validateGroupPhoto(body)
        if (valid.error) return json(response, 400, { error: valid.error })
        if (connection !== 'open' || !socket?.updateProfilePicture) return json(response, 503, { error: 'whatsapp_not_connected' })
        const image = await fs.readFile(valid.filePath)
        if (!image.length || image.length > GROUP_PHOTO_MAX_BYTES) return json(response, 400, { error: 'invalid_group_photo' })
        await socket.updateProfilePicture(valid.jid, image)
        json(response, 200, { updated: true, jid: valid.jid })
      }).catch((error) => json(response, 422, { error: 'group_photo_failed', message: error.message }))
      return
    }
    if (isScheduledCreate) {
      // Only the owner's CLI schedules. The CLI reads 404 and 405 as "this
      // bridge is too old for conditions", so neither is used for anything else.
      if (authorization.kind !== 'full') return capabilityForbidden(response)
      if (!conditionalSchedule) return json(response, 503, { error: 'conditional_schedule_disabled', message: 'Los programados con condición están desactivados: no se pudo leer data/scheduled-conditional.json. Quedó sin cambios; revisalo y reiniciá el daemon.' })
      requestBody(request)
        .then(async (body) => json(response, 200, { message: await conditionalSchedule.create(body) }))
        .catch((error) => json(response, error.code === 'not_covered' ? 409 : 422, { error: error.code || 'schedule_failed', message: error.message }))
      return
    }
    if (isContactPhoto) {
      // Fetched on demand and returned to the owner's CLI; never stored in the mirror.
      requestBody(request).then(async (body) => {
        const valid = validateContactPhoto(body)
        if (valid.error) return json(response, 400, { error: valid.error })
        if (connection !== 'open' || !socket?.profilePictureUrl) return json(response, 503, { error: 'whatsapp_not_connected' })
        const photo = await fetchContactPhoto(socket, valid.jid)
        if (!photo.available) return json(response, 404, { error: 'contact_photo_unavailable', reason: photo.reason, whatsappCode: photo.whatsappCode, message: contactPhotoUnavailableMessage(photo.reason) })
        json(response, 200, { jid: valid.jid, mimetype: photo.mimetype, extension: photo.extension, bytes: photo.image.length, data: photo.image.toString('base64') })
      }).catch((error) => json(response, 422, { error: 'contact_photo_failed', message: error.message }))
      return
    }
    if (request.method === 'GET' && url.pathname === '/coverage') {
      const jid = url.searchParams.get('jid')
      if (!jid) return json(response, 400, { error: 'jid_required' })
      if (!automationCapabilities.canRead(authorization, jid)) return capabilityForbidden(response)
      return json(response, 200, chatCoverage(jid))
    }
    if (isMessageSend) {
      requestBody(request).then(async ({ jid, text, replyToMessageId, mentions, requestId }) => {
        if (!jid || typeof text !== 'string' || !text.trim()) return json(response, 400, { error: 'invalid_message' })
        if (!automationCapabilities.canSend(authorization, jid)) return capabilityForbidden(response)
        if (replyToMessageId != null && typeof replyToMessageId !== 'string') return json(response, 400, { error: 'invalid_reply_target' })
        if (mentions !== undefined && (!Array.isArray(mentions) || mentions.some((item) => typeof item !== 'string'))) return json(response, 400, { error: 'invalid_mentions' })
        if (!socket?.sendMessage) return json(response, 503, { error: 'whatsapp_not_connected' })
        const options = quotedSendOptions(jid, replyToMessageId)
        if (!options) return json(response, 404, { error: 'reply_target_not_found' })
        const content = { text: text.trim(), mentions: mentions?.length ? mentions : undefined }
        const result = authorization.kind === 'automation'
          ? await promptAutomations.send({ batchId: authorization.batchId, runId: authorization.runId, jid, text: JSON.stringify([content, replyToMessageId || null]) },
            (messageId) => deliver(jid, content, { ...options, messageId }),
            (_rule, batch) => connection === 'open' && cache.sync.ingestionHealthy !== false && chatCoverage(batch.sourceJid).fresh)
          : await sendIdempotently({ requestId, send: () => deliver(jid, content, options) })
        json(response, result.pending ? 202 : 200, result)
      }).catch((error) => sendFailure(response, error, 'send_failed'))
      return
    }
    if (isMessageEdit) {
      requestBody(request).then(async ({ jid, messageId, text }) => {
        if (!jid || !messageId || typeof text !== 'string' || !text.trim()) return json(response, 400, { error: 'invalid_edit' })
        if (!socket?.sendMessage) return json(response, 503, { error: 'whatsapp_not_connected' })
        const message = findMessage(jid, messageId)
        if (!message) return json(response, 404, { error: 'message_not_found' })
        if (!message.fromMe) return json(response, 422, { error: 'edit_failed', message: 'Only a message sent by this account can be edited.' })
        const result = await socket.sendMessage(jid, { text: text.trim(), edit: messageActionKey(jid, message) })
        json(response, 200, { edited: true, id: result?.key?.id || null })
      }).catch((error) => json(response, 422, { error: 'edit_failed', message: error.message }))
      return
    }
    if (isMessageRevoke) {
      requestBody(request).then(async ({ jid, messageId }) => {
        if (!jid || !messageId) return json(response, 400, { error: 'invalid_revoke' })
        if (!socket?.sendMessage) return json(response, 503, { error: 'whatsapp_not_connected' })
        const message = findMessage(jid, messageId)
        if (!message) return json(response, 404, { error: 'message_not_found' })
        if (!message.fromMe) return json(response, 422, { error: 'revoke_failed', message: 'Only a message sent by this account can be revoked.' })
        const result = await socket.sendMessage(jid, { delete: messageActionKey(jid, message) })
        json(response, 200, { revoked: true, id: result?.key?.id || null })
      }).catch((error) => json(response, 422, { error: 'revoke_failed', message: error.message }))
      return
    }
    if (isMessageRead) {
      requestBody(request).then(async ({ jid, messageId }) => {
        if (!jid || !messageId) return json(response, 400, { error: 'invalid_read' })
        if (!socket?.readMessages) return json(response, 503, { error: 'whatsapp_not_connected' })
        const message = findMessage(jid, messageId)
        if (!message) return json(response, 404, { error: 'message_not_found' })
        if (message.fromMe) return json(response, 422, { error: 'read_failed', message: 'Only an incoming message can be marked as read.' })
        await socket.readMessages([messageActionKey(jid, message)])
        json(response, 200, { read: true })
      }).catch((error) => json(response, 422, { error: 'read_failed', message: error.message }))
      return
    }
    if (isDocumentSend) {
      requestBody(request).then(async ({ jid, filePath, caption, replyToMessageId, requestId }) => {
        if (!jid || typeof filePath !== 'string' || !filePath) return json(response, 400, { error: 'invalid_document' })
        if (caption !== undefined && typeof caption !== 'string') return json(response, 400, { error: 'invalid_caption' })
        if (replyToMessageId != null && typeof replyToMessageId !== 'string') return json(response, 400, { error: 'invalid_reply_target' })
        if (!socket?.sendMessage) return json(response, 503, { error: 'whatsapp_not_connected' })
        const options = quotedSendOptions(jid, replyToMessageId)
        if (!options) return json(response, 404, { error: 'reply_target_not_found' })
        const document = await fs.readFile(filePath)
        const result = await sendIdempotently({
          requestId,
          send: () => deliver(jid, {
            document,
            fileName: path.basename(filePath),
            mimetype: mimeTypeForFile(filePath),
            caption: caption?.trim() || undefined,
          }, options),
        })
        json(response, result.pending ? 202 : 200, result)
      }).catch((error) => sendFailure(response, error, 'document_send_failed'))
      return
    }
    if (isMediaSend) {
      requestBody(request).then(async ({ jid, filePath, kind, caption, mentions, voice, replyToMessageId, requestId }) => {
        if (!jid || typeof filePath !== 'string' || !['image', 'video', 'audio'].includes(kind)) return json(response, 400, { error: 'invalid_media' })
        if (caption !== undefined && typeof caption !== 'string') return json(response, 400, { error: 'invalid_caption' })
        if (mentions !== undefined && (!Array.isArray(mentions) || mentions.some((item) => typeof item !== 'string'))) return json(response, 400, { error: 'invalid_mentions' })
        if (replyToMessageId != null && typeof replyToMessageId !== 'string') return json(response, 400, { error: 'invalid_reply_target' })
        if (!socket?.sendMessage) return json(response, 503, { error: 'whatsapp_not_connected' })
        const options = quotedSendOptions(jid, replyToMessageId)
        if (!options) return json(response, 404, { error: 'reply_target_not_found' })
        const media = await fs.readFile(filePath)
        const mimetype = mimeTypeForFile(filePath)
        const content = {
          [kind]: media,
          mimetype,
          caption: kind === 'audio' ? undefined : caption?.trim() || undefined,
          mentions: mentions?.length ? mentions : undefined,
          ptt: kind === 'audio' && Boolean(voice),
        }
        const result = await sendIdempotently({ requestId, send: () => deliver(jid, content, options) })
        json(response, result.pending ? 202 : 200, result)
      }).catch((error) => sendFailure(response, error, 'media_send_failed'))
      return
    }
    if (isMessageReaction) {
      requestBody(request).then(async ({ jid, messageId, emoji }) => {
        if (!jid || !messageId || typeof emoji !== 'string' || !emoji.trim() || emoji.length > 16) return json(response, 400, { error: 'invalid_reaction' })
        const message = findMessage(jid, messageId)
        if (!message) return json(response, 404, { error: 'message_not_found' })
        const key = { remoteJid: jid, id: message.id, fromMe: message.fromMe }
        if (message.participant) key.participant = message.participant
        const result = await socket.sendMessage(jid, { react: { text: emoji.trim(), key } })
        json(response, 200, { reacted: true, id: result?.key?.id || null })
      }).catch((error) => json(response, 422, { error: 'reaction_failed', message: error.message }))
      return
    }
    if (isAudioDownload) {
      const jid = url.searchParams.get('jid')
      const messageId = url.searchParams.get('messageId')
      if (!automationCapabilities.canRead(authorization, jid)) return capabilityForbidden(response)
      const found = findMessage(jid, messageId)
      const message = found?.type === 'audioMessage' ? found : null
      if (!message) return json(response, 404, { error: 'audio_not_found' })
      downloadAudio(message)
        .then((audio) => json(response, 200, { audio }))
        .catch((error) => json(response, 422, { error: 'audio_download_failed', message: error.message }))
      return
    }
    if (isImageDownload) {
      const jid = url.searchParams.get('jid')
      const messageId = url.searchParams.get('messageId')
      if (!automationCapabilities.canRead(authorization, jid)) return capabilityForbidden(response)
      const found = findMessage(jid, messageId)
      const message = found?.type === 'imageMessage' ? found : null
      if (!message) return json(response, 404, { error: 'image_not_found' })
      downloadImage(message)
        .then((image) => json(response, 200, { image }))
        .catch((error) => json(response, 422, { error: 'image_download_failed', message: error.message }))
      return
    }
    if (isDocumentDownload) {
      const jid = url.searchParams.get('jid')
      const messageId = url.searchParams.get('messageId')
      if (!automationCapabilities.canRead(authorization, jid)) return capabilityForbidden(response)
      const found = findMessage(jid, messageId)
      const message = found?.type === 'documentMessage' ? found : null
      if (!message) return json(response, 404, { error: 'document_not_found' })
      downloadDocument(message).then((document) => json(response, 200, { document })).catch((error) => json(response, 422, { error: 'document_download_failed', message: error.message }))
      return
    }
    if (isVideoDownload) {
      const jid = url.searchParams.get('jid')
      const messageId = url.searchParams.get('messageId')
      if (!automationCapabilities.canRead(authorization, jid)) return capabilityForbidden(response)
      const found = findMessage(jid, messageId)
      const message = found?.type === 'videoMessage' ? found : null
      if (!message) return json(response, 404, { error: 'video_not_found' })
      downloadVideo(message).then((video) => json(response, 200, { video })).catch((error) => json(response, 422, { error: 'video_download_failed', message: error.message }))
      return
    }
    if (isStickerDownload) {
      const jid = url.searchParams.get('jid')
      const messageId = url.searchParams.get('messageId')
      if (!automationCapabilities.canRead(authorization, jid)) return capabilityForbidden(response)
      const found = findMessage(jid, messageId)
      const message = found?.type === 'stickerMessage' ? found : null
      if (!message) return json(response, 404, { error: 'sticker_not_found' })
      downloadSticker(message).then((sticker) => json(response, 200, { sticker })).catch((error) => json(response, 422, { error: 'sticker_download_failed', message: error.message }))
      return
    }
    const limit = normalizeLimit(url.searchParams.get('limit'))
    if (url.pathname === '/identities') {
      // Names, activity and counts only — no message bodies. This keeps the
      // CLI's identity resolution cheap even under extended retention.
      const messageCounts = new Map()
      const latestByJid = new Map()
      for (const message of cache.messages) {
        messageCounts.set(message.jid, (messageCounts.get(message.jid) || 0) + 1)
        latestByJid.set(message.jid, Math.max(latestByJid.get(message.jid) || 0, message.timestamp || 0))
      }
      const chats = Object.values(cache.chats).map((chat) => ({
        jid: chat.jid,
        name: cache.contacts[chat.jid]?.name || chat.name || null,
        lastTimestamp: Number(chat.lastTimestamp) || latestByJid.get(chat.jid) || null,
        messageCount: messageCounts.get(chat.jid) || 0,
      }))
      const known = new Set(chats.map((chat) => chat.jid))
      for (const [jid, messageCount] of messageCounts) {
        if (!known.has(jid)) chats.push({ jid, name: cache.contacts[jid]?.name || null, lastTimestamp: latestByJid.get(jid) || null, messageCount })
      }
      const permittedChats = authorization.kind === 'automation'
        ? chats.filter((chat) => automationCapabilities.canResolve(authorization, chat.jid))
        : chats
      const permittedJids = new Set(permittedChats.map((chat) => chat.jid))
      const contacts = Object.fromEntries(Object.entries(cache.contacts)
        .filter(([jid]) => authorization.kind !== 'automation' || permittedJids.has(jid))
        .map(([jid, contact]) => [jid, { name: contact.name || null }]))
      return json(response, 200, { chats: permittedChats, contacts })
    }
    if (url.pathname === '/events') {
      const kind = url.searchParams.get('kind')
      const jid = url.searchParams.get('jid')
      if (kind === 'group') {
        const events = cache.groupEvents.filter((event) => !jid || event.groupJid === jid).sort((a, b) => b.timestamp - a.timestamp).slice(0, limit)
        return json(response, 200, { events })
      }
      if (kind === 'call') {
        const events = cache.callEvents.filter((event) => !jid || event.chatId === jid || event.groupJid === jid || event.from === jid).sort((a, b) => b.timestamp - a.timestamp).slice(0, limit)
        return json(response, 200, { events })
      }
      return json(response, 400, { error: 'invalid_kind' })
    }
    if (url.pathname === '/chats') {
      const chats = Object.values(cache.chats)
        .map((chat) => ({ ...chat, name: cache.contacts[chat.jid]?.name || chat.name || null }))
        .sort((a, b) => (b.lastTimestamp || 0) - (a.lastTimestamp || 0))
        .slice(0, limit)
      return json(response, 200, { chats })
    }
    if (url.pathname === '/messages') {
      const jid = url.searchParams.get('jid')
      if (!jid) return json(response, 400, { error: 'missing_jid' })
      if (!automationCapabilities.canRead(authorization, jid)) return capabilityForbidden(response)
      const messageLimit = normalizeLimit(url.searchParams.get('limit'), 50, 10_000)
      const since = Number.parseInt(url.searchParams.get('since') || '', 10)
      const until = Number.parseInt(url.searchParams.get('until') || '', 10)
      Promise.resolve(authorization.kind === 'full' ? chatAliases(jid) : [jid]).then((aliases) => {
        const accepted = new Set(aliases)
        const messages = cache.messages
          .filter((message) => accepted.has(message.jid)
            && (!Number.isFinite(since) || message.timestamp >= since)
            && (!Number.isFinite(until) || message.timestamp < until))
          .sort((a, b) => b.timestamp - a.timestamp)
          .slice(0, messageLimit)
        json(response, 200, { jid, aliases, messages })
      }).catch((error) => json(response, 500, { error: 'messages_failed', message: error.message }))
      return
    }
    if (url.pathname === '/history/backfill') {
      if (authorization.kind !== 'full') return capabilityForbidden(response)
      if (request.method === 'GET') return json(response, 200, historyBackfill.status())
      if (request.method === 'DELETE') return json(response, 200, historyBackfill.stop())
      requestBody(request).then(async ({ days, jid, repair } = {}) => {
        if (connection !== 'open') return json(response, 409, { error: 'not_connected' })
        const jids = jid ? await chatAliases(jid) : null
        try {
          // Older pages would be pruned right away: never ask beyond retention.
          return json(response, 202, historyBackfill.start({ days: Math.min(Number(days) || RETENTION_DAYS, RETENTION_DAYS), jids, repair: repair !== false }))
        } catch (error) {
          return json(response, 409, { error: error.message })
        }
      }).catch((error) => json(response, 400, { error: 'invalid_request', message: error.message }))
      return
    }
    if (url.pathname === '/search' && url.searchParams.getAll('t').length) {
      const parameters = url.searchParams
      const raw = parameters.get('raw') === '1'
      let match
      try {
        match = ftsQuery(parameters.getAll('t'), { any: parameters.get('any') === '1', prefix: parameters.get('prefix') === '1', raw })
      } catch (error) {
        return json(response, 400, { error: 'invalid_query', message: error.message })
      }
      const number = (name) => {
        const value = Number.parseInt(parameters.get(name) || '', 10)
        return Number.isFinite(value) ? value : null
      }
      const relative = number('since')
      const after = number('after')
      const since = [relative == null ? null : nowSeconds() - relative, after].filter((value) => value != null)
      const requestedScope = parameters.get('scope')
      const direction = parameters.get('direction')
      Promise.resolve().then(async () => {
        const chat = parameters.get('jid')
        const jids = chat ? await chatAliases(chat) : (parameters.get('jids')?.split(',').filter(Boolean) || null)
        const sender = parameters.get('sender')
        const messages = mirrorStore.searchMessages({
          match,
          jids,
          scope: ['direct', 'groups'].includes(requestedScope) ? requestedScope : 'all',
          since: since.length ? Math.max(...since) : null,
          until: number('before'),
          from: ['me', 'incoming'].includes(direction) ? direction : 'any',
          senders: sender ? await chatAliases(sender) : null,
          types: parameters.get('types')?.split(',').filter(Boolean) || null,
          order: parameters.get('order') === 'relevance' ? 'relevance' : 'recent',
          limit: normalizeLimit(parameters.get('limit'), 50, 1000),
        })
        json(response, 200, { query: parameters.getAll('t'), match, messages })
      }).catch((error) => json(response, raw ? 400 : 500, { error: raw ? 'invalid_query' : 'search_failed', message: error.message }))
      return
    }
    if (url.pathname === '/search') {
      const query = url.searchParams.get('q')?.trim()
      if (!query) return json(response, 400, { error: 'missing_query' })
      const requestedScope = url.searchParams.get('scope')
      const jids = url.searchParams.get('jids')
      const messages = searchAllMatches({
        messages: cache.messages,
        query,
        nowSeconds: nowSeconds(),
        sinceSeconds: Number.parseInt(url.searchParams.get('since') || '', 10) || null,
        scope: ['direct', 'groups'].includes(requestedScope) ? requestedScope : 'all',
        allowedGroups: jids ? new Set(jids.split(',').filter(Boolean)) : null,
        limit,
        normalized: url.searchParams.get('normalized') === '1',
      })
      return json(response, 200, { query, messages })
    }
    return json(response, 404, { error: 'not_found' })
  })
  await listenLocal(server)
  installGracefulShutdown(server)
  try {
    await connect()
  } catch (error) {
    connection = 'disconnected'
    lastError = `Initial connect failed: ${error.message}`
    logger.error({ err: error }, 'Could not start the WhatsApp connection; retrying with backoff')
    scheduleReconnect()
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
