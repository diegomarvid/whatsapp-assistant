import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import net from 'node:net'
import os from 'node:os'
import { AgentProfiles } from '../src/agent-providers.js'
import { launchAgentLabel, launchAgentPlist } from '../src/launch-agent.js'
import { systemdServiceName, systemdUserUnit } from '../src/systemd-service.js'
import { startStubBridge } from './helpers/stub-bridge.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const cli = path.join(root, 'bin', 'wa.js')

const CONTACT_PHOTO = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46])
// Media lookups look at a recent window; these synthetic chats live in it.
const NOW = Math.floor(Date.now() / 1000)

const fixtures = {
  health: { connection: 'open', lastError: null, connectedAt: NOW - 3600, pendingNotificationsFlushedAt: NOW - 3600 },
  coverage: { status: 'fresh', fresh: true, reasons: [] },
  resolve: {},
  identities: {
    chats: [
      { jid: '111@lid', name: 'Gisell', lastTimestamp: 1400, messageCount: 4 },
      { jid: '222@lid', name: 'Flor', lastTimestamp: 1000, messageCount: 1 },
      { jid: 'work@g.us', name: 'Equipo Maspeak', lastTimestamp: 1350, messageCount: 9 },
      { jid: 'data@g.us', name: 'Data', lastTimestamp: NOW - 120, messageCount: 2 },
      { jid: 'datateam@g.us', name: 'Data Team', lastTimestamp: NOW - 60, messageCount: 1 },
      { jid: '333@lid', name: 'Rocío', lastTimestamp: NOW - 3600, messageCount: 2 },
    ],
    contacts: { '111@lid': { name: 'Gisell' } },
  },
  messages: [
    { jid: '111@lid', id: 'OUT-9', fromMe: true, timestamp: 1400, text: 'mi mensaje más nuevo', type: 'conversation', source: 'live' },
    { jid: '111@lid', id: 'IN-2', fromMe: false, timestamp: 1300, text: 'último entrante', pushName: 'Gisell', type: 'conversation', source: 'live' },
    { jid: '111@lid', id: 'IN-1', fromMe: false, timestamp: 1100, text: 'hola presupuesto', pushName: 'Gisell', type: 'conversation', source: 'live' },
    { jid: '222@lid', id: 'FLOR-1', fromMe: false, timestamp: 1000, text: 'mensaje de flor', pushName: 'Flor', type: 'conversation', source: 'live' },
    { jid: 'data@g.us', id: 'AUD-ME', fromMe: true, timestamp: NOW - 120, text: '', type: 'audioMessage', audioRef: 'aud-me.ogg', media: { seconds: 42, voiceNote: true }, source: 'live' },
    { jid: 'data@g.us', id: 'TXT-ME', fromMe: true, timestamp: NOW - 180, text: 'nota', type: 'conversation', source: 'live' },
    { jid: '333@lid', id: 'AUD-IN', fromMe: false, timestamp: NOW - 3600, text: '', pushName: 'Rocío', type: 'audioMessage', audioRef: null, source: 'live' },
    { jid: '59899000333@s.whatsapp.net', id: 'IMG-PN', fromMe: false, timestamp: NOW - 7200, text: '', type: 'imageMessage', imageRef: 'img.jpg', source: 'history' },
  ],
  // The phone JID is the older alias of 333@lid; the bridge answers both.
  chatAliases: { '333@lid': ['333@lid', '59899000333@s.whatsapp.net'] },
  searchResults: [
    { jid: 'work@g.us', id: 'G-1', fromMe: false, timestamp: 1350, text: 'presupuesto del grupo', pushName: 'Tomi', type: 'conversation', source: 'live' },
  ],
  events: [],
  groups: { groups: [
    { jid: 'work@g.us', subject: 'Equipo Maspeak', desc: null, participantCount: 3 },
    { jid: 'data@g.us', subject: 'Data', desc: null, participantCount: 1 },
    { jid: 'quiet@g.us', subject: 'Data Science', desc: null, participantCount: 12 },
  ] },
  postResponses: {
    '/messages/send': { sent: true, id: 'NEW-ID' },
    '/messages/react': { reacted: true },
    '/messages/edit': { edited: true },
    '/messages/revoke': { revoked: true },
    '/messages/read': { read: true },
    '/media/send': { sent: true, id: 'MEDIA-ID' },
    '/groups/create': {
      created: true,
      replayed: false,
      group: {
        jid: '120363000000000001@g.us',
        subject: 'Prueba',
        participants: [
          { jid: '999@lid', phoneNumber: '598999@s.whatsapp.net', lid: null, admin: 'superadmin' },
          { jid: '111@lid', phoneNumber: null, lid: null, admin: null },
        ],
        notAdded: ['222@lid'],
        memberAddMode: 'all_member_add',
      },
    },
    '/groups/member-add-mode': { updated: true },
  },
  postHandlers: {
    '/contacts/photo': ({ jid }) => (jid === '111@lid'
      ? { body: { jid, mimetype: 'image/jpeg', extension: 'jpg', bytes: CONTACT_PHOTO.length, data: CONTACT_PHOTO.toString('base64') } }
      : { status: 404, body: { error: 'contact_photo_unavailable', reason: 'not_found', whatsappCode: 404, message: 'WhatsApp no devuelve foto de perfil para este contacto: no tiene una o su privacidad no deja verla.' } }),
  },
}

const bridge = await startStubBridge({ fixtures })
test.after(async () => { await bridge.close() })

function wa(...args) {
  // The stub bridge lives in this process: the CLI must run asynchronously so
  // the event loop can serve its requests.
  return new Promise((resolve) => {
    execFile(process.execPath, [cli, ...args], { encoding: 'utf8', env: bridge.env }, (error, stdout, stderr) => {
      resolve({ status: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout, stderr })
    })
  })
}

function lastWrite() {
  return bridge.writes[bridge.writes.length - 1]
}

// doctor/status read the installed daemon file from HOME (LaunchAgent) or
// XDG_CONFIG_HOME (systemd): give each run its own, never the developer's.
async function daemonHome(t, nodePath = null) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'wa-daemon-home-'))
  t.after(() => fs.rm(home, { recursive: true, force: true }))
  if (nodePath) {
    const plist = path.join(home, 'Library', 'LaunchAgents', `${launchAgentLabel}.plist`)
    await fs.mkdir(path.dirname(plist), { recursive: true })
    await fs.writeFile(plist, launchAgentPlist({ nodePath, serverPath: '/pkg/src/server.js', stateRoot: bridge.stateRoot, logsDir: path.join(bridge.stateRoot, 'logs') }))
    const unit = path.join(home, '.config', 'systemd', 'user', systemdServiceName)
    await fs.mkdir(path.dirname(unit), { recursive: true })
    await fs.writeFile(unit, systemdUserUnit({ nodePath, entryPath: '/pkg/bin/wa.js', entryArguments: ['__daemon'], stateRoot: bridge.stateRoot, logsDir: path.join(bridge.stateRoot, 'logs') }))
  }
  return home
}

function waAt(home, env, ...args) {
  return new Promise((resolve) => {
    execFile(process.execPath, [cli, ...args], { encoding: 'utf8', env: { ...bridge.env, HOME: home, XDG_CONFIG_HOME: path.join(home, '.config'), ...env } }, (error, stdout, stderr) => {
      resolve({ status: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout, stderr })
    })
  })
}

async function fakeNode(dir, relative, body, mode = 0o755) {
  const filename = path.join(dir, relative)
  await fs.mkdir(path.dirname(filename), { recursive: true })
  await fs.writeFile(filename, body, { mode })
  return filename
}

const DYLD_BROKEN_NODE = '#!/bin/sh\necho "dyld[4242]: Library not loaded: /opt/homebrew/opt/llhttp/lib/libllhttp.9.4.dylib" >&2\nexit 134\n'

async function closedPort() {
  const server = net.createServer()
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  await new Promise((resolve) => server.close(resolve))
  return port
}

