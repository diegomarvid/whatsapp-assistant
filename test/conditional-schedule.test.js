import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { ConditionalSchedule } from '../src/conditional-schedule.js'
import { dispatchScheduledMessages } from '../src/scheduled-dispatch.js'
import { describeScheduledMessage, formatScheduledMessage, ScheduledMessages } from '../src/scheduled-messages.js'
import { silentLogger as logger } from './helpers/fake-socket.js'

const ANA = '100000000000001@lid'
const ANA_PHONE = '59800000001@s.whatsapp.net'
const BETO = '100000000000002@lid'
const BETO_PHONE = '59800000002@s.whatsapp.net'
const STRANGER = '100000000000003@lid'
const ME = '880000000001:7@lid'
const GROUP = '120363000000000001@g.us'
const START = Date.parse('2026-08-01T12:00:00-03:00')
const MINUTE = 60 * 1000

// The bridge's composition with an in-memory mirror and a controllable link.
async function setup(context) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'wa-conditional-'))
  context.after(() => fs.rm(directory, { recursive: true, force: true }))
  const filename = path.join(directory, 'scheduled-conditional.json')
  const state = {
    filename, time: START, messages: [], chats: {}, alerts: [], sends: [], scheduledIds: new Set(),
    link: { connected: true, healthy: true, ingestionHealthy: true, settled: true },
    aliases: { [ANA]: [ANA, ANA_PHONE], [ANA_PHONE]: [ANA, ANA_PHONE], [BETO]: [BETO, BETO_PHONE], [BETO_PHONE]: [BETO, BETO_PHONE] },
    groups: { [GROUP]: { id: GROUP, subject: 'Equipo', participants: [{ id: ANA }, { id: BETO, phoneNumber: BETO_PHONE }, { id: '880000000001@lid' }] } },
    resolveJid: async (entry) => entry.jid,
    onSend: () => {},
  }
  const now = () => state.time
  const queue = new ScheduledMessages(filename, { now })
  const schedule = new ConditionalSchedule({
    queue, now, logger,
    mirror: () => ({ messages: state.messages, chats: state.chats }),
    link: () => state.link,
    isScheduledSend: (messageId) => state.scheduledIds.has(messageId),
    retainedSince: (_messages, at) => at - 7 * 86400,
    aliasesOf: async (jid) => state.aliases[jid] || [jid],
    groupOf: async (jid) => state.groups[jid] || null,
    selfJids: () => [ME],
    resolveJid: (entry) => state.resolveJid(entry),
  })
  let counter = 0
  return Object.assign(state, {
    queue, schedule,
    receive(fields = {}) {
      counter += 1
      const at = Math.floor(state.time / 1000)
      const message = { id: `IN-${counter}`, jid: ANA, fromMe: false, timestamp: at, type: 'conversation', source: 'live', capturedAt: at + 1, ...fields }
      state.messages.push(message)
      state.chats[message.jid] = { remoteLastTimestamp: Math.max(message.timestamp, state.chats[message.jid]?.remoteLastTimestamp || 0) }
      return message
    },
    add: (fields = {}) => schedule.create({ target: 'Ana', jid: ANA, text: 'Seguimiento', at: '2026-08-01T14:00:00-03:00', condition: { type: 'no_reply', from: [] }, ...fields }),
    addGroup: (from = [{ jid: ANA, label: 'Ana' }], fields = {}) => schedule.create({ target: 'Equipo', jid: GROUP, text: 'Seguimiento', at: '2026-08-01T14:00:00-03:00', condition: { type: 'no_reply', from }, ...fields }),
    // One bridge tick.
    async tick() {
      const canceled = await schedule.review()
      state.alerts.push(...canceled)
      const result = await dispatchScheduledMessages({
        queue, logger, canSend: () => state.link.connected, ...schedule.gate(), notify: (message) => { state.alerts.push(message) },
        send: async (message, jid) => { state.onSend(message); state.sends.push([message.id, jid]); return { sent: true, id: `WA-${state.sends.length}` } },
      })
      return { canceled, ...result }
    },
  })
}

const rejects = (promise, code) => assert.rejects(promise, (error) => { assert.equal(error.code, code, error.message); return true })

