import assert from 'node:assert/strict'
import test from 'node:test'
import { parseScheduleAdd, participantByName } from '../src/schedule-cli.js'

const AT = '2027-01-04T10:00:00-03:00'

test('schedule add arguments without conditions read as before', () => {
  const plain = { at: AT, ifNoReply: false, ifNoReplyFrom: [], target: 'ana', text: 'Feliz cumple' }
  assert.deepEqual(parseScheduleAdd(['--at', AT, 'ana', 'Feliz cumple']), plain)
  assert.deepEqual(parseScheduleAdd(['ana', 'Feliz', 'cumple', '--at', AT]), plain)
  assert.equal(parseScheduleAdd(['--at', AT, 'ana', '-', 'uno', '-x']).text, '- uno -x')
})

test('schedule add reads the conditions in any position', () => {
  assert.deepEqual(parseScheduleAdd(['--if-no-reply', '--at', AT, 'ana', 'Hola']), { at: AT, ifNoReply: true, ifNoReplyFrom: [], target: 'ana', text: 'Hola' })
  assert.deepEqual(parseScheduleAdd(['equipo', 'Hola', '--if-no-reply-from', 'ana', '--at', AT, '--if-no-reply-from', 'beto']).ifNoReplyFrom, ['ana', 'beto'])
})

test('an unknown or incomplete option is an error, never message text', () => {
  for (const option of ['--if-noreply', '--if-no-replies', '--json', '--if-no-reply=ana']) {
    assert.throws(() => parseScheduleAdd(['--at', AT, option, 'ana', 'Hola']), new RegExp(`Opción desconocida: ${option}\\. No programé nada`))
  }
  assert.throws(() => parseScheduleAdd(['ana', 'Hola', '--at']), /Use --at <value>/)
  assert.throws(() => parseScheduleAdd(['ana', 'Hola', '--if-no-reply-from', '--at', AT]), /Use --if-no-reply-from <value>/)
})

test('text that starts with dashes is still possible', () => {
  assert.equal(parseScheduleAdd(['--at', AT, 'ana', '--nota: llega mañana']).text, '--nota: llega mañana')
  assert.deepEqual(parseScheduleAdd(['--at', AT, '--', 'ana', '--verbose', '--if-no-reply']), { at: AT, ifNoReply: false, ifNoReplyFrom: [], target: 'ana', text: '--verbose --if-no-reply' })
})

test('a name finds one participant by whole words', () => {
  const participants = [
    { jid: '1@lid', name: 'Ana Pérez' }, { jid: '2@lid', name: 'Mariana López' }, { jid: '3@lid', name: 'Beto' },
    { jid: '4@lid', name: 'Beto Gómez', phoneNumber: '59800000004@s.whatsapp.net' }, { jid: '5@lid', name: null },
  ]
  assert.equal(participantByName('ana', participants).jid, '1@lid')
  assert.equal(participantByName('PEREZ ana', participants).jid, '1@lid')
  assert.equal(participantByName('beto', participants).jid, '3@lid', 'a full name wins over part of a longer one')
  assert.equal(participantByName('carla', participants), null)
  assert.equal(participantByName('', participants), null)
  assert.throws(() => participantByName('ana', [...participants, { jid: '6@lid', name: 'Ana Ruiz' }]), /puede ser más de una persona del grupo: Ana Pérez \(1@lid\), Ana Ruiz \(6@lid\)/)
})