test('recent lists people and groups together, and --direct or --groups narrows it', async () => {
  const result = await wa('recent', '10')
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /Gisell \(/)
  assert.match(result.stdout, /Flor \(/)
  assert.match(result.stdout, /— Data \(data@g\.us\) · grupo$/m)
  assert.match(result.stdout, /— Equipo Maspeak \(work@g\.us\) · grupo$/m)
  assert.ok(result.stdout.indexOf('Data (data@g.us)') < result.stdout.indexOf('Gisell ('), 'most recent first')

  const direct = await wa('recent', '--direct')
  assert.equal(direct.status, 0, direct.stderr)
  assert.match(direct.stdout, /Gisell \(/)
  assert.doesNotMatch(direct.stdout, /@g\.us/)

  const groups = await wa('recent', '--groups', '5')
  assert.equal(groups.status, 0, groups.stderr)
  assert.match(groups.stdout, /Data \(data@g\.us\) · grupo/)
  assert.doesNotMatch(groups.stdout, /Gisell/)
})

test('find matches a WhatsApp identity with evidence', async () => {
  const result = await wa('find', 'Gisell')
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /WhatsApp: Gisell \(111@lid\)/)
})

test('find also matches groups by title from the mirror, exact title first, labelled with their JID', async () => {
  const before = bridge.reads.length
  const result = await wa('find', 'data')
  assert.equal(result.status, 0, result.stderr)
  const lines = result.stdout.trim().split('\n')
  assert.match(lines[0], /^grupo: Data \(data@g\.us\) — coincide con el título; 2 mensajes recientes; última actividad: /)
  assert.match(lines[1], /^grupo: Data Team \(datateam@g\.us\) — coincide con el título; 1 mensajes recientes; última actividad: /, 'a partial title comes after the exact one even if more recent')
  assert.doesNotMatch(result.stdout, /Data Science/, 'a group without mirrored activity is left to wa groups list')
  assert.ok(!bridge.reads.slice(before).some((line) => line.startsWith('GET /groups')), 'find never asks WhatsApp for every group')

  const alias = await wa('alias', 'add', 'datos', 'data@g.us', 'Data')
  assert.equal(alias.status, 0, alias.stderr)
  const byAlias = await wa('find', 'datos')
  assert.match(byAlias.stdout, /^alias: datos → Data \(data@g\.us\) · grupo$/m)
  await wa('alias', 'remove', 'datos')
})

test('groups list falls back to the mirror when WhatsApp cannot list groups, and says so', async () => {
  fixtures.groupsUnavailable = true
  try {
    const result = await wa('groups', 'list', 'data')
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /^\(Sólo grupos con actividad en el mirror; WhatsApp no devolvió la lista actual: /m)
    assert.match(result.stdout, / — Data \(data@g\.us\)$/m)
    assert.doesNotMatch(result.stdout, /Data Science/)
  } finally {
    delete fixtures.groupsUnavailable
  }
})

test('groups list without a filter lists every known group with JID and last activity; with text it filters by title', async () => {
  const all = await wa('groups', 'list')
  assert.equal(all.status, 0, all.stderr)
  const lines = all.stdout.trim().split('\n')
  assert.deepEqual(lines.map((line) => line.match(/\((\S+@g\.us)\)/)[1]), ['datateam@g.us', 'data@g.us', 'work@g.us', 'quiet@g.us'], 'most recent activity first')
  assert.match(lines[1], / — Data \(data@g\.us\) · 1 participante$/)
  assert.match(lines[0], / — Data Team \(datateam@g\.us\) · no figura en tus grupos actuales$/)
  assert.match(lines[3], /^sin actividad en el mirror — Data Science \(quiet@g\.us\) · 12 participantes$/)

  const limited = await wa('groups', 'list', '--limit', '1')
  assert.match(limited.stdout, /… y 3 más\. Filtrá por título/)

  const filtered = await wa('groups', 'list', 'data')
  assert.equal(filtered.status, 0, filtered.stderr)
  assert.deepEqual(filtered.stdout.trim().split('\n').map((line) => line.match(/\((\S+@g\.us)\)/)[1]), ['data@g.us', 'datateam@g.us', 'quiet@g.us'], 'exact title first')

  const none = await wa('groups', 'list', 'inexistente')
  assert.match(none.stdout, /No hay grupos con «inexistente» en el título ni una lista guardada/)
})

test('groups list keeps showing a saved private list by its name', async () => {
  const file = path.join(bridge.stateRoot, 'data', 'group-lists.json')
  await fs.writeFile(file, JSON.stringify({ lists: { trabajo: { terms: ['trabajo'], groups: [{ jid: 'work@g.us', subject: 'Equipo Maspeak', reason: 'confirmado' }] } } }))
  try {
    const result = await wa('groups', 'list', 'trabajo')
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout.trim(), 'conocido: Equipo Maspeak (work@g.us) — confirmado')
  } finally {
    await fs.rm(file, { force: true })
  }
})

test('an incomplete or unknown subcommand prints its family usage and fails, not the global help', async () => {
  for (const [args, family] of [[['groups'], 'groups'], [['groups', 'bogus'], 'groups'], [['media'], 'media'], [['schedule', 'nope'], 'schedule'], [['daemon'], 'daemon'], [['alias'], 'alias'], [['audios'], 'audios']]) {
    const result = await wa(...args)
    assert.notEqual(result.status, 0, args.join(' '))
    assert.match(result.stderr, new RegExp(`uso de wa ${family}:\\n {2}wa ${family}`), args.join(' '))
    assert.doesNotMatch(result.stderr + result.stdout, /Inicio en una instalación nueva/, args.join(' '))
  }
  const groups = await wa('groups')
  assert.match(groups.stderr, /wa groups list \[filtro\|lista\]/)
  assert.doesNotMatch(groups.stderr, /wa send /)
  const unknown = await wa('nonexistent-command')
  assert.notEqual(unknown.status, 0)
  assert.match(unknown.stderr, /Comando desconocido: nonexistent-command\. Ver: wa help commands/)
})

test('media latest finds the newest own audio in any chat, with the exact command to download it', async () => {
  const result = await wa('media', 'latest', '--type', 'audio', '--from', 'me')
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /^Búsqueda: audio · enviados por vos · chats directos y grupos · últimos 7 días/m)
  assert.match(result.stdout, / — Data \(data@g\.us\) · grupo — Vos — audio · 0:42 · nota de voz — id AUD-ME \(disponible\)$/m)
  assert.match(result.stdout, /^ {2}bajar: wa audio data@g\.us AUD-ME$/m)
  assert.match(result.stdout, /^ {2}transcribir: wa transcribe data@g\.us AUD-ME$/m)
  assert.match(result.stdout, /^Cobertura: fresh/m)
  assert.ok(bridge.reads.some((line) => line.startsWith('GET /coverage?jid=data%40g.us')), 'the chat of the result is checked for coverage')

  const incoming = await wa('media', 'latest', '--type', 'audio', '--incoming', '--json')
  assert.equal(incoming.status, 0, incoming.stderr)
  const report = JSON.parse(incoming.stdout)
  assert.equal(report.schema, 'wa-media.v1')
  assert.equal(report.count, 1)
  assert.deepEqual(
    { chat: report.media[0].chat, chatName: report.media[0].chatName, id: report.media[0].id, available: report.media[0].available, download: report.media[0].commands.download },
    { chat: '333@lid', chatName: 'Rocío', id: 'AUD-IN', available: false, download: 'wa audio 333@lid AUD-IN' },
  )
  assert.equal(report.coverage.fresh, true)

  const image = await wa('media', 'latest', '--type', 'image')
  assert.match(image.stdout, /— Rocío \(59899000333@s\.whatsapp\.net\) — Rocío — imagen — id IMG-PN/)
  assert.match(image.stdout, /bajar: wa image 59899000333@s\.whatsapp\.net IMG-PN/)

  const none = await wa('media', 'latest', '--type', 'sticker', '--since', '2h')
  assert.equal(none.status, 0, none.stderr)
  assert.match(none.stdout, /últimas 2 h/)
  assert.match(none.stdout, /Sin resultados en la ventana/)

  const bad = await wa('media', 'latest', '--type', 'gif')
  assert.notEqual(bad.status, 0)
  assert.match(bad.stderr, /Unknown --type gif/)
})

