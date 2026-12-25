import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { conditionLabel, DEFAULT_MAX_DELIVERY_DELAY_MS, describeScheduledMessage, formatScheduledMessage, scheduledMessageJson, ScheduledMessages, trustedPhoneIdentity } from '../src/scheduled-messages.js'

async function queueFor(context, { now = Date.parse('2026-08-01T12:00:00-03:00') } = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'wa-scheduled-'))
  context.after(() => fs.rm(directory, { recursive: true, force: true }))
  let clock = now
  return {
    queue: new ScheduledMessages(path.join(directory, 'scheduled-messages.json'), { now: () => clock }),
    filename: path.join(directory, 'scheduled-messages.json'),
    setNow: (value) => { clock = value },
  }
}

test('scheduled messages are private, preserve the requested local time, and accept macOS offsets', async (context) => {
  const { queue, filename } = await queueFor(context)
  const created = await queue.add({ target: 'Sister', jid: '123@lid', phone: '598123456', originalJid: '598123456@s.whatsapp.net', text: 'Traeme la computadora', at: '2026-08-03T21:00:00-0300' })
  const contents = await fs.readFile(filename, 'utf8')
  assert.match(contents, /Traeme la computadora/)
  assert.equal(created.dueAt, '2026-08-04T00:00:00.000Z')
  assert.match(formatScheduledMessage(created, { timeZone: 'America/Montevideo' }), /3 ago\. 2026, 21:00 \(America\/Montevideo, UTC-03:00\)/)
  assert.equal(created.requestedAt, '2026-08-03T21:00:00-0300')
})

test('scheduled dates require an explicit timezone and a bounded horizon', async (context) => {
  const { queue } = await queueFor(context)
  await assert.rejects(queue.add({ target: 'Sister', jid: '123@lid', text: 'Hola', at: '2026-08-03T21:00:00' }), /timezone/)
  await assert.rejects(queue.add({ target: 'Sister', jid: '123@lid', text: 'Hola', at: '2999-01-01T00:00:00Z' }), /one year/)
})

test('a claimed message recovered after restart becomes uncertain unless WhatsApp was confirmed', async (context) => {
  const { queue, filename, setNow } = await queueFor(context)
  const created = await queue.add({ target: 'Sister', jid: '123@lid', text: 'Hola', at: '2026-08-01T12:01:00-03:00' })
  setNow(Date.parse('2026-08-01T12:02:00-03:00'))
  assert.equal((await queue.claimDue()).id, created.id)

  const afterRestart = new ScheduledMessages(filename, { now: () => Date.parse('2026-08-01T12:02:30-03:00') })
  const recovered = await afterRestart.recoverInterrupted(() => undefined)
  assert.equal(recovered[0].status, 'uncertain')
  assert.equal(await afterRestart.claimDue(), null)
  assert.equal((await afterRestart.cancel(created.id)).status, 'canceled')
})

test('a confirmed send is recovered as sent after restart', async (context) => {
  const { queue, filename, setNow } = await queueFor(context)
  const created = await queue.add({ target: 'Sister', jid: '123@lid', text: 'Hola', at: '2026-08-01T12:01:00-03:00' })
  setNow(Date.parse('2026-08-01T12:02:00-03:00'))
  await queue.claimDue()
  const afterRestart = new ScheduledMessages(filename, { now: () => Date.parse('2026-08-01T12:02:30-03:00') })
  const recovered = await afterRestart.recoverInterrupted(() => ({ status: 'sent', sentAt: 1785596550, result: { key: { id: 'WA-1' } } }))
  assert.equal(recovered[0].status, 'sent')
  assert.equal(recovered[0].messageId, 'WA-1')
})

test('concurrent CLI and daemon writers retain both queue updates', async (context) => {
  const { filename } = await queueFor(context)
  const now = () => Date.parse('2026-08-01T12:00:00-03:00')
  const first = new ScheduledMessages(filename, { now })
  const second = new ScheduledMessages(filename, { now })
  await Promise.all([
    first.add({ target: 'A', jid: 'a@lid', text: 'Uno', at: '2026-08-03T21:00:00-03:00' }),
    second.add({ target: 'B', jid: 'b@lid', text: 'Dos', at: '2026-08-03T21:01:00-03:00' }),
  ])
  assert.deepEqual((await first.list()).map((message) => message.text), ['Uno', 'Dos'])
})

