import assert from 'node:assert/strict'
import test from 'node:test'
import { chatBaseline, evaluateCondition, isUserMessage, linkProblem, refreshIdentities } from '../src/scheduled-condition.js'
import { safeMessage } from '../src/message-normalizer.js'

const CREATED = 1_800_000_000
const LID = '100000000000001@lid'
const PHONE = '59800000001@s.whatsapp.net'
const OTHER = '100000000000002@lid'
const GROUP = '120363000000000001@g.us'
const goodLink = { connected: true, healthy: true, ingestionHealthy: true, settled: true }

let counter = 0
function message(fields) {
  counter += 1
  return { id: `M-${counter}`, jid: LID, fromMe: false, timestamp: CREATED + 100, type: 'conversation', source: 'live', capturedAt: CREATED + 101, ...fields }
}

function direct(fields = {}) {
  return {
    type: 'no_reply', createdAt: CREATED, confirmedAt: CREATED, people: [{ label: 'Ana', jids: [LID, PHONE] }],
    chats: [{ kind: 'direct', label: 'Ana', person: 0, jids: [LID, PHONE], lastKnownTimestamp: CREATED - 500, coveredThrough: CREATED - 500, knownIds: [], ...fields }],
  }
}

function group() {
  const chat = { lastKnownTimestamp: CREATED - 500, coveredThrough: CREATED - 500, knownIds: [] }
  return {
    type: 'no_reply', createdAt: CREATED, confirmedAt: CREATED, people: [{ label: 'Ana', jids: [LID, PHONE] }],
    chats: [{ kind: 'group', label: 'Equipo', person: null, jids: [GROUP], ...chat }, { kind: 'direct', label: 'Ana', person: 0, jids: [LID, PHONE], ...chat }],
  }
}

const evaluate = (condition, messages, extra = {}) => evaluateCondition(condition, { messages, chats: {}, link: goodLink, ...extra })

test('any message from the person cancels, whatever its type', () => {
  for (const type of ['conversation', 'extendedTextMessage', 'audioMessage', 'imageMessage', 'videoMessage', 'stickerMessage', 'documentMessage', 'locationMessage', 'pollCreationMessageV3', 'viewOnceMessageV2', 'templateMessage', 'buttonsMessage', 'listMessage', 'interactiveMessage']) {
    assert.equal(evaluate(direct(), [message({ type })]).state, 'replied', type)
  }
  assert.equal(evaluate(direct(), [message({ type: 'unknown', undecrypted: true })]).state, 'replied')
  assert.equal(evaluate(direct(), [message({ type: 'unknown', viewOnce: true })]).state, 'replied')
  assert.equal(evaluate(direct(), [message({ jid: PHONE })]).state, 'replied', 'the phone identity of the same person counts')
})

test('reactions, votes and protocol traffic are not an answer', () => {
  for (const type of ['reactionMessage', 'encReactionMessage', 'pollUpdateMessage', 'protocolMessage', 'senderKeyDistributionMessage', 'pinInChatMessage', 'unknown']) {
    assert.equal(isUserMessage({ type }), false, type)
    assert.equal(evaluate(direct(), [message({ type })]).state, 'clear', type)
  }
})

test('the reason names who, where and when, and never the text', () => {
  const answer = message({ text: 'PRIVATE', timestamp: CREATED + 200 })
  const { reason } = evaluate(direct(), [message({ timestamp: CREATED + 300 }), answer])
  assert.deepEqual(reason, {
    code: 'replied', person: 'Ana', chat: LID, chatKind: 'direct', chatLabel: 'Ana', messageId: answer.id, at: new Date((CREATED + 200) * 1000).toISOString(),
  })
})

test('messages from before scheduling do not cancel, even when their echo arrives later', () => {
  const known = message({ timestamp: CREATED - 500, capturedAt: CREATED - 499 })
  const older = message({ timestamp: CREATED - 9000, source: 'history', capturedAt: CREATED + 50 })
  const ownEcho = message({ fromMe: true, timestamp: CREATED - 5, capturedAt: CREATED + 5 })
  assert.equal(evaluate(direct({ knownIds: [known.id] }), [known, older, ownEcho]).state, 'clear')
})