test('media latest says when the bridge or the result chat is not fresh', async () => {
  const health = fixtures.health
  fixtures.health = { connection: 'close', lastError: 'offline' }
  fixtures.coverage = { status: 'unknown', fresh: false, reasons: ['bridge_not_connected'] }
  try {
    const result = await wa('media', 'latest', '--type', 'audio', '--from', 'me')
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /^Atención: el bridge no está al día \(bridge_not_connected\); puede haber adjuntos más nuevos/m)
    assert.match(result.stdout, /cobertura del chat: unknown \(bridge_not_connected\) → wa coverage data@g\.us/)
    assert.doesNotMatch(result.stdout, /Cobertura: fresh/)
    const json = JSON.parse((await wa('media', 'latest', '--type', 'audio', '--json')).stdout)
    assert.equal(json.coverage.fresh, false)
    assert.deepEqual(json.coverage.bridge.reasons, ['bridge_not_connected'])
  } finally {
    fixtures.health = health
    fixtures.coverage = { status: 'fresh', fresh: true, reasons: [] }
  }
})

test('attachment downloads use the chat the message is stored under, and still ask for an explicit older ID', async () => {
  fixtures.postResponses['/images/download'] = { image: { path: '/tmp/wa-test-image.jpg' } }
  fixtures.postResponses['/audio/download'] = { audio: { path: '/tmp/wa-test-audio.ogg' } }
  try {
    const image = await wa('image', '333@lid', 'IMG-PN')
    assert.equal(image.status, 0, image.stderr)
    assert.equal(image.stdout.trim(), '/tmp/wa-test-image.jpg')
    assert.deepEqual(lastWrite(), { path: '/images/download', query: { jid: '59899000333@s.whatsapp.net', messageId: 'IMG-PN' }, body: null })

    const older = await wa('audio', 'data@g.us', 'OLDER-AUDIO')
    assert.equal(older.status, 0, older.stderr)
    assert.equal(older.stdout.trim(), '/tmp/wa-test-audio.ogg')
    assert.deepEqual(lastWrite().query, { jid: 'data@g.us', messageId: 'OLDER-AUDIO' })
  } finally {
    delete fixtures.postResponses['/images/download']
    delete fixtures.postResponses['/audio/download']
  }
})

test('latest returns the newest event and latest-incoming skips own messages', async () => {
  const latest = await wa('latest', 'Gisell', '--ids')
  assert.equal(latest.status, 0, latest.stderr)
  assert.match(latest.stdout, /mi mensaje más nuevo/)
  assert.match(latest.stdout, /\[id: OUT-9\]/)

  const incoming = await wa('latest-incoming', 'Gisell', '--ids')
  assert.equal(incoming.status, 0, incoming.stderr)
  assert.match(incoming.stdout, /último entrante/)
  assert.match(incoming.stdout, /\[id: IN-2\]/)
})

test('latest refuses to answer without fresh coverage', async () => {
  fixtures.coverage = { status: 'unknown', fresh: false, reasons: ['bridge_not_connected'] }
  try {
    const result = await wa('latest', 'Gisell')
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /not freshly synchronized/)
    assert.match(result.stderr, /wa coverage/)
  } finally {
    fixtures.coverage = { status: 'fresh', fresh: true, reasons: [] }
  }
})

test('an alias resolves through identities to the current chat', async () => {
  const add = await wa('alias', 'add', 'flor', '+59899111222', 'Flor')
  assert.equal(add.status, 0, add.stderr)
  const result = await wa('latest-incoming', 'flor')
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /mensaje de flor/)
})

test('an alias can point to a LID and is never re-encoded as a phone number', async () => {
  const add = await wa('alias', 'add', 'gi', '111@lid', 'Gi')
  assert.equal(add.status, 0, add.stderr)
  assert.match(add.stdout, /gi → Gi \(111@lid\)/)
  const stored = JSON.parse(await fs.readFile(path.join(bridge.stateRoot, 'data', 'aliases.json'), 'utf8'))
  assert.deepEqual(stored.gi, { phone: null, jid: '111@lid', name: 'Gi' })
  const list = await wa('aliases')
  assert.match(list.stdout, /gi → Gi \(111@lid\)/)
  const result = await wa('latest-incoming', 'gi')
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /último entrante/)
})

test('alias add rejects something that is neither a phone nor a JID', async () => {
  const result = await wa('alias', 'add', 'nadie', 'Diego Ventura')
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /no es un teléfono ni un JID/)
  const stored = JSON.parse(await fs.readFile(path.join(bridge.stateRoot, 'data', 'aliases.json'), 'utf8'))
  assert.equal(stored.nadie, undefined)
})

test('alias remove deletes a saved alias and reports an unknown one', async () => {
  const add = await wa('alias', 'add', 'temporal', '+59899000111')
  assert.equal(add.status, 0, add.stderr)
  const removed = await wa('alias', 'remove', 'temporal')
  assert.equal(removed.status, 0, removed.stderr)
  assert.match(removed.stdout, /Alias removed: temporal/)
  const stored = JSON.parse(await fs.readFile(path.join(bridge.stateRoot, 'data', 'aliases.json'), 'utf8'))
  assert.equal(stored.temporal, undefined)
  const again = await wa('alias', 'rm', 'temporal')
  assert.notEqual(again.status, 0)
  assert.match(again.stderr, /No hay un alias/)
})

test('search-all queries the bridge with scope and group list', async () => {
  const dataDir = path.join(bridge.stateRoot, 'data')
  await fs.writeFile(path.join(dataDir, 'group-lists.json'), JSON.stringify({ lists: { maspeak: { terms: ['maspeak'], groups: [{ jid: 'work@g.us' }] } } }))
  const result = await wa('search-all', 'presupuesto', '--since', '2d', '--groups', 'maspeak')
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /\[Equipo Maspeak \(work@g\.us\)\] .*presupuesto del grupo/)
  const searchRead = bridge.reads.find((line) => line.includes('/search?t=presupuesto'))
  assert.ok(searchRead, 'the CLI must delegate search-all to the bridge full-text index')
  assert.match(searchRead, /scope=groups/)
  assert.match(searchRead, /jids=work%40g\.us/)
  assert.match(searchRead, /since=172800/)
})

test('search inside a chat delegates terms, direction and window to the bridge index', async () => {
  const result = await wa('search', 'flor', 'precio final', 'hotel', '--from', 'incoming', '--date', '2026-10-01', '--json')
  assert.equal(result.status, 0, result.stderr)
  const searchRead = bridge.reads.filter((line) => line.startsWith('GET /search?')).at(-1)
  const parameters = new URL(`http://bridge${searchRead.slice(4)}`).searchParams
  assert.deepEqual(parameters.getAll('t'), ['precio final', 'hotel'])
  assert.equal(parameters.get('direction'), 'incoming')
  assert.ok(parameters.get('jid'), 'the chat is resolved before searching')
  assert.equal(Number(parameters.get('before')) - Number(parameters.get('after')), 86400)
  assert.equal(JSON.parse(result.stdout).schema, 'wa-search.v1')
})

test('history reads a past window without the fixed 200-message cap', async () => {
  const result = await wa('history', 'flor', '500', '--before', '2026-10-01')
  assert.equal(result.status, 0, result.stderr)
  const messagesRead = bridge.reads.filter((line) => line.startsWith('GET /messages?')).at(-1)
  assert.match(messagesRead, /limit=500/)
  assert.match(messagesRead, /until=\d+/)
})

