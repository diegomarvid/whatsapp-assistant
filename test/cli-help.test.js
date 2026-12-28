import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const cli = path.join(root, 'bin', 'wa.js')

test('help gives a new user and an AI an actionable onboarding path', () => {
  const result = spawnSync(process.execPath, [cli, '--help'], { encoding: 'utf8' })
  assert.equal(result.status, 0)
  assert.match(result.stdout, /brew install whatsapp-assistant/)
  assert.match(result.stdout, /Linux \/ VPS/)
  assert.match(result.stdout, /loginctl enable-linger/)
  assert.match(result.stdout, /nvm install 22/)
  assert.match(result.stdout, /wa setup/)
  assert.match(result.stdout, /wa doctor/)
  assert.match(result.stdout, /history-policy show\|set/)
  assert.match(result.stdout, /latest-incoming/)
  assert.match(result.stdout, /wa help ai/)
  assert.match(result.stdout, /wa help review/)
  assert.match(result.stdout, /wa help commands/)
  assert.match(result.stdout, /wa image <alias or phone> <message-id>/)
  assert.match(result.stdout, /wa locations\|contacts\|polls\|calls\|links/)
  assert.match(result.stdout, /wa contacts photo <alias\|phone\|jid> \[--out <archivo\.jpg>\]/)
  assert.doesNotMatch(result.stdout, /image-text/)
})

test('AI help maps common situations to a safe executable workflow', () => {
  const result = spawnSync(process.execPath, [cli, 'help', 'ai'], { encoding: 'utf8' })
  assert.equal(result.status, 0)
  assert.match(result.stdout, /Elegí el comando según la situación/)
  assert.match(result.stdout, /wa latest-incoming tomi --ids/)
  assert.match(result.stdout, /wa review tomi --date today/)
  assert.match(result.stdout, /--start 09:00 --end 11:00/)
  assert.match(result.stdout, /wa search-all "Oracle"/)
  assert.match(result.stdout, /“Te mandé un audio” \(sin decir el chat\)\n {4}wa media latest --type audio --from me/)
  assert.match(result.stdout, /un grupo\.” \(grupos por título, con su JID\)\n {4}wa find "Data" .*\n {4}wa groups list data .*también los inactivos/)
  assert.match(result.stdout, /Nunca enviar, responder, reaccionar/)
})

test('help lists the cross-chat media lookup and group listing everywhere an AI looks', () => {
  const usage = spawnSync(process.execPath, [cli, '--help'], { encoding: 'utf8' })
  assert.match(usage.stdout, /wa media latest \[--type audio\|image\|video\|file\|sticker\] \[--from me\|incoming\] \[--since 2h\|7d\]/)
  assert.match(usage.stdout, /wa groups list \[filtro\|lista\]/)
  assert.match(usage.stdout, /wa recent \[limit\] \[--direct\|--groups\]/)
  const commands = spawnSync(process.execPath, [cli, 'help', 'commands'], { encoding: 'utf8' })
  assert.match(commands.stdout, /wa media latest .*— El adjunto más nuevo en cualquier chat/)
  assert.match(commands.stdout, /wa groups list \[filtro\] .*— Todos los grupos conocidos con JID y última actividad/)
  assert.match(commands.stdout, /wa recent \[limit\] .*directos y grupos/)
  const media = spawnSync(process.execPath, [cli, 'help', 'media'], { encoding: 'utf8' })
  assert.match(media.stdout, /wa media latest --type audio --from me/)
})

test('review help explains when to search, expand by local time, or use another command', () => {
  const result = spawnSync(process.execPath, [cli, 'help', 'review'], { encoding: 'utf8' })
  assert.equal(result.status, 0)
  assert.match(result.stdout, /persona \+ período \+ tema/)
  assert.match(result.stdout, /Primer paso/)
  assert.match(result.stdout, /Segundo paso/)
  assert.match(result.stdout, /Sin --any ni --all devuelve todos los mensajes/)
  assert.match(result.stdout, /Usá latest-incoming/)
  assert.match(result.stdout, /Usá search-all/)
})

test('command catalog describes every public family by the situation it solves', () => {
  const result = spawnSync(process.execPath, [cli, 'help', 'commands'], { encoding: 'utf8' })
  assert.equal(result.status, 0)
  for (const expected of [
    'Estado, instalación y recuperación',
    'Identidad y descubrimiento',
    'Lectura y búsqueda',
    'Hechos estructurados',
    'Media',
    'Acciones; requieren pedido explícito',
    'Trabajo futuro y automatización',
  ]) assert.match(result.stdout, new RegExp(expected))
  assert.match(result.stdout, /wa review <contacto>/)
  assert.match(result.stdout, /wa send <contacto>/)
  assert.match(result.stdout, /wa automation prompt/)
})