test('it goes out when nobody wrote', async (context) => {
  const state = await setup(context)
  state.receive({ timestamp: START / 1000 - 500 })
  const created = await state.add()
  await state.tick()
  assert.equal(state.sends.length, 0, 'not before its time')
  state.time = Date.parse('2026-08-01T14:00:05-03:00')
  await state.tick()
  assert.deepEqual(state.sends, [[created.id, ANA]])
  assert.equal((await state.queue.get(created.id)).status, 'sent')
  assert.deepEqual(state.alerts, [])
})

test('an answer cancels it right away, with the evidence and one alert', async (context) => {
  const state = await setup(context)
  const created = await state.add()
  state.time += 10 * MINUTE
  const answer = state.receive({ jid: ANA_PHONE, text: 'PRIVATE' })
  await state.tick()
  const entry = await state.queue.get(created.id)
  assert.equal(entry.status, 'canceled')
  assert.deepEqual([entry.cancelReason.code, entry.cancelReason.person, entry.cancelReason.messageId], ['replied', 'Ana', answer.id])
  assert.equal(entry.attempts, 0)
  assert.doesNotMatch(await fs.readFile(state.filename, 'utf8'), /PRIVATE/)
  state.time = Date.parse('2026-08-01T14:00:05-03:00')
  await state.tick()
  assert.deepEqual([state.sends.length, state.alerts.length], [0, 1])
  assert.match(describeScheduledMessage(entry, { timeZone: 'America/Montevideo' }), /Cancelado porque: escribió Ana en el chat directo/)
})

test('two follow-ups to the same person: the first does not cancel the second, an answer does', async (context) => {
  const state = await setup(context)
  const first = await state.add()
  const second = await state.add({ at: '2026-08-01T18:00:00-03:00' })
  const third = await state.add({ at: '2026-08-01T20:00:00-03:00' })
  // WhatsApp echoes the sent message before the queue knows its ID.
  state.onSend = () => { state.scheduledIds.add(state.receive({ fromMe: true }).id) }
  state.time = Date.parse('2026-08-01T14:00:05-03:00')
  await state.tick()
  await state.tick()
  state.time = Date.parse('2026-08-01T18:00:05-03:00')
  await state.tick()
  assert.deepEqual(state.sends.map(([id]) => id), [first.id, second.id])
  state.receive()
  await state.tick()
  assert.equal((await state.queue.get(third.id)).cancelReason.code, 'replied')
  assert.equal(state.alerts.length, 1)
})

test('an answer that lands between the claim and the send still cancels it', async (context) => {
  const state = await setup(context)
  const created = await state.add()
  state.time = Date.parse('2026-08-01T14:00:05-03:00')
  state.resolveJid = async (entry) => { state.receive(); return entry.jid }
  const result = await state.tick()
  assert.deepEqual([result.canceled.length, state.sends.length], [1, 0])
  const entry = await state.queue.get(created.id)
  assert.deepEqual([entry.status, entry.attempts, entry.cancelReason.code], ['canceled', 0, 'replied'])
  assert.equal(state.alerts.length, 1)
})

test('a link lost between the claim and the send puts it back without using an attempt', async (context) => {
  const state = await setup(context)
  const created = await state.add()
  state.time = Date.parse('2026-08-01T14:00:05-03:00')
  state.resolveJid = async (entry) => { state.link = { ...state.link, settled: false }; return entry.jid }
  await state.tick()
  const entry = await state.queue.get(created.id)
  assert.deepEqual([entry.status, entry.attempts, entry.waitReason, state.sends.length], ['scheduled', 0, 'link_settling', 0])
  state.link = { ...state.link, settled: true }
  state.resolveJid = async (current) => current.jid
  await state.tick()
  assert.equal(state.sends.length, 1)
})

test('one that has to wait does not hold back the others', async (context) => {
  const state = await setup(context)
  const waiting = await state.add({ at: '2026-08-01T13:59:00-03:00' })
  const free = await state.add({ target: 'Beto', jid: BETO })
  state.time = Date.parse('2026-08-01T14:00:05-03:00')
  state.chats[ANA] = { remoteLastTimestamp: state.time / 1000 - 60 }
  for (let count = 0; count < 5; count += 1) await state.tick()
  assert.deepEqual(state.sends, [[free.id, BETO]])
  const entry = await state.queue.get(waiting.id)
  assert.deepEqual([entry.status, entry.attempts, entry.waitReason], ['scheduled', 0, 'chat_behind'])
  assert.match(formatScheduledMessage(entry, { now: state.time }), / — waiting — .*\[si no escribe antes Ana\]: Seguimiento$/)
  // The missing message arrives and is an answer.
  state.receive({ timestamp: state.time / 1000 - 60 })
  await state.tick()
  assert.equal((await state.queue.get(waiting.id)).status, 'canceled')
})