test('review returns a fresh, bounded, contextual evidence packet with canonical identity', async () => {
  const now = Math.floor(Date.now() / 1000)
  const additions = [
    { jid: '111@lid', id: 'TODAY-BEFORE', fromMe: false, timestamp: now - 180, text: 'che escucha', pushName: 'Gisell', type: 'conversation', source: 'live' },
    { jid: '111@lid', id: 'TODAY-IP', fromMe: false, timestamp: now - 120, text: 'La IP es dinámica', pushName: 'Gisell', type: 'conversation', source: 'live' },
    { jid: '111@lid', id: 'TODAY-AUDIO', fromMe: true, timestamp: now - 60, text: '', pushName: 'Diego', type: 'audioMessage', audioRef: 'today.bin', source: 'live' },
  ]
  fixtures.messages.push(...additions)
  try {
    const result = await wa('review', 'Gisell', '--date', 'today', '--start', '00:00', '--end', '23:59', '--from', 'incoming', '--any', 'IP', 'dinamica', 'estática', '--context', '1', '--ids', '--json')
    assert.equal(result.status, 0, result.stderr)
    const report = JSON.parse(result.stdout)
    assert.equal(report.schemaVersion, 'wa-review.v1')
    assert.equal(report.chat.jid, '111@lid')
    assert.equal(report.coverage.fresh, true)
    assert.deepEqual(report.query.terms, ['IP', 'dinamica', 'estática'])
    assert.equal(report.query.matching, 'whole-word-or-phrase')
    assert.equal(report.query.from, 'incoming')
    assert.match(report.window.localSince, /^\d{4}-\d{2}-\d{2} 00:00:00$/)
    assert.match(report.window.localUntil, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/)
    assert.deepEqual(report.matches.map((match) => match.id), ['TODAY-IP'])
    assert.equal(report.matches[0].text, 'La IP es dinámica')
    assert.match(report.matches[0].localTimestamp, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/)
    assert.equal(report.timeline.every((message) => Boolean(message.localTimestamp)), true)
    assert.deepEqual(report.timeline.map((message) => message.id), ['TODAY-BEFORE', 'TODAY-IP', 'TODAY-AUDIO'])
    assert.deepEqual(report.media.map((message) => message.id), ['TODAY-AUDIO'])
    assert.ok(bridge.reads.some((line) => line.includes('/messages?jid=111%40lid&limit=10000')))
  } finally {
    fixtures.messages.splice(fixtures.messages.length - additions.length, additions.length)
  }
})

test('review rejects unknown flags instead of turning them into search text', async () => {
  const result = await wa('review', 'Gisell', '--any', 'IP', '--bogus')
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /Unknown review option/)
})

test('reply quotes the confirmed latest incoming message', async () => {
  const result = await wa('reply', 'Gisell', 'latest-incoming', 'Entendido')
  assert.equal(result.status, 0, result.stderr)
  const write = lastWrite()
  assert.equal(write.path, '/messages/send')
  assert.deepEqual(write.query, {})
  assert.equal(write.body.jid, '111@lid')
  assert.equal(write.body.text, 'Entendido')
  assert.equal(write.body.replyToMessageId, 'IN-2')
  assert.deepEqual(write.body.mentions, [])
  assert.match(write.body.requestId, /^[A-Za-z0-9_-]{16,128}$/)
})

test('groups create sends the resolved people once and reports who was not added', async () => {
  const result = await wa('groups', 'create', 'Prueba', 'Gisell', 'Flor', 'Gisell')
  assert.equal(result.status, 0, result.stderr)
  const write = lastWrite()
  assert.equal(write.path, '/groups/create')
  assert.equal(write.body.subject, 'Prueba')
  assert.deepEqual(write.body.participants, ['111@lid', '222@lid'])
  assert.equal(write.body.memberAddMode, 'all_member_add', 'groups default to everyone being able to add people')
  assert.match(write.body.requestId, /^[A-Za-z0-9_-]{16,128}$/)
  assert.match(result.stdout, /Cualquier participante puede agregar gente/)
  assert.match(result.stdout, /Grupo creado: Prueba \(120363000000000001@g\.us\)/)
  assert.match(result.stdout, /No quedó en el grupo: Flor \(222@lid\)/)
})

test('groups create --admins-add keeps adding people to admins', async () => {
  const result = await wa('groups', 'create', 'Solo admins', 'Gisell', '--admins-add')
  assert.equal(result.status, 0, result.stderr)
  assert.equal(lastWrite().path, '/groups/create')
  assert.equal(lastWrite().body.memberAddMode, 'admin_add')
  assert.deepEqual(lastWrite().body.participants, ['111@lid'])
})

test('groups member-add changes who can add participants on an existing group', async () => {
  const result = await wa('groups', 'member-add', 'work@g.us', 'all')
  assert.equal(result.status, 0, result.stderr)
  assert.equal(lastWrite().path, '/groups/member-add-mode')
  assert.deepEqual(lastWrite().body, { jid: 'work@g.us', mode: 'all_member_add' })
  assert.match(result.stdout, /Equipo Maspeak: cualquier participante puede agregar gente/)
  const writes = bridge.writes.length
  const bad = await wa('groups', 'member-add', 'work@g.us', 'everyone')
  assert.notEqual(bad.status, 0)
  const notGroup = await wa('groups', 'member-add', '111@lid', 'all')
  assert.notEqual(notGroup.status, 0)
  assert.equal(bridge.writes.length, writes)
})

test('groups create refuses a group as a participant and needs a name and people', async () => {
  const writes = bridge.writes.length
  const group = await wa('groups', 'create', 'Prueba', 'work@g.us')
  assert.notEqual(group.status, 0)
  assert.match(group.stderr, /not a person/)
  const empty = await wa('groups', 'create', 'Prueba')
  assert.notEqual(empty.status, 0)
  assert.match(empty.stderr, /wa groups create/)
  assert.equal(bridge.writes.length, writes)
})

test('groups photo sends the absolute image path for a known group only', async () => {
  const image = path.join(bridge.stateRoot, 'group-photo-test.png')
  await fs.writeFile(image, Buffer.from([0x89, 0x50, 0x4e, 0x47]))
  try {
    const result = await wa('groups', 'photo', 'work@g.us', image)
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(lastWrite().body, { jid: 'work@g.us', filePath: path.resolve(image) })
    assert.equal(lastWrite().path, '/groups/photo')
    assert.match(result.stdout, /Foto actualizada: Equipo Maspeak \(work@g\.us\)/)
    const writes = bridge.writes.length
    const notGroup = await wa('groups', 'photo', '111@lid', image)
    assert.notEqual(notGroup.status, 0)
    const notImage = await wa('groups', 'photo', 'work@g.us', cli)
    assert.notEqual(notImage.status, 0)
    assert.match(notImage.stderr, /JPG, PNG or WebP/)
    const unknown = await wa('groups', 'photo', 'other@g.us', image)
    assert.notEqual(unknown.status, 0)
    assert.equal(bridge.writes.length, writes)
  } finally {
    await fs.rm(image, { force: true })
  }
})

test('contacts photo saves the profile photo of a resolved contact and prints its absolute path', async () => {
  const out = path.join(bridge.stateRoot, 'nested', 'gisell.jpg')
  const result = await wa('contacts', 'photo', 'Gisell', '--out', out)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout.trim(), path.resolve(out))
  assert.deepEqual(await fs.readFile(out), CONTACT_PHOTO)
  assert.deepEqual(lastWrite(), { path: '/contacts/photo', query: {}, body: { jid: '111@lid' } })

  const byDefault = await wa('contacts', 'photo', 'Gisell')
  assert.equal(byDefault.status, 0, byDefault.stderr)
  const file = byDefault.stdout.trim()
  try {
    assert.match(file, /^\/tmp\/wa-photo-gisell-\d+\.jpg$/)
    assert.deepEqual(await fs.readFile(file), CONTACT_PHOTO)
  } finally {
    await fs.rm(file, { force: true })
  }
})

test('contacts photo fails clearly without a visible photo, and only for a person', async () => {
  const hidden = await wa('contacts', 'photo', 'Flor')
  assert.notEqual(hidden.status, 0)
  assert.equal(hidden.stdout, '')
  assert.match(hidden.stderr, /no tiene una o su privacidad no deja verla/)
  assert.deepEqual(lastWrite().body, { jid: '222@lid' })

  const writes = bridge.writes.length
  const group = await wa('contacts', 'photo', 'work@g.us')
  assert.notEqual(group.status, 0)
  assert.match(group.stderr, /not a person/)
  const missing = await wa('contacts', 'photo')
  assert.notEqual(missing.status, 0)
  assert.match(missing.stderr, /wa contacts photo/)
  const noOut = await wa('contacts', 'photo', 'Gisell', '--out')
  assert.notEqual(noOut.status, 0)
  assert.equal(bridge.writes.length, writes)
})

