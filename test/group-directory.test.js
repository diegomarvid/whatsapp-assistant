import assert from 'node:assert/strict'
import test from 'node:test'
import { formatGroupLine, groupsMatchingTitle, mergeGroups, sortGroupsByActivity } from '../src/group-directory.js'

const live = [
  { jid: 'data@g.us', subject: 'Data', participantCount: 1 },
  { jid: 'science@g.us', subject: 'Data Science', participantCount: 12 },
  { jid: 'renamed@g.us', subject: 'Equipo nuevo', participantCount: 4 },
]
const chats = [
  { jid: 'data@g.us', name: 'Data', lastTimestamp: 1_800_000_000, messageCount: 3 },
  { jid: 'renamed@g.us', name: 'Metadata', lastTimestamp: 1_799_000_000, messageCount: 9 },
  { jid: 'left@g.us', name: 'Datos viejos', lastTimestamp: 1_790_000_000, messageCount: 2 },
  { jid: '111@lid', name: 'Data persona', lastTimestamp: 1_800_000_001, messageCount: 1 },
]

test('known groups merge the live list (current titles) with mirror activity, and mark mirror-only groups', () => {
  const groups = mergeGroups(live, chats)
  assert.deepEqual(groups.map((group) => group.jid).sort(), ['data@g.us', 'left@g.us', 'renamed@g.us', 'science@g.us'], 'people are never groups')
  const byJid = Object.fromEntries(groups.map((group) => [group.jid, group]))
  assert.equal(byJid['renamed@g.us'].subject, 'Equipo nuevo')
  assert.equal(byJid['renamed@g.us'].mirrorName, 'Metadata')
  assert.equal(byJid['science@g.us'].lastTimestamp, null)
  assert.equal(byJid['science@g.us'].participating, true)
  assert.equal(byJid['left@g.us'].participating, false)
  assert.equal(mergeGroups(null, chats).find((group) => group.jid === 'left@g.us').participating, null, 'without the live list nobody knows')
})

test('title matching puts the exact title first, ignores case and accents, and still finds a renamed group by its old title', () => {
  const groups = mergeGroups(live, chats)
  const hits = groupsMatchingTitle('DATA', groups)
  assert.deepEqual(hits.map((group) => group.jid), ['data@g.us', 'science@g.us', 'renamed@g.us'])
  assert.equal(hits[2].matchedPreviousTitle, true)
  assert.deepEqual(groupsMatchingTitle('datos', groups).map((group) => group.jid), ['left@g.us'])
  assert.deepEqual(groupsMatchingTitle('ciénce', groups).map((group) => group.jid), ['science@g.us'])
  assert.deepEqual(groupsMatchingTitle('  ', groups), [])
})

test('group lines show activity, title, JID and participant count', () => {
  const groups = sortGroupsByActivity(mergeGroups(live, chats))
  assert.deepEqual(groups.map((group) => group.jid), ['data@g.us', 'renamed@g.us', 'left@g.us', 'science@g.us'])
  assert.match(formatGroupLine(groups[0]), /^.+ — Data \(data@g\.us\) · 1 participante$/)
  assert.equal(formatGroupLine(groups[3]), 'sin actividad en el mirror — Data Science (science@g.us) · 12 participantes')
  assert.match(formatGroupLine(groups[2]), /Datos viejos \(left@g\.us\) · no figura en tus grupos actuales$/)
})