test('if it could not be checked for an hour it expires with the reason and never goes out', async (context) => {
  const state = await setup(context)
  const created = await state.add()
  state.link = { ...state.link, healthy: false }
  state.time = Date.parse('2026-08-01T14:30:00-03:00')
  await state.tick()
  state.time = Date.parse('2026-08-01T15:00:10-03:00')
  await state.tick()
  state.link = { ...state.link, healthy: true }
  await state.tick()
  const entry = await state.queue.get(created.id)
  assert.deepEqual([entry.status, entry.waitReason, entry.attempts, state.sends.length], ['expired', 'link_unhealthy', 0, 0])
  assert.deepEqual(state.alerts.map((message) => message.status), ['expired'])
  assert.match(describeScheduledMessage(entry), /No se pudo comprobar la condición porque: WhatsApp todavía no terminó/)
})

test('a disconnection before the date is not recorded as waiting', async (context) => {
  const state = await setup(context)
  const created = await state.add()
  state.link = { ...state.link, connected: false }
  await state.tick()
  assert.equal((await state.queue.get(created.id)).waitReason, undefined)
})

test('a checked chat stays covered after its messages are pruned', async (context) => {
  const state = await setup(context)
  const created = await state.add({ at: '2026-08-20T14:00:00-03:00' })
  // Not an answer, but it moves what WhatsApp reports as the latest activity.
  state.time += 2 * 60 * MINUTE
  state.receive({ type: 'unknown' })
  await state.tick()
  state.messages = []
  state.time = Date.parse('2026-08-20T14:00:05-03:00')
  await state.tick()
  assert.deepEqual(state.sends.map(([id]) => id), [created.id])
})

test('a chat whose messages were all pruned long ago can be scheduled', async (context) => {
  const state = await setup(context)
  state.chats[ANA] = { remoteLastTimestamp: START / 1000 - 40 * 86400 }
  assert.equal((await state.add()).status, 'scheduled')
})

test('it refuses to schedule when it cannot tell what the chat contains', async (context) => {
  const state = await setup(context)
  state.chats[ANA] = { remoteLastTimestamp: START / 1000 - 60 }
  await rejects(state.add(), 'not_covered')
  state.chats = {}
  for (const change of [{ connected: false }, { healthy: false }, { ingestionHealthy: false }, { settled: false }]) {
    const link = state.link
    state.link = { ...link, ...change }
    await rejects(state.add(), 'not_covered')
    state.link = link
  }
  assert.deepEqual(await state.queue.list({ all: true }), [])
})

test('it refuses conditions that make no sense', async (context) => {
  const state = await setup(context)
  await rejects(state.add({ condition: undefined }), 'invalid_condition')
  await rejects(state.add({ condition: { type: 'no_reply', from: [{ jid: GROUP, label: 'x' }] } }), 'invalid_condition')
  await rejects(state.add({ text: null }), 'invalid_message')
  await rejects(state.add({ condition: { type: 'no_reply', from: [{ jid: ANA, label: 'Ana' }] } }), 'people_need_group')
  await rejects(state.add({ jid: '100@newsletter' }), 'unsupported_chat')
  await rejects(state.add({ jid: '880000000001@lid' }), 'own_chat')
  await rejects(state.addGroup([]), 'group_needs_people')
  await rejects(state.addGroup(undefined, { jid: '120363000000000009@g.us' }), 'unknown_group')
  await rejects(state.addGroup([{ jid: '880000000001@lid', label: 'yo' }]), 'own_person')
  await rejects(state.addGroup([{ jid: STRANGER, label: 'Otra persona' }]), 'not_a_participant')
  assert.deepEqual(await state.queue.list({ all: true }), [])
})