test('react targets the selected message id', async () => {
  const result = await wa('react', 'Gisell', 'latest-incoming', '👍')
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(lastWrite().body, { jid: '111@lid', messageId: 'IN-2', emoji: '👍' })
})

test('edit only accepts own messages and targets the right id', async () => {
  const denied = await wa('edit', 'Gisell', 'IN-2', 'nuevo texto')
  assert.notEqual(denied.status, 0)
  assert.match(denied.stderr, /sent by this account/)

  const result = await wa('edit', 'Gisell', 'latest', 'nuevo texto')
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(lastWrite(), { path: '/messages/edit', query: {}, body: { jid: '111@lid', messageId: 'OUT-9', text: 'nuevo texto' } })
})

test('unsend revokes the latest own message', async () => {
  const result = await wa('unsend', 'Gisell', 'latest')
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(lastWrite(), { path: '/messages/revoke', query: {}, body: { jid: '111@lid', messageId: 'OUT-9' } })
})

test('mark-read emits an explicit read receipt for an incoming message', async () => {
  const result = await wa('mark-read', 'Gisell', 'latest-incoming')
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(lastWrite(), { path: '/messages/read', query: {}, body: { jid: '111@lid', messageId: 'IN-2' } })

  const denied = await wa('mark-read', 'Gisell', 'OUT-9')
  assert.notEqual(denied.status, 0)
  assert.match(denied.stderr, /incoming message/)
})

test('send-image can quote a message with --reply-to', async () => {
  const image = path.join(bridge.stateRoot, 'foto.png')
  await fs.writeFile(image, Buffer.from('89504e470d0a1a0a', 'hex'))
  const result = await wa('send-image', 'Gisell', image, 'una caption', '--reply-to', 'latest-incoming')
  assert.equal(result.status, 0, result.stderr)
  const write = lastWrite()
  assert.equal(write.path, '/media/send')
  assert.equal(write.body.kind, 'image')
  assert.equal(write.body.caption, 'una caption')
  assert.equal(write.body.replyToMessageId, 'IN-2')
  assert.match(write.body.requestId, /^[A-Za-z0-9_-]{16,128}$/)
})

test('send-file gives the bridge a durable idempotency request id', async () => {
  const document = path.join(bridge.stateRoot, 'recap.pdf')
  await fs.writeFile(document, '%PDF-test')
  const result = await wa('send-file', 'Gisell', document, 'resumen')
  assert.equal(result.status, 0, result.stderr)
  const write = lastWrite()
  assert.equal(write.path, '/documents/send')
  assert.equal(write.body.caption, 'resumen')
  assert.match(write.body.requestId, /^[A-Za-z0-9_-]{16,128}$/)
})

test('calls and group-events consult the events endpoint', async () => {
  const calls = await wa('calls', 'Gisell')
  assert.equal(calls.status, 0, calls.stderr)
  assert.ok(bridge.reads.some((line) => line.includes('/events?kind=call')))

  const events = await wa('group-events', 'work@g.us')
  assert.equal(events.status, 0, events.stderr)
  assert.ok(bridge.reads.some((line) => line.includes('/events?kind=group')))
})

test('draft and trigger tools preserve literal text and scoped typed decisions', async () => {
  const text = 'Texto con "comillas", $variable y `backticks`\nOtra línea'
  const submit = await wa('automation', 'draft', 'submit', '--text', text, '--reason', 'Contexto')
  assert.equal(submit.status, 0, submit.stderr)
  assert.deepEqual(lastWrite(), { path: '/automation/draft', query: {}, body: { text, reason: 'Contexto' } })
  const decision = await wa('automation', 'draft', 'decide', 'revise', '--revision', '2', '--cursor', '13', '--reply', '13', '--reason', 'Cambios pedidos', '--text', text)
  assert.equal(decision.status, 0, decision.stderr)
  assert.deepEqual(lastWrite(), { path: '/automation/draft/decision', query: {}, body: { action: 'revise', revision: 2, cursor: 13, replyId: '13', reason: 'Cambios pedidos', text } })
  const trigger = await wa('automation', 'prompt', 'trigger', 'generic-task', '--key', 'stable-operation', '--reason', 'Caller context')
  assert.equal(trigger.status, 0, trigger.stderr)
  assert.deepEqual(lastWrite(), { path: '/automation/trigger', query: {}, body: { name: 'generic-task', key: 'stable-operation', reason: 'Caller context' } })
})

test('automation creation preserves numeric group JIDs instead of treating them as phone numbers', async () => {
  const prompt = path.join(bridge.stateRoot, 'group-prompt.md')
  await fs.writeFile(prompt, 'Reply to the authorized group.', { mode: 0o600 })
  const profiles = new AgentProfiles(path.join(bridge.stateRoot, 'data', 'agent-profiles.json'))
  await profiles.set({ name: 'group-profile', provider: 'claude', model: 'opus', promptFile: prompt })
  const fakebin = path.join(bridge.stateRoot, 'fakebin')
  await fs.mkdir(fakebin)
  await fs.writeFile(path.join(fakebin, 'claude'), '#!/bin/sh\necho "--model --no-session-persistence --tools --strict-mcp-config --system-prompt-file --output-format --effort"\n', { mode: 0o700 })
  const args = [cli, 'automation', 'prompt', 'add', 'numeric-group', '--from', '12345@g.us', '--to', '12345@g.us', '--profile', 'group-profile', '--any', '--mode', 'live', '--paused', '--yes']
  const created = await new Promise((resolve) => execFile(process.execPath, args, { encoding: 'utf8', env: { ...bridge.env, PATH: `${fakebin}:${bridge.env.PATH}` } }, (error, stdout, stderr) => resolve({ error, stdout, stderr })))
  assert.equal(created.error, null, created.stderr)
  const shown = await wa('automation', 'prompt', 'show', 'numeric-group', '--json')
  assert.equal(shown.status, 0, shown.stderr)
  const { rule } = JSON.parse(shown.stdout)
  assert.equal(rule.sourceOriginalJid, '12345@g.us')
  assert.equal(rule.destinationOriginalJid, '12345@g.us')
  assert.equal(rule.status, 'paused')
})

test('schedule add never re-encodes a LID or group as a phone number', async () => {
  const at = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString()
  for (const target of ['Gisell', '111@lid', 'work@g.us']) {
    const result = await wa('schedule', 'add', '--at', at, target, 'Hola')
    assert.equal(result.status, 0, result.stderr)
  }
  const queue = JSON.parse(await fs.readFile(path.join(bridge.stateRoot, 'data', 'scheduled-messages.json'), 'utf8'))
  const added = queue.messages.slice(-3)
  assert.deepEqual(added.map((message) => [message.jid, message.phone, message.originalJid]), [
    ['111@lid', null, null],
    ['111@lid', null, null],
    ['work@g.us', null, null],
  ])
  assert.ok(added.every((message) => !JSON.stringify(message).includes('@s.whatsapp.net')))
  const shown = await wa('schedule', 'show', added[0].id)
  assert.equal(shown.status, 0, shown.stderr)
  assert.match(shown.stdout, /Estado: scheduled/)
  assert.match(shown.stdout, /Destinatario: Gisell/)
})

const queueFile = (name) => path.join(bridge.stateRoot, 'data', name)
const readQueue = async (name) => JSON.parse(await fs.readFile(queueFile(name), 'utf8').catch(() => '{"messages":[]}')).messages
const tomorrow = () => new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString()