test('setup help explains the QR flow without needing a running bridge', () => {
  const result = spawnSync(process.execPath, [cli, 'help', 'setup'], { encoding: 'utf8' })
  assert.equal(result.status, 0)
  assert.match(result.stdout, /Dispositivos vinculados/)
  assert.match(result.stdout, /connection = open/)
  assert.match(result.stdout, /Node 22/)
  assert.match(result.stdout, /nvm install 22/)
  assert.match(result.stdout, /No ejecutar wa con sudo/)
})

test('messages help explains that links are structural URLs for the calling AI to inspect', () => {
  const result = spawnSync(process.execPath, [cli, 'help', 'messages'], { encoding: 'utf8' })
  assert.equal(result.status, 0)
  assert.match(result.stdout, /wa links contacto/)
  assert.match(result.stdout, /URLs http\(s\) literales/)
  assert.match(result.stdout, /no abre, resume ni clasifica sitios/)
  assert.match(result.stdout, /--start 09:00 --end 11:00/)
  assert.match(result.stdout, /todos los mensajes de ese tramo horario/)
})

test('setup help discloses extended-history sync tradeoffs', () => {
  const result = spawnSync(process.execPath, [cli, 'help', 'setup'], { encoding: 'utf8' })
  assert.equal(result.status, 0)
  assert.match(result.stdout, /7 días es el default privado/)
  assert.match(result.stdout, /WhatsApp decide cuánto historial entrega/)
  assert.match(result.stdout, /wa history-policy set 7/)
})

test('data help distinguishes recent synced facts from live observed events', () => {
  const result = spawnSync(process.execPath, [cli, 'help', 'data'], { encoding: 'utf8' })
  assert.equal(result.status, 0)
  assert.match(result.stdout, /antes de instalar/)
  assert.match(result.stdout, /No se puede reconstruir retroactivamente/)
  assert.match(result.stdout, /Desde que el bridge está conectado y sano/)
  assert.match(result.stdout, /sin read receipt no significa/)
  assert.match(result.stdout, /view-once no se exponen/)
})

test('transcription doctor identifies an incomplete private runtime instead of calling it ready', () => {
  const result = spawnSync(process.execPath, [cli, 'transcribe', 'doctor'], {
    encoding: 'utf8',
    env: { ...process.env, WA_STATE_DIR: path.join('/tmp', `wa-transcribe-doctor-${process.pid}`) },
  })
  assert.equal(result.status, 0)
  const doctor = JSON.parse(result.stdout)
  assert.equal(doctor.runtimeInstalled, false)
  assert.match(doctor.nextStep, /Run `wa transcribe`/)
})

test('AI provider help separates free diagnostics from an explicit billable validation', () => {
  const result = spawnSync(process.execPath, [cli, 'help', 'agents'], { encoding: 'utf8' })
  assert.equal(result.status, 0)
  assert.match(result.stdout, /wa agents doctor seguimiento/)
  assert.match(result.stdout, /no consume tokens/)
  assert.match(result.stdout, /puede consumir el proveedor/)
  assert.match(result.stdout, /no crean reglas ni envían WhatsApps/)
})

test('automation help documents observation, judge, human control and outcomes', () => {
  const result = spawnSync(process.execPath, [cli, 'help', 'automation'], { encoding: 'utf8' })
  assert.equal(result.status, 0)
  for (const term of ['wa automation prompt add', '--mode observe|live', '--judge', 'human|release', 'wa automation decision', 'wa automation result', 'no se convierte en envíos', 'inciertos no se reintentan']) assert.ok(result.stdout.includes(term), term)
})

test('scheduling help tells a message that always goes out from one that waits for an answer', () => {
  const help = (...topic) => spawnSync(process.execPath, [cli, ...topic], { encoding: 'utf8' }).stdout
  assert.match(help('--help'), /wa schedule add --at <ISO-with-timezone> --if-no-reply <alias or phone> <message>/)
  assert.match(help('--help'), /--if-no-reply-from <person>.* <group> <message>/)
  assert.match(help('help', 'ai'), /sale siempre[\s\S]*se cancela si escribe antes[\s\S]*--if-no-reply ana/)
  assert.match(help('help', 'commands'), /wa schedule add\|list\|show\|cancel\|alerts .*--if-no-reply/)
  const schedule = help('help', 'schedule')
  assert.match(schedule, /Sin opciones sale siempre/)
  assert.match(schedule, /En un grupo siempre hay que nombrar a la persona/)
  assert.match(schedule, /No se reactiva solo/)
  assert.match(schedule, /Ante la duda no sale/)
})