test('a message that was on its way when it was scheduled does cancel', () => {
  // Sent before scheduling, but this device had not shown it yet.
  const late = message({ timestamp: CREATED - 20, capturedAt: CREATED + 3 })
  assert.equal(evaluate(direct(), [late]).state, 'replied')
})

test('a live message whose server time is slightly behind the newest known one still counts', () => {
  const sameSecond = message({ timestamp: CREATED - 500, capturedAt: CREATED + 10 })
  assert.equal(evaluate(direct(), [sameSecond]).state, 'replied')
})

test('an automatic reply in the same second as the baseline cancels', () => {
  const own = message({ fromMe: true, timestamp: CREATED, capturedAt: CREATED })
  for (const known of [[own], []]) {
    const baseline = chatBaseline({ jids: [LID, PHONE], createdAt: CREATED, retainedSince: 0, messages: known, chats: {} })
    assert.equal(evaluate(direct(baseline), known).state, 'clear')
    assert.equal(evaluate(direct(baseline), [...known, message({ timestamp: CREATED, capturedAt: CREATED })]).state, 'replied')
  }
})

test('writing in the direct chat oneself cancels too; in a group it does not', () => {
  const own = message({ fromMe: true })
  const verdict = evaluate(direct(), [own])
  assert.equal(verdict.state, 'replied')
  assert.deepEqual([verdict.reason.code, verdict.reason.person], ['owner_messaged', null])
  assert.equal(evaluate(group(), [own, message({ jid: GROUP, fromMe: true, participant: LID })]).state, 'clear')
})

test('another scheduled message going out does not count as writing oneself', () => {
  const scheduled = message({ fromMe: true })
  const byHand = message({ fromMe: true })
  const isScheduledSend = (id) => id === scheduled.id
  assert.equal(evaluate(direct(), [scheduled], { isScheduledSend }).state, 'clear')
  assert.equal(evaluate(direct(), [scheduled, byHand], { isScheduledSend }).reason.messageId, byHand.id)
})

test('in a group only the named people count, by LID or phone, there or in their direct chat', () => {
  assert.equal(evaluate(group(), [message({ jid: GROUP, participant: OTHER })]).state, 'clear')
  assert.equal(evaluate(group(), [message({ jid: OTHER })]).state, 'clear')
  for (const participant of [LID, PHONE, '100000000000001:12@lid']) {
    const verdict = evaluate(group(), [message({ jid: GROUP, participant })])
    assert.deepEqual([verdict.state, verdict.reason?.person, verdict.reason?.chatKind], ['replied', 'Ana', 'group'], participant)
  }
  assert.equal(evaluate(group(), [message({ jid: PHONE })]).reason.chatKind, 'direct')
})

test('editing a message from before is not an answer; an edit of an unseen one is', () => {
  const envelope = (id, original) => safeMessage({
    key: { id, remoteJid: LID, fromMe: false }, messageTimestamp: CREATED + 100,
    message: { protocolMessage: { type: 14, key: { id: original }, editedMessage: { conversation: 'corregido' } } },
  }, { source: 'live', capturedAt: CREATED + 101 })
  const known = message({ id: 'OLD', timestamp: CREATED - 500, capturedAt: CREATED - 499 })
  const condition = direct({ knownIds: ['OLD'] })
  assert.equal(evaluate(condition, [known, envelope('EDIT-1', 'OLD')]).state, 'clear')
  assert.equal(evaluate(condition, [envelope('EDIT-1', 'OLD')]).state, 'clear', 'the original may already be pruned')
  assert.equal(evaluate(condition, [known, envelope('EDIT-2', 'NEVER-SEEN')]).reason.messageId, 'EDIT-2')
})