// Answers POST /scheduled like the bridge does: stores the entry in the
// conditional queue with the condition it evaluated, and returns it.
async function withConditionalBridge(run, { answer } = {}) {
  const { ScheduledMessages } = await import('../src/scheduled-messages.js')
  const group = fixtures.groups.groups[0]
  group.participants = [
    { jid: '111@lid', name: 'Gisell Pérez', admin: 'admin', phoneNumber: '598000@s.whatsapp.net' },
    { jid: '333@lid', name: null, admin: null, phoneNumber: '598333@s.whatsapp.net' },
  ]
  const stored = { version: 2, messages: [] }
  fixtures.postHandlers['/scheduled'] = answer || (({ condition, at, ...entry }) => {
    const createdAt = Math.floor(Date.now() / 1000)
    const people = condition.from.length ? condition.from : [{ jid: entry.jid, label: entry.target }]
    const message = {
      ...entry, id: `c0nd${stored.messages.length}`.padEnd(32, '0'), requestId: 'r', dueAt: new Date(at).toISOString(), status: 'scheduled', attempts: 0,
      condition: {
        type: 'no_reply', createdAt, confirmedAt: createdAt, people: people.map(({ jid, label }) => ({ label, jids: [jid] })),
        chats: [{ kind: condition.from.length ? 'group' : 'direct', label: entry.target, jids: [entry.jid], knownIds: ['SECRET-BOOKKEEPING'] }],
      },
    }
    stored.messages.push(message)
    writeFileSync(queueFile('scheduled-conditional.json'), JSON.stringify(stored))
    return { body: { message } }
  })
  try {
    await run(new ScheduledMessages(queueFile('scheduled-conditional.json')))
  } finally {
    delete fixtures.postHandlers['/scheduled']
    delete group.participants
    await fs.rm(queueFile('scheduled-conditional.json'), { force: true })
  }
}

test('a message without conditions never asks the bridge and prints what it always printed', async () => {
  const writesBefore = bridge.writes.length
  const result = await wa('schedule', 'add', 'Gisell', 'Feliz', 'cumple', '--at', tomorrow())
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /^Scheduled [0-9a-f]{32} for .+ \(.+\) \(Gisell\)\.\n$/)
  assert.equal(bridge.writes.length, writesBefore)
  const entry = (await readQueue('scheduled-messages.json')).at(-1)
  assert.deepEqual([entry.text, 'condition' in entry], ['Feliz cumple', false])
  assert.equal((await readQueue('scheduled-conditional.json')).length, 0)
})

test('--if-no-reply is created by the bridge and lives next to the others in list, show and cancel', async () => {
  await withConditionalBridge(async () => {
    const ordinary = await readQueue('scheduled-messages.json')
    const at = tomorrow()
    const result = await wa('schedule', 'add', '--at', at, '--if-no-reply', 'Gisell', '¿Pudiste verlo?')
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /Sale sólo si no escribe antes Gisell\. Mira el chat directo con Gisell\. Si escribís vos/)
    assert.deepEqual([lastWrite().path, lastWrite().body], ['/scheduled', {
      target: 'Gisell', jid: '111@lid', alias: null, phone: null, originalJid: null, text: '¿Pudiste verlo?', at, condition: { type: 'no_reply', from: [] },
    }])
    assert.deepEqual(await readQueue('scheduled-messages.json'), ordinary, 'an older bridge must never see it')

    const [entry] = await readQueue('scheduled-conditional.json')
    const list = await wa('schedule', 'list')
    assert.match(list.stdout, /Gisell \[si no escribe antes Gisell\]: ¿Pudiste verlo\?/)
    assert.match(list.stdout, /Gisell: Feliz cumple/)
    const json = JSON.parse((await wa('schedule', 'list', '--json')).stdout)
    assert.equal(json.length, ordinary.filter((message) => message.status === 'scheduled').length + 1)
    assert.deepEqual(json.find((message) => message.id === entry.id).condition.people, ['Gisell'])
    assert.doesNotMatch(JSON.stringify(json), /SECRET-BOOKKEEPING/)

    assert.match((await wa('schedule', 'show', entry.id)).stdout, /Condición: sale sólo si no escribe antes Gisell \(mira el chat directo con Gisell\)/)
    assert.equal(JSON.parse((await wa('schedule', 'show', entry.id, '--json')).stdout).state, 'scheduled')
    const canceled = await wa('schedule', 'cancel', entry.id)
    assert.equal(canceled.status, 0, canceled.stderr)
    assert.equal((await readQueue('scheduled-conditional.json'))[0].status, 'canceled')
  })
})

test('a group condition needs the person, found by name among the participants', async () => {
  await withConditionalBridge(async () => {
    const at = tomorrow()
    const writesBefore = bridge.writes.length
    const missing = await wa('schedule', 'add', '--at', at, '--if-no-reply', 'work@g.us', 'Hola')
    assert.notEqual(missing.status, 0)
    assert.match(missing.stderr, /--if-no-reply-from <contacto>.*No programé nada\.\nParticipantes:\n {2}Gisell Pérez \(598000@s\.whatsapp\.net\)\n {2}598333@s\.whatsapp\.net/)
    const direct = await wa('schedule', 'add', '--at', at, '--if-no-reply-from', 'Gisell', 'Gisell', 'Hola')
    assert.notEqual(direct.status, 0)
    assert.match(direct.stderr, /es para grupos/)
    assert.equal(bridge.writes.length, writesBefore)

    const added = await wa('schedule', 'add', '--at', at, '--if-no-reply-from', 'gisell', '--if-no-reply-from', '333@lid', 'work@g.us', 'Hola')
    assert.equal(added.status, 0, added.stderr)
    assert.deepEqual(lastWrite().body.condition, { type: 'no_reply', from: [{ jid: '111@lid', label: 'Gisell Pérez' }, { jid: '333@lid', label: '333@lid' }] })
    assert.match((await wa('groups', 'participants', 'work@g.us')).stdout, /^111@lid — Gisell Pérez — admin\n333@lid$/m)
  })
})

test('an unknown schedule option schedules nothing', async () => {
  const before = await readQueue('scheduled-messages.json')
  const writesBefore = bridge.writes.length
  const result = await wa('schedule', 'add', '--at', tomorrow(), '--if-noreply', 'Gisell', 'Hola')
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /Opción desconocida: --if-noreply\. No programé nada/)
  assert.deepEqual(await readQueue('scheduled-messages.json'), before)
  assert.equal(bridge.writes.length, writesBefore)
})

test('a bridge that does not know conditions, or refuses one, leaves nothing scheduled', async () => {
  const before = await readQueue('scheduled-messages.json')
  const add = () => wa('schedule', 'add', '--at', tomorrow(), '--if-no-reply', 'Gisell', 'Hola')
  for (const status of [404, 405]) {
    await withConditionalBridge(async () => {
      const result = await add()
      assert.notEqual(result.status, 0)
      assert.match(result.stderr, /No programé nada: el daemon que está corriendo es de una versión anterior.*wa daemon restart/)
    }, { answer: () => ({ status, body: { error: status === 404 ? 'not_found' : 'method_not_allowed' } }) })
  }
  await withConditionalBridge(async () => {
    const result = await add()
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /No programé nada: ahora no puedo saber/)
  }, { answer: () => ({ status: 409, body: { error: 'not_covered', message: 'No programé nada: ahora no puedo saber si ya te escribieron.' } }) })
  assert.deepEqual(await readQueue('scheduled-messages.json'), before)
  assert.deepEqual(await readQueue('scheduled-conditional.json'), [])
})

test('a damaged conditional file does not hide the ordinary queue', async () => {
  await fs.writeFile(queueFile('scheduled-conditional.json'), '{"version":2,"messages":{}}')
  try {
    const result = await wa('schedule', 'list')
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /No pude leer los programados con condición/)
    assert.match(result.stdout, /Gisell: Feliz cumple/)
  } finally {
    await fs.rm(queueFile('scheduled-conditional.json'), { force: true })
  }
})