test('claims the earliest due message and expires stale scheduled messages', async (context) => {
  const { queue, setNow } = await queueFor(context)
  await queue.add({ target: 'Later', jid: 'later@lid', text: 'Later', at: '2026-08-01T12:10:00-03:00' })
  await queue.add({ target: 'Earlier', jid: 'earlier@lid', text: 'Earlier', at: '2026-08-01T12:05:00-03:00' })
  setNow(Date.parse('2026-08-01T12:11:00-03:00'))
  assert.equal((await queue.claimDue()).target, 'Earlier')
  await queue.uncertain((await queue.list({ all: true })).find((message) => message.target === 'Earlier').id, 'test')
  const expired = await queue.expireOverdue({ maxDelayMs: DEFAULT_MAX_DELIVERY_DELAY_MS })
  assert.equal(expired.length, 0)
  setNow(Date.parse('2026-08-01T13:20:00-03:00'))
  assert.equal((await queue.expireOverdue({ maxDelayMs: DEFAULT_MAX_DELIVERY_DELAY_MS }))[0].target, 'Later')
})

test('does not silently replace a malformed queue with an empty one', async (context) => {
  const { filename, queue } = await queueFor(context)
  await fs.writeFile(filename, JSON.stringify({ version: 2, messages: {} }))
  await assert.rejects(queue.list(), /malformed/)
  assert.deepEqual(JSON.parse(await fs.readFile(filename, 'utf8')), { version: 2, messages: {} })
})

test('a LID or group is never stored as a phone identity', async (context) => {
  const { queue } = await queueFor(context)
  const lid = await queue.add({ target: 'Ana', jid: '100000000000001@lid', phone: '100000000000001', originalJid: '100000000000001@s.whatsapp.net', text: 'Hola', at: '2026-08-03T21:00:00-03:00' })
  assert.equal(lid.phone, null)
  assert.equal(lid.originalJid, null)
  const group = await queue.add({ target: 'Grupo', jid: '120363000000000001@g.us', phone: '120363000000000001', originalJid: '120363000000000001@s.whatsapp.net', text: 'Hola', at: '2026-08-03T21:00:00-03:00' })
  assert.equal(group.originalJid, null)
  const alias = await queue.add({ target: 'ana', alias: 'ana', jid: '100000000000001@lid', phone: '59800000002', originalJid: '59800000002@s.whatsapp.net', text: 'Hola', at: '2026-08-03T21:00:00-03:00' })
  assert.deepEqual([alias.alias, alias.phone, alias.originalJid], ['ana', '59800000002', '59800000002@s.whatsapp.net'])
  assert.deepEqual(trustedPhoneIdentity({ jid: '59800000002@s.whatsapp.net', originalJid: '59800000002@s.whatsapp.net' }), { phone: '59800000002', originalJid: '59800000002@s.whatsapp.net' })
})

test('pending entries with a fabricated phone are repaired; final entries keep their audit trail', async (context) => {
  const { filename, queue } = await queueFor(context)
  const legacy = (id, status) => ({
    id, requestId: `${id}request0000`, target: 'Ana', jid: '100000000000001@lid', phone: '100000000000001', originalJid: '100000000000001@s.whatsapp.net',
    dueAt: '2026-08-03T00:00:00.000Z', status, attempts: status === 'sent' ? 1 : 0, text: 'Hola',
  })
  await fs.writeFile(filename, JSON.stringify({ version: 2, messages: [legacy('pending', 'scheduled'), legacy('final', 'sent')] }))
  const [pending, final] = await queue.list({ all: true })
  assert.equal(pending.originalJid, null)
  assert.equal(final.originalJid, '100000000000001@s.whatsapp.net')
})