test('a group condition follows the named people in the group and in their direct chats', async (context) => {
  const state = await setup(context)
  const both = [{ jid: ANA_PHONE, label: 'Ana' }, { jid: BETO, label: 'Beto' }]
  const inGroup = await state.addGroup(both)
  assert.deepEqual(inGroup.condition.chats.map((chat) => [chat.kind, chat.label]), [['group', 'Equipo'], ['direct', 'Ana'], ['direct', 'Beto']])
  state.time += MINUTE
  state.receive({ jid: GROUP, participant: STRANGER })
  state.receive({ jid: GROUP, participant: ME, fromMe: true })
  await state.tick()
  assert.equal((await state.queue.get(inGroup.id)).status, 'scheduled')
  state.receive({ jid: GROUP, participant: BETO_PHONE })
  await state.tick()
  const first = await state.queue.get(inGroup.id)
  assert.deepEqual([first.status, first.cancelReason.person, first.cancelReason.chatKind], ['canceled', 'Beto', 'group'])

  state.time += MINUTE
  const inDirect = await state.addGroup(both)
  state.time += MINUTE
  state.receive({ jid: ANA })
  await state.tick()
  const second = await state.queue.get(inDirect.id)
  assert.deepEqual([second.status, second.cancelReason.person, second.cancelReason.chatKind], ['canceled', 'Ana', 'direct'])
})

test('naming the same person twice watches them once', async (context) => {
  const state = await setup(context)
  const entry = await state.addGroup([{ jid: BETO, label: 'Beto' }, { jid: BETO_PHONE, label: 'Beto G' }])
  assert.deepEqual(entry.condition.people.map((person) => person.label), ['Beto'])
})

test('an entry that cannot be checked is not sent and does not stop the rest', async (context) => {
  const state = await setup(context)
  const broken = await state.add()
  const fine = await state.add({ target: 'Beto', jid: BETO })
  const stored = JSON.parse(await fs.readFile(state.filename, 'utf8'))
  delete stored.messages.find((message) => message.id === broken.id).condition
  await fs.writeFile(state.filename, JSON.stringify(stored))
  state.time = Date.parse('2026-08-01T14:00:05-03:00')
  await state.tick()
  assert.deepEqual(state.sends.map(([id]) => id), [fine.id])
  assert.equal((await state.queue.get(broken.id)).status, 'scheduled')
})

test('canceling by hand while the queue is being reviewed is not reported as an answer', async (context) => {
  const state = await setup(context)
  const byHand = await state.add()
  const answered = await state.add()
  state.time += MINUTE
  state.receive()
  const aliasesOf = state.schedule.aliasesOf
  let canceling
  state.schedule.aliasesOf = async (jid) => {
    canceling ||= state.queue.cancel(byHand.id)
    await canceling
    return aliasesOf(jid)
  }
  await state.tick()
  assert.deepEqual(state.alerts.map((entry) => entry.id), [answered.id])
})

test('a link lost while the group is being looked up schedules nothing', async (context) => {
  const state = await setup(context)
  const groupOf = state.schedule.groupOf
  state.schedule.groupOf = async (jid) => { state.link.connected = false; return groupOf(jid) }
  await rejects(state.addGroup(), 'not_covered')
  assert.equal((await state.queue.list()).length, 0)
})

test('aliases are looked up only for the watched people, and only while connected', async (context) => {
  const state = await setup(context)
  const asked = new Set()
  const aliasesOf = state.schedule.aliasesOf
  state.schedule.aliasesOf = async (jid) => { asked.add(jid); return aliasesOf(jid) }
  await state.addGroup()
  assert.equal(asked.has(BETO) || asked.has(BETO_PHONE), false)
  asked.clear()
  state.link.connected = false
  await state.tick()
  assert.equal(asked.size, 0)
})

test('a claimed message goes back to the queue even if the clock moved behind its time', async (context) => {
  const state = await setup(context)
  const { id, dueAt } = await state.add()
  state.time = Date.parse(dueAt)
  assert.equal((await state.queue.claimDue()).id, id)
  state.time -= 1000
  await state.queue.keepWaiting(id, 'disconnected')
  const [entry] = await state.queue.list()
  assert.deepEqual([entry.status, entry.attempts, entry.waitReason], ['scheduled', 0, null])
})