test('schedule alerts can be configured and exercised without touching WhatsApp', async () => {
  const output = path.join(bridge.stateRoot, 'alert-output.txt')
  const set = await wa('schedule', 'alerts', 'set', '/bin/sh', '-c', 'cat > "$0"; printf "%s" "$1" > "$0.summary"', output)
  assert.equal(set.status, 0, set.stderr)
  const writesBefore = bridge.writes.length
  const tested = await wa('schedule', 'alerts', 'test')
  assert.equal(tested.status, 0, tested.stderr)
  assert.match(tested.stdout, /command/)
  assert.equal(JSON.parse(await fs.readFile(output, 'utf8')).kind, 'scheduled_message')
  assert.match(await fs.readFile(`${output}.summary`, 'utf8'), /wa schedule show 0{32}/)
  assert.equal(bridge.writes.length, writesBefore, 'an alert test never calls the bridge')
  assert.equal((await wa('schedule', 'alerts', 'clear')).status, 0)
})

test('an explicit send reports the WhatsApp server ack and an equivalent-identity fallback', async () => {
  fixtures.postResponses['/messages/send'] = { sent: true, id: 'ACKED-ID', delivery: { jid: '598000@s.whatsapp.net', requestedJid: '111@lid', fallbackFrom: '111@lid', recipientDevices: 1, serverAckAt: 1793620804 } }
  try {
    const result = await wa('send', 'Gisell', 'hola con ack')
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /Sent \(ACKED-ID\) to 598000@s\.whatsapp\.net \(equivalent of 111@lid, which had no WhatsApp device\); WhatsApp server ack received\./)
  } finally {
    fixtures.postResponses['/messages/send'] = { sent: true, id: 'NEW-ID' }
  }
})

test('a request recorded before the upgrade keeps its request ID for LID and group targets', async () => {
  // 0.12.1 fingerprinted a LID or group contact by its numeric user part.
  const { PendingOutboundRequests } = await import('../src/pending-outbound-requests.js')
  const pending = new PendingOutboundRequests(path.join(bridge.stateRoot, 'data', 'pending-outbound-requests.json'))
  const lidText = 'respuesta perdida antes de actualizar'
  const before = await pending.claim({ kind: 'text', to: '111', text: lidText, mentions: [], replyToMessageId: null })
  const sent = await wa('send', 'Gisell', lidText)
  assert.equal(sent.status, 0, sent.stderr)
  assert.equal(lastWrite().body.requestId, before.requestId)

  const groupText = 'mensaje de grupo perdido'
  const groupBefore = await pending.claim({ kind: 'text', to: '120363000000000001', text: groupText, mentions: [], replyToMessageId: null })
  const groupSent = await wa('send', '120363000000000001@g.us', groupText)
  assert.equal(groupSent.status, 0, groupSent.stderr)
  assert.equal(lastWrite().body.requestId, groupBefore.requestId)
})

test('doctor does not call an open link that stopped delivering ready', async (t) => {
  const saved = fixtures.health
  const home = await daemonHome(t)
  const wa = (...args) => waAt(home, {}, ...args)
  try {
    fixtures.health = { connection: 'open', lastError: null, ingestionHealthy: true, linkHealth: { status: 'healthy', healthy: true, reasons: [] } }
    const ready = JSON.parse((await wa('doctor')).stdout)
    assert.equal(ready.healthy, true)
    assert.equal(ready.nextStep, 'ready')
    assert.deepEqual(ready.warnings, [])
    // The 2026-11-12 incident as /health now reports it.
    fixtures.health = {
      connection: 'open', lastError: null, healthy: false, ingestionHealthy: false,
      linkHealth: { status: 'unhealthy', healthy: false, reasons: ['offline_queue_not_flushed', 'unacked_stanza_stream_errors'], streamErrors: { unackedLast3h: 4, lastUnacked: { unackedClass: 'status' } } },
    }
    const result = await wa('doctor')
    assert.equal(result.status, 0, result.stderr)
    const report = JSON.parse(result.stdout)
    assert.equal(report.healthy, false)
    assert.match(report.nextStep, /offline queue/)
    assert.match(report.nextStep, /class=status/)
    assert.doesNotMatch(report.nextStep, /wa setup/, 'a stalled queue is never a reason to link again')
    assert.match(report.nextStep, /Do not reset auth/)
    fixtures.health = { connection: 'open', lastError: null, ingestionHealthy: true, linkHealth: { status: 'pending', healthy: false, reasons: [] } }
    assert.match(JSON.parse((await wa('doctor')).stdout).nextStep, /still delivering the offline queue/)
  } finally {
    fixtures.health = saved
  }
})

test('doctor names a daemon Node.js binary that can no longer start, even while the link is healthy', async (t) => {
  const saved = fixtures.health
  fixtures.health = { connection: 'open', lastError: null, ingestionHealthy: true, linkHealth: { status: 'healthy', healthy: true, reasons: [] } }
  try {
    // The 2026-12-28 incident: still running from memory, unable to restart.
    const brew = await fs.mkdtemp(path.join(os.tmpdir(), 'wa-brew-'))
    t.after(() => fs.rm(brew, { recursive: true, force: true }))
    const broken = await fakeNode(brew, 'Cellar/node/26.5.0/bin/node', DYLD_BROKEN_NODE)
    const report = JSON.parse((await waAt(await daemonHome(t, broken), {}, 'doctor')).stdout)
    assert.equal(report.healthy, true, 'the running link itself is fine')
    assert.equal(report.daemon.node.path, broken)
    assert.equal(report.daemon.node.problem, 'fails_to_start')
    assert.equal(report.daemon.node.runs, false)
    assert.match(report.daemon.node.error, /Library not loaded: .*libllhttp\.9\.4\.dylib/)
    assert.match(report.nextStep, /fails to start .*Run `wa setup` \(or `wa daemon install`\)/)
    assert.equal(report.nextStep, report.daemon.node.advice)

    const missing = path.join(brew, 'Cellar', 'node', '26.4.0', 'bin', 'node')
    const gone = JSON.parse((await waAt(await daemonHome(t, missing), {}, 'doctor')).stdout)
    assert.equal(gone.daemon.node.problem, 'missing')
    assert.match(gone.nextStep, /no longer exists/)
  } finally {
    fixtures.health = saved
  }
})

test('doctor warns about a working versioned Homebrew node without hiding ready', async (t) => {
  const saved = fixtures.health
  fixtures.health = { connection: 'open', lastError: null, ingestionHealthy: true, linkHealth: { status: 'healthy', healthy: true, reasons: [] } }
  try {
    const prefix = await fs.mkdtemp(path.join(os.tmpdir(), 'wa-brew-'))
    t.after(() => fs.rm(prefix, { recursive: true, force: true }))
    const pinned = await fakeNode(prefix, 'Cellar/node/26.5.0/bin/node', '#!/bin/sh\necho v26.5.0\n')
    await fs.mkdir(path.join(prefix, 'opt'))
    await fs.symlink(path.join('..', 'Cellar', 'node', '26.5.0'), path.join(prefix, 'opt', 'node'))
    const report = JSON.parse((await waAt(await daemonHome(t, pinned), {}, 'doctor')).stdout)
    assert.equal(report.nextStep, 'ready')
    assert.equal(report.daemon.node.problem, 'versioned_homebrew_path')
    assert.equal(report.daemon.node.version, 'v26.5.0')
    assert.equal(report.daemon.node.stablePath, path.join(prefix, 'opt', 'node', 'bin', 'node'))
    assert.equal(report.warnings.length, 1)
    assert.match(report.warnings[0], /versioned Homebrew path.*wa setup/)

    const stable = JSON.parse((await waAt(await daemonHome(t, path.join(prefix, 'opt', 'node', 'bin', 'node')), {}, 'doctor')).stdout)
    assert.equal(stable.daemon.node.problem, null)
    assert.equal(stable.daemon.node.advice, null)
    assert.deepEqual(stable.warnings, [])
  } finally {
    fixtures.health = saved
  }
})