test('an attempted message that leaves its window becomes failed with its last reason', async (context) => {
  const { queue, setNow } = await queueFor(context)
  const created = await queue.add({ target: 'Ana', jid: 'ana@lid', text: 'Hola', at: '2026-08-01T12:01:00-03:00' })
  setNow(Date.parse('2026-08-01T12:02:00-03:00'))
  await queue.claimDue()
  const retrying = await queue.failAttempt(created.id, Object.assign(new Error('no device'), { code: 'no_recipient_devices' }), { retryable: true })
  assert.equal(retrying.status, 'scheduled')
  assert.ok(retrying.nextAttemptAt)
  setNow(Date.parse('2026-08-01T13:30:00-03:00'))
  const [expired] = await queue.expireOverdue()
  assert.equal(expired.status, 'failed')
  assert.match(expired.lastError, /Delivery window expired.*Last attempt: no device/)
})

test('a retry is never scheduled past the delivery window', async (context) => {
  const { queue, setNow } = await queueFor(context)
  const created = await queue.add({ target: 'Ana', jid: 'ana@lid', text: 'Hola', at: '2026-08-01T12:01:00-03:00' })
  setNow(Date.parse('2026-08-01T13:00:00-03:00'))
  await queue.claimDue()
  const result = await queue.failAttempt(created.id, new Error('no device'), { retryable: true })
  assert.equal(result.status, 'failed')
})

test('a queue written before conditions existed reads the same', async (context) => {
  const { filename, queue } = await queueFor(context)
  const base = { target: 'Ana', jid: '100000000000001@lid', alias: null, phone: null, originalJid: null, text: 'Hola', dueAt: '2026-08-03T13:00:00.000Z', requestedAt: '2026-08-03T10:00:00-03:00', createdAt: '2026-08-01T15:00:00.000Z' }
  const messages = [
    { ...base, id: 'pending', requestId: 'r1', status: 'scheduled', attempts: 0 },
    { ...base, id: 'done', requestId: 'r2', status: 'sent', attempts: 1, messageId: 'WA-1', serverAckAt: '2026-08-03T13:00:01.000Z' },
    { ...base, id: 'stopped', requestId: 'r3', status: 'canceled', attempts: 0 },
  ]
  await fs.writeFile(filename, JSON.stringify({ version: 2, messages }))
  const read = await queue.list({ all: true })
  assert.deepEqual(read.map((message) => [message.id, message.status]), [['pending', 'scheduled'], ['done', 'sent'], ['stopped', 'canceled']])
  const options = { now: Date.parse('2026-08-01T16:00:00.000Z'), timeZone: 'America/Montevideo' }
  assert.match(formatScheduledMessage(read[0], options), /^pending — scheduled — .* — Ana: Hola$/)
  for (const message of read) assert.doesNotMatch(describeScheduledMessage(message, options), /Condición|Cancelado porque|En espera/)
})

test('a message without a condition is stored without any trace of one', async (context) => {
  const { filename, queue } = await queueFor(context)
  await queue.add({ target: 'Ana', jid: 'ana@lid', text: 'Hola', at: '2026-08-03T21:00:00-03:00' })
  const [stored] = JSON.parse(await fs.readFile(filename, 'utf8')).messages
  assert.deepEqual(['condition', 'cancelReason', 'waitReason', 'alertError'].filter((key) => key in stored), [])
})

test('JSON output has the same shape with and without a condition, and hides the bookkeeping', () => {
  const now = Date.parse('2026-08-01T12:00:00-03:00')
  const plain = { id: 'a', target: 'Ana', text: 'Hola', status: 'scheduled', dueAt: '2026-08-03T13:00:00.000Z' }
  const conditional = {
    ...plain,
    condition: {
      type: 'no_reply', createdAt: now / 1000, confirmedAt: now / 1000, people: [{ label: 'Ana', jids: ['ana@lid'] }, { label: 'Beto', jids: ['beto@lid'] }],
      chats: [{ kind: 'group', label: 'Equipo', jids: ['equipo@g.us'], knownIds: ['X'], coveredThrough: 1 }],
    },
  }
  assert.deepEqual(scheduledMessageJson(plain, now), { ...plain, state: 'scheduled', condition: null, cancelReason: null, waitReason: null })
  assert.deepEqual(scheduledMessageJson(conditional, now).condition, { type: 'no_reply', since: '2026-08-01T15:00:00.000Z', people: ['Ana', 'Beto'], chats: [{ kind: 'group', label: 'Equipo' }] })
  assert.equal(conditionLabel(plain), null)
  assert.equal(conditionLabel(conditional), 'si no escriben antes Ana ni Beto')
})