test('without proof of a complete link it waits, but an answer already here is conclusive', () => {
  const cases = { disconnected: { connected: false }, ingestion_unhealthy: { ingestionHealthy: false }, link_unhealthy: { healthy: false }, link_settling: { settled: false } }
  for (const [reason, change] of Object.entries(cases)) {
    const link = { ...goodLink, ...change }
    assert.equal(linkProblem(link), reason)
    assert.deepEqual(evaluate(direct(), [], { link }), { state: 'waiting', reason })
    assert.equal(evaluate(direct(), [message()], { link }).state, 'replied')
  }
  assert.equal(linkProblem(goodLink), null)
})

test('a chat with a newer message on WhatsApp than here waits', () => {
  const chats = { [PHONE]: { remoteLastTimestamp: CREATED + 50 } }
  assert.deepEqual(evaluate(direct(), [], { chats }), { state: 'waiting', reason: 'chat_behind' })
  // The newest message arrived but is not an answer: nothing is missing.
  assert.equal(evaluate(direct(), [message({ type: 'unknown', timestamp: CREATED + 50 })], { chats }).state, 'clear')
})

test('a chat pruned after being checked stays covered by its watermark', () => {
  const chats = { [LID]: { remoteLastTimestamp: CREATED - 500 } }
  assert.equal(evaluate(direct(), [], { chats }).state, 'clear')
  const seen = direct({ coveredThrough: CREATED + 700 })
  assert.deepEqual(evaluate(seen, [], { chats: { [LID]: { remoteLastTimestamp: CREATED + 700 } } }), { state: 'clear', coveredThrough: [CREATED + 700] })
  assert.equal(evaluate(seen, [], { chats: { [LID]: { remoteLastTimestamp: CREATED + 701 } } }).reason, 'chat_behind')
})

test('a recipient that now resolves to an unwatched chat waits', () => {
  assert.equal(evaluate(direct(), [], { jid: PHONE }).state, 'clear')
  assert.deepEqual(evaluate(direct(), [], { jid: OTHER }), { state: 'waiting', reason: 'recipient_changed' })
})

test('the baseline accepts a pruned chat and refuses one with a message missing here', () => {
  const options = { jids: [LID, PHONE], createdAt: CREATED, retainedSince: CREATED - 7 * 86400 }
  const last = message({ id: 'LAST', timestamp: CREATED - 500 })
  const early = message({ id: 'EARLY', timestamp: CREATED - 5000 })
  assert.deepEqual(chatBaseline({ ...options, messages: [last, early], chats: { [LID]: { remoteLastTimestamp: CREATED - 500 } } }), {
    lastKnownTimestamp: CREATED - 500, coveredThrough: CREATED - 500, knownIds: ['LAST'],
  })
  assert.equal(chatBaseline({ ...options, messages: [last], chats: { [PHONE]: { remoteLastTimestamp: CREATED - 100 } } }), null)
  // Quiet for a month: everything was pruned, so nothing is missing.
  const quiet = CREATED - 30 * 86400
  assert.deepEqual(chatBaseline({ ...options, messages: [], chats: { [LID]: { remoteLastTimestamp: quiet } } }), { lastKnownTimestamp: CREATED, coveredThrough: CREATED, knownIds: [] })
  assert.deepEqual(chatBaseline({ ...options, messages: [], chats: {} }), { lastKnownTimestamp: CREATED, coveredThrough: CREATED, knownIds: [] })
})

test('an identity learned later is watched too', async () => {
  const condition = { ...direct({ jids: [LID] }), people: [{ label: 'Ana', jids: [LID] }] }
  const refreshed = await refreshIdentities(condition, async (jid) => (jid === LID ? [PHONE] : []))
  assert.equal(evaluate(condition, [message({ jid: PHONE })]).state, 'clear')
  assert.equal(evaluate(refreshed, [message({ jid: PHONE })]).state, 'replied')
  assert.deepEqual(condition.chats[0].jids, [LID], 'the stored condition is not modified')
})