// `wa daemon restart` / `wa daemon install` against fake launchctl/systemctl
// that only log their arguments, with daemon files in a temporary HOME. The
// guard proves the fakes win before anything could reach the real service.
async function fakeServiceManager(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wa-fake-service-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const log = path.join(dir, 'calls.log')
  for (const name of ['launchctl', 'systemctl']) {
    await fakeNode(dir, `bin/${name}`, `#!/bin/sh\necho "${name} $*" >> "$FAKE_SERVICE_LOG"\necho fake-${name}\n`)
  }
  const env = { PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`, FAKE_SERVICE_LOG: log }
  for (const name of ['launchctl', 'systemctl']) {
    const probe = await new Promise((resolve) => execFile(process.execPath, ['-e', `process.stdout.write(require('node:child_process').spawnSync('${name}', ['__probe'], { encoding: 'utf8' }).stdout)`], { env: { ...process.env, ...env } }, (error, stdout) => resolve(stdout)))
    assert.equal(probe.trim(), `fake-${name}`, `the fake ${name} must resolve first`)
  }
  await fs.rm(log, { force: true })
  return { env, calls: async () => (await fs.readFile(log, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean) }
}

function daemonFile(home) {
  return process.platform === 'linux'
    ? path.join(home, '.config', 'systemd', 'user', systemdServiceName)
    : path.join(home, 'Library', 'LaunchAgents', `${launchAgentLabel}.plist`)
}

const restartCall = process.platform === 'linux' ? `systemctl --user restart ${systemdServiceName}` : `launchctl kickstart -k gui/${process.getuid()}/${launchAgentLabel}`

test('daemon restart with a working Node.js binary restarts exactly as before', { skip: !['darwin', 'linux'].includes(process.platform) }, async (t) => {
  const service = await fakeServiceManager(t)
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wa-node-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const working = await fakeNode(dir, 'bin/node', '#!/bin/sh\necho v26.6.0\n')
  const home = await daemonHome(t, working)
  const before = await fs.readFile(daemonFile(home), 'utf8')
  const result = await waAt(home, service.env, 'daemon', 'restart')
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout.trim(), 'Daemon restarted.')
  assert.deepEqual(await service.calls(), [restartCall])
  assert.equal(await fs.readFile(daemonFile(home), 'utf8'), before)
})

test('daemon restart with a broken Node.js binary rewrites the daemon with the working one setup would write', { skip: !['darwin', 'linux'].includes(process.platform) }, async (t) => {
  const service = await fakeServiceManager(t)
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wa-node-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const broken = await fakeNode(dir, 'Cellar/node/26.5.0/bin/node', DYLD_BROKEN_NODE)
  const working = await fakeNode(dir, 'working/bin/node', '#!/bin/sh\necho v26.6.0\n')
  const home = await daemonHome(t, broken)
  const result = await waAt(home, { ...service.env, WA_DAEMON_NODE: working }, 'daemon', 'restart')
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /fails to start \(dyld\[4242\]: Library not loaded: .*\), so it was not restarted as is: rewrote the daemon with `.*working\/bin\/node` and restarted it/)
  const rewritten = await fs.readFile(daemonFile(home), 'utf8')
  assert.ok(rewritten.includes(working), 'the daemon file now names the working node')
  assert.ok(!rewritten.includes(broken))
  assert.ok(rewritten.includes(`${path.dirname(working)}:/usr/local/bin:/usr/bin:/bin`), 'and its directory in PATH')
  const calls = await service.calls()
  if (process.platform === 'linux') {
    assert.deepEqual(calls, ['systemctl --user show-environment', 'systemctl --user daemon-reload', `systemctl --user enable --now ${systemdServiceName}`, restartCall])
  } else {
    assert.deepEqual(calls, [`launchctl bootout gui/${process.getuid()} ${daemonFile(home)}`, `launchctl bootstrap gui/${process.getuid()} ${daemonFile(home)}`])
  }
})

test('daemon restart refuses, leaving the bridge alone, when no working Node.js binary can be written', { skip: !['darwin', 'linux'].includes(process.platform) }, async (t) => {
  const service = await fakeServiceManager(t)
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wa-node-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const broken = await fakeNode(dir, 'Cellar/node/26.5.0/bin/node', DYLD_BROKEN_NODE)
  const home = await daemonHome(t, broken)
  const before = await fs.readFile(daemonFile(home), 'utf8')

  // setup would write the same broken path
  const same = await waAt(home, { ...service.env, WA_DAEMON_NODE: broken }, 'daemon', 'restart')
  assert.notEqual(same.status, 0)
  assert.match(same.stderr, /^wa: Not restarting: the daemon's Node\.js binary `.*Cellar\/node\/26\.5\.0\/bin\/node` fails to start \(dyld/m)
  assert.match(same.stderr, /`wa setup` would write that same path: repair that Node\.js installation \(`brew reinstall node`\)/)
  assert.match(same.stderr, /The running bridge was left alone\./)

  // setup would write another binary that does not start either
  const alsoBroken = await fakeNode(dir, 'other/bin/node', '#!/bin/sh\nexit 1\n', 0o644)
  const other = await waAt(home, { ...service.env, WA_DAEMON_NODE: alsoBroken }, 'daemon', 'restart')
  assert.notEqual(other.status, 0)
  assert.match(other.stderr, /would write instead, `.*other\/bin\/node`, is not executable too/)

  assert.deepEqual(await service.calls(), [], 'launchctl/systemctl were never called')
  assert.equal(await fs.readFile(daemonFile(home), 'utf8'), before, 'the daemon file is untouched')
})

test('daemon install refuses a Node.js binary that cannot start before writing or restarting anything', { skip: !['darwin', 'linux'].includes(process.platform) }, async (t) => {
  const service = await fakeServiceManager(t)
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wa-node-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const broken = await fakeNode(dir, 'Cellar/node/26.5.0/bin/node', DYLD_BROKEN_NODE)
  const home = await daemonHome(t)
  const result = await waAt(home, { ...service.env, WA_DAEMON_NODE: broken }, 'daemon', 'install')
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /Not installing the daemon: the Node\.js binary it would run, `.*Cellar\/node\/26\.5\.0\/bin\/node`, fails to start \(dyld/)
  assert.match(result.stderr, /The daemon file and any running bridge were left alone\./)
  assert.equal(await fs.access(daemonFile(home)).then(() => true, () => false), false)
  assert.deepEqual((await service.calls()).filter((call) => !call.endsWith('show-environment')), [])
})

test('status explains a bridge that is down because its Node.js binary cannot start', async (t) => {
  const brew = await fs.mkdtemp(path.join(os.tmpdir(), 'wa-brew-'))
  t.after(() => fs.rm(brew, { recursive: true, force: true }))
  const broken = await fakeNode(brew, 'Cellar/node/26.5.0/bin/node', DYLD_BROKEN_NODE)
  const home = await daemonHome(t, broken)
  const down = await waAt(home, { WA_BRIDGE_PORT: String(await closedPort()) }, 'status')
  assert.notEqual(down.status, 0)
  assert.match(down.stderr, /WhatsApp observer unavailable/)
  assert.match(down.stderr, /fails to start \(dyld\[4242\]: Library not loaded/)
  assert.match(down.stderr, /Run `wa setup`/)

  // A bridge that is down for another reason keeps the plain error.
  const fine = await fakeNode(brew, 'fine/node', '#!/bin/sh\necho v26.6.0\n')
  const plain = await waAt(await daemonHome(t, fine), { WA_BRIDGE_PORT: String(await closedPort()) }, 'status')
  assert.notEqual(plain.status, 0)
  assert.match(plain.stderr, /WhatsApp observer unavailable/)
  assert.doesNotMatch(plain.stderr, /wa setup/)

  // Running from memory: health still prints, with a warning on stderr only.
  const missing = path.join(brew, 'Cellar', 'node', '26.4.0', 'bin', 'node')
  const up = await waAt(await daemonHome(t, missing), {}, 'status')
  assert.equal(up.status, 0, up.stderr)
  assert.equal(JSON.parse(up.stdout).connection, 'open')
  assert.match(up.stderr, /^wa: warning: The daemon's Node\.js binary .* no longer exists/m)
  const clean = await waAt(await daemonHome(t), {}, 'status')
  assert.equal(clean.status, 0)
  assert.doesNotMatch(clean.stderr, /wa: warning/)
})
