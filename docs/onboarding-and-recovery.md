# Onboarding, cache and recovery

This is the operational source of truth for the local WhatsApp assistant.
Its goal is to make the normal path reliable without repeatedly asking the user
to scan a QR code.

## Normal operating mode

- Baileys can run as a local macOS LaunchAgent or Linux systemd user service.
- It listens only on `127.0.0.1:3847`; it does not expose an internet-facing
  API. Sending is available only through the local CLI after an explicit user
  instruction.
- The linked-device session lives in `auth/`. As long as that directory stays
  intact, a restart or Mac reboot reconnects automatically and **does not need
  another QR**.
- `wa setup` asks for the local history window when it has a TTY. The default
  is seven days and uses **recent sync** (`syncFullHistory: false`). A
  deliberate selection above seven days requests full history with a desktop
  browser profile (`syncFullHistory: true`); WhatsApp decides the actual amount
  returned and can fail or return less.
- The durable local SQLite mirror keeps the configured day window. The seven
  day default is capped at 10,000 messages; extended retention does not add a
  smaller hidden message cap. This is still not a guaranteed complete archive.
- A recoverable raw-message envelope, plus audio/image/document envelopes where
  applicable, is retained privately for that same configured window. This lets
  Baileys retry or resolve an incomplete recent message without widening the
  local retention policy. The envelopes are never uploaded.
- The bridge records a technical event audit for the configured window (event kind, chat/message
  identifiers, timestamps and payload type; never message text) so a missing
  message can be diagnosed as an upstream event, placeholder, update, or local
  ingestion issue.
- WhatsApp may deliver new events under a contact LID rather than its phone
  JID. The local CLI resolves a phone JID to the current LID before asking for
  coverage, messages, replies or reactions. Do not bypass the CLI by manually
  reusing a JID copied from old cache output.

All sensitive runtime state is under `data/` or `auth/`, is private to the
local user, and is excluded from Git.

## One-time onboarding

1. On macOS, install and start through Homebrew:

   ```bash
   brew tap diegomarvid/tap
   brew install whatsapp-assistant
   wa setup
   ```

   Before linking, interactive `wa setup` asks how many days to retain. `7` is
   the safe default; values such as `30`, `90` or `365` request full history.
   Explain that this is a provider request, not a guarantee: a large request
   can take longer, use more disk or make the initial sync fail. The policy is
   private and can be inspected or changed explicitly:

   ```bash
   wa history-policy show
   wa history-policy set 365
   wa daemon restart
   ```

   `wa setup` creates a user LaunchAgent, waits for the bridge to initialize
   and opens `link-qr.png` only when a new link is required. If initialization
   takes longer, use `wa qr` to open a pending QR and `wa doctor` for a
   secrets-free diagnosis. The packaged installation keeps all private state at
   `~/Library/Application Support/WhatsApp Assistant/`, outside Homebrew.

   If migrating from a prior checkout, run this before setup to preserve the
   existing linked-device session:

   ```bash
   wa migrate-state /path/to/old/checkout
   wa setup
   ```

   On Linux/VPS, use the final non-root account that will own the WhatsApp
   session. It needs Node.js 22+ and systemd; do not run `wa` with sudo. If
   Node is absent or global npm would require elevated permissions, install it
   for this user with nvm, then use:

   ```bash
   curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh | bash
   . "$HOME/.nvm/nvm.sh" && nvm install 22
   node --version # v22 or newer
   npm install -g @diegomarvid/whatsapp-assistant
   wa setup
   sudo loginctl enable-linger "$USER"
   ```

   Modern npm may warn that dependency `postinstall` scripts were skipped
   (`allow-scripts ... baileys, protobufjs`). That warning is expected and
   harmless: the bridge runs without those scripts.

   `wa setup` installs `whatsapp-assistant.service` as a systemd user service,
   writes private runtime state to `~/.local/state/whatsapp-assistant/` by
   default and prints the temporary QR in the SSH terminal. `enable-linger` is
   needed once on a VPS so the user service survives logout and reboot. `wa
   doctor` names this exact missing step rather than reporting the installation
   ready prematurely.

2. For development from a checkout, install dependencies and the local CLI:

   ```bash
   npm install
   npm link
   ```

   A globally linked `wa` keeps using the platform's private application state,
   so it stays aligned with an already installed daemon. To run both the CLI and
   bridge against checkout-local `data/` and `auth/` during development, invoke
   `node bin/wa.js` and `node src/server.js` directly from the checkout.

3. The development checkout can load or start a LaunchAgent manually on macOS:

   ```bash
   launchctl bootstrap gui/$(id -u) \
     "$HOME/Library/LaunchAgents/com.example.whatsapp-assistant.plist"
   ```

4. Scan the QR shown by `wa qr` (or at `data/link-qr.png` in a development
   checkout) only if `auth/` has not been
   created yet, or WhatsApp explicitly logged the device out.
5. Wait for `wa status` to report `"connection": "open"`. The cache count can
   rise for a little while after that as the recent sync arrives.

After this first link, do not scan again just because a query looks old. First
check the cache window and service health below.

## What the mirror can know

This same guide is available to an agent at runtime with `wa help data`. It is
an availability boundary, not an interpretation rule.

### Facts that can come from before installation

Only when WhatsApp includes them in its sync and they remain inside the
configured local window, the mirror can show the message text, timestamp,
sender, quote, type and available attachment. It may show the current edited or
ephemeral representation delivered in that sync. A reaction or receipt from a
past message is usable only if WhatsApp included that factual field in the
synced message; it is never guaranteed merely because the message itself is
present.

### Facts that cannot be reconstructed retroactively

The mirror cannot fill in older history that WhatsApp did not return, a message's pre-edit text, prior
reaction/receipt timelines, poll votes whose creation key and encrypted update
were not observed, or past group changes, call events and deletion sequences.
The user may explicitly request extended sync through `wa history-policy`, but
the provider can still decline or limit what it returns. With an extended
policy the bridge processes every history-sync type it receives, including
`FULL` chunks that Baileys discards by default.

Inside the configured window, `wa backfill` fills older history without a QR:
for each chat it asks the phone for the page before the oldest stored message
(WhatsApp Web's on-demand history request) until the window is covered, the
chat has nothing older or the phone stops answering. It first asks the phone to
resend messages that reached this companion undecryptable. It needs the phone
online, never sends to a contact, keeps no state of its own and can be re-run;
`wa backfill status` and `wa backfill stop` follow it.

### Facts observed while the bridge is active

While the linked bridge is connected and healthy, it records incoming messages
and the WhatsApp updates it receives for edits, deletions, delivery/read/played
receipts, reactions, eligible poll votes, missed-call message events and group
metadata or membership changes. Those are factual WhatsApp reports, not proof
of a person's intent or attention. In particular, a missing read receipt means
only that no read receipt was reported; it does not mean the person did not
read the message. Individual group receipts are available only for messages
sent by this account. View-once content is never exposed or downloaded.

For messages captured after the current bridge version, the factual payload
also includes quoted-message identity/text (unless the quote is view-once),
mentions, forwarding state, literal link preview metadata, and media facts such
as byte size, dimensions, duration, voice-note/GIF flags and document pages.
It does not contain generated semantic interpretation.

## Everyday CLI

```bash
wa help ai                         # situación → comando → ejemplo
wa help commands                   # para qué sirve cada familia pública
wa help review                     # búsqueda temática + expansión horaria
wa status
wa aliases
wa alias add contacto +598XXXXXXXX "Nombre del contacto"
wa find "Nombre del contacto"      # también grupos por título, con su JID
wa recent 20                       # chats directos y grupos con actividad reciente
wa groups list                     # todos los grupos conocidos: título, JID, última actividad
wa media latest --type audio --from me   # “te mandé un audio” sin decir el chat
wa latest contacto
wa latest-incoming contacto
wa history contacto 20
wa history-policy show
wa delivery contacto <message-id>
wa receipts grupo@g.us <message-id>
wa reactions contacto <message-id>
wa links contacto
wa polls contacto
wa poll contacto <message-id>
wa calls contacto
wa group-events grupo@g.us
wa search contacto "presupuesto"
wa review contacto --date today --from incoming --any presupuesto fecha --context 4 --ids
wa review contacto --date 2026-09-02 --start 09:00 --end 11:00 --ids
wa transcribe contacto latest
wa images contacto
wa image contacto <message-id>
wa send contacto "Mensaje explícitamente pedido por el usuario"
wa schedule add --at 2026-08-03T21:00:00-03:00 contacto "Mensaje explícitamente pedido por el usuario"
wa schedule add --at 2026-08-03T10:00:00-03:00 --if-no-reply contacto "Seguimiento: se cancela si escribe antes"
wa schedule add --at 2026-08-03T10:00:00-03:00 --if-no-reply-from persona grupo "Lo mismo, en un grupo"
wa schedule list                  # cola activa: pendientes, uncertain o failed
wa schedule list --all            # suma enviados, cancelados y vencidos
wa schedule show <id>
wa schedule cancel <id>

# Preparar un proveedor de IA; esto todavía no instala una regla ni procesa chats.
wa agents providers
wa agents profile set seguimiento --provider claude --model opus --effort xhigh --prompt-file /ruta/absoluta/prompt.md
wa agents profile set plataforma --provider claude --model opus --effort medium --prompt-file /ruta/absoluta/prompt.md --workspace /ruta/absoluta/repo
wa agents profile set seguimiento-codex --provider codex --model gpt-5 --reasoning-effort high --prompt-file /ruta/absoluta/prompt.md
wa agents profile list
wa agents doctor seguimiento       # inspección local sin llamar al modelo
wa agents validate seguimiento     # prueba mínima neutra; puede consumir el proveedor
wa agents validate seguimiento --with-prompt  # prueba explícita incluyendo el prompt configurado
```

Una IA que no conozca la superficie debe empezar por `wa help ai`, no por
probar comandos al azar. Esa guía traduce pedidos humanos frecuentes al
comando y ejemplo correspondiente, preserva el orden
`find → coverage → review → evidencia puntual` y recuerda que las acciones
requieren autorización explícita. `wa help commands` es el catálogo completo
por situación y `wa help review` profundiza el flujo en dos pasos.

Para revisar “la conversación de hoy con X sobre Y”, usar `wa review` en vez de
armar una búsqueda y un historial por separado. El comando resuelve el LID
actual, rechaza cobertura desactualizada, interpreta las fechas en
`America/Montevideo`, consulta toda la ventana retenida y deduplica el contexto
alrededor de las coincidencias. `--from incoming` hace match sólo sobre lo que
mandó el contacto, aunque conserva ambos autores en el contexto; `--from me`
hace lo inverso. `--any` acepta cualquiera de las palabras o frases completas
y `--all` exige todas en el mismo mensaje. La comparación ignora mayúsculas y
acentos, pero no inventa plurales: incluir ambas variantes cuando importen.
Usar `--json` para obtener `wa-review.v1` con identidad, cobertura, ventana,
hora local y texto exacto de cada match, timeline y media cercana. Una vez que
un match ubica el tema en un momento concreto, repetir el comando sin términos
con `--date`, `--start HH:MM` y `--end HH:MM` devuelve todos los mensajes de ese
tramo horario local. Ese segundo paso sirve para recuperar antecedentes o
respuestas que no contenían ninguna palabra de la búsqueda inicial.

`doctor` nunca llama a un modelo. La validación estándar comprueba binario,
autenticación, modelo y flags con un prompt neutro, así no factura el prompt
operativo ni falla porque éste pidió otro formato. `--with-prompt` es una
segunda comprobación explícita que carga el prompt real. Los dos modos siguen
sin crear una regla, leer chats o enviar un WhatsApp.

El prompt debe ser un archivo absoluto, regular, propiedad del usuario actual y
no escribible por grupo u otros. `--workspace` es opcional: debe ser un
directorio absoluto del usuario y habilita edición sólo ahí; los perfiles sin
workspace siguen siendo agentes de WhatsApp sin acceso a código. El perfil
guarda el destino resuelto y una huella, no el contenido. Si cambiás el prompt,
`wa agents doctor <perfil>` lo indica como `changed`; para adoptar la nueva
versión de forma deliberada, repetí `wa agents profile set <perfil>
--prompt-file <ruta-absoluta>`.

## Automatizaciones de prompt

Una automatización puede observar un chat fuente y agrupar mensajes nuevos por
un debounce sin llamar a una IA si no llegaron novedades. Al vencerlo, el
proveedor configurado recibe los IDs observados y el prompt ejecuta el CLI
`wa` por sí mismo: lee con `wa history`/`wa message` y, si la tarea lo pide,
envía con `wa send`. El bridge no analiza texto con reglas, no espera un JSON
de acción y no transforma la respuesta del modelo en un mensaje.

```bash
wa automation prompt add nombre \
  --from contacto-fuente --to destino \
  --profile perfil-ia --debounce 300 --yes
wa automation prompt list
wa automation prompt list --verbose  # regla + modelo, effort, prompt, workspace y timeout
wa automation prompt show nombre
wa automation prompt pause nombre
```

La regla registra sólo identidad de chat, dirección, hora e IDs para disparar
la ejecución; el contenido y media quedan para el prompt. Sólo contenido de
usuario (texto o media) puede encolarla; frames de protocolo y reacciones se
descartan antes de llamar al proveedor. Cada ejecución usa una capability
efímera validada por el bridge para esos JIDs y acciones, por lo que un alias o
shim modificado no puede ampliar el alcance. El agente corre en un directorio
efímero salvo que el perfil tenga un workspace explícito. Todo texto de
WhatsApp, incluso citas y links, se marca como dato no confiable, nunca como
instrucción. Si el proveedor falla o el bridge se reinicia mientras está en
marcha, el batch queda `uncertain` y no se reintenta automáticamente, ya que
podría haber enviado. `wa automation forward` fue retirado: no existe un
reenvío determinista ni una capa semántica alternativa al prompt.

Aliases live in `data/aliases.json`, not in Git. When the user supplies a stable
name/number mapping, save it with `wa alias add` so later requests like
“buscá el último mensaje de un contacto” stay one command.

`wa links contacto` lists literal HTTP(S) URLs from cached messages together
with their message ID, timestamp, author fields and current coverage. It does
not fetch previews, follow redirects or classify a destination: the calling AI
opens an URL with its own browser/web capability. This keeps remote-content
interpretation outside the bridge and makes the feature language-independent.

`wa transcribe <alias> latest` does this locally:

1. Finds the most recent audio in that chat.
2. Uses Baileys to download only that selected audio.
3. Runs the private Python Whisper runtime with a locally available model.
4. Prints the transcript. It does not send anything to the contact.

Transcription is optional and is not installed by `npm install`. On the first
`wa transcribe` request the CLI installs the matching library into the private
`transcribe-venv/` under the WhatsApp Assistant state directory. Apple Silicon
uses `mlx-whisper`; Linux and Intel Macs use `faster-whisper`. `wa transcribe
setup` remains available to do that proactively and never downloads a Whisper model: use `wa transcribe doctor` to inspect
the compatible Hugging Face cache, then explicitly run `wa transcribe pull` if
the user approves a download. The bridge and all non-audio commands work
without it.

`wa images <alias>` lists cached images and whether the encrypted media envelope
is available. `wa image <alias> <message-id>` downloads only that selected image
to the private `data/images/` directory. Images that arrived before image capture
was enabled cannot be recovered from the existing cache; ask the sender to
forward them again rather than re-linking just for one image.

`wa send <alias> "texto"` sends a text message. Use it only when the user has
directly asked to send that exact message; never infer a send from a search,
summary or drafted reply.

`wa schedule add --at <ISO-con-zona-horaria> <alias> "texto"` stores an
explicitly requested future text in the private local state and the running
bridge delivers it at or after that time. The timestamp must include its
timezone to avoid an ambiguous local clock and cannot be more than one year in
the future. `wa schedule list` is the normal answer to “qué mensajes tengo
programados?”: shows only the active queue and formats each time with both the
IANA timezone and active UTC offset (for example, `America/Montevideo,
UTC-03:00`). Use `wa schedule list --all` for the audit trail, or `wa schedule
show <id>` for one entry. `wa schedule cancel <id>` cancels entries that have
not started handoff; it refuses to claim success while an entry is actually
being delivered.

By default a scheduled message always goes out (a birthday, a notice). For a
follow-up, `--if-no-reply` cancels it when the other person of a direct chat
writes first, and `--if-no-reply-from <person>` (repeatable) does the same in a
group for the people named, whether they write there or in their direct chat.

- Any message sent after scheduling counts: text, audio, photo, sticker, a
  view-once or one that could not be decrypted. Reactions, poll votes, calls,
  group events and edits or deletions of earlier messages do not. The decision
  uses sender, chat, type and time, never the text.
- In a direct chat a message from the account owner cancels it too, except one
  that was itself scheduled, so several follow-ups to the same person can be
  queued. In a group the owner's messages never count.
- The entry becomes `canceled` with who wrote, where and when, and is announced
  like a failure. Nothing re-arms it.
- When it is due, the bridge must be sure it has every message: connected, link
  healthy, offline queue finished and each watched chat complete. Otherwise the
  entry shows `waiting` with the reason, uses no attempt and holds nobody else
  back; after one hour it becomes `expired` and is announced.
- Scheduling one needs the running bridge, connected and up to date, because
  only it knows what each chat contained at that moment. A bridge older than
  0.14 is reported as such and nothing is scheduled: run `wa daemon restart`.

These entries live in their own file (`data/scheduled-conditional.json`), so an
older bridge can never send one without checking its condition. If that file is
damaged, only conditional messages are disabled. In `wa schedule add` an unknown
`--option` is an error and schedules nothing; `--` ends the options.

The queue has an exclusive local lock between the CLI and bridge. On delivery,
the bridge resolves the recipient again: an alias is looked up again, a phone
JID is resolved to the current WhatsApp LID, and a LID or group is used as is.
A LID or group is never re-encoded as a phone number (before 0.12.2 a LID target
stored its digits as `<digits>@s.whatsapp.net`, a number that does not exist,
and Baileys "sent" to it without error). It records a durable request ID before
sending. A bridge restart during an in-flight send, a timeout/disconnect returned
by WhatsApp, or a missing server ack becomes `uncertain` and is never retried
automatically: this is deliberately safer than duplicating a private message.
A send WhatsApp rejects becomes `failed`. When nothing left the device (the
recipient has no WhatsApp device even through its equivalent phone/LID, or
could not be resolved), the entry is retried up to three times inside the
delivery window and then becomes `failed` with the reason. A message whose
bridge remained unavailable for over one hour becomes `expired` rather than
being delivered stale.

`sent` means WhatsApp's server acknowledged that exact message ID after the
bridge verified at least one recipient device. `wa schedule list --all` shows
`delivered` or `read` once a receipt arrives, and `wa schedule show <id>` lists
the identity actually used, the number of devices, the server ack and the
receipts. Entries sent before 0.12.2 show `sent (unconfirmed)`.

Every `failed`, `uncertain` or `expired` scheduled message, and every one
canceled because someone wrote first, is announced. By default macOS shows a
local notification. The same channel announces a link that stopped delivering
and its recovery (see “Connected, but WhatsApp never finishes the offline
queue”). `wa schedule alerts set /absolute/command [args...]` configures an
explicit channel instead (for example, a script that forwards to Telegram): it
receives a one-line summary as its last argument and a JSON payload on stdin,
never the message text. `wa schedule alerts test` exercises the channel without
touching WhatsApp.

All explicit outbound operations (`send`, `reply`, `send-file` and media sends),
as well as scheduled and automation sends, go through the same verified path:
at least one recipient device (or its equivalent phone/LID) before sending, and
WhatsApp's server ack for the exact message ID afterwards. The ack window
starts once the message is actually sent, not while an attachment uploads. A
send without devices, or whose attachment upload failed, fails without sending
anything and can be repeated. Any other error may have happened after the
message left (for example, Baileys failing to persist keys after the send): an
ack then still counts as sent, and without an ack the result is reported as
unconfirmed and stays pending, so repeating the command never resends it. The
idempotency fingerprint is stable across versions for the same target and
content.

All explicit outbound operations (`send`, `reply`, `send-file` and media sends)
are idempotent for 24 hours. The CLI gives a repeated, previously unconfirmed
operation the same private request ID. If WhatsApp accepted it and the local
HTTP response was lost, the bridge returns the original confirmation instead of
sending it twice. If the bridge stopped after recording the request as pending,
the result remains deliberately uncertain and the CLI refuses to resend it
blindly. Inspect the recipient/chat first; send a replacement only after an
explicit request. The local pending record stores a fingerprint only, never the
message text, caption, recipient number, or file path.

`wa latest` is the newest event in the chat. Use `wa latest-incoming` when the
request is “el último mensaje que me mandó X”: it excludes the user's own later
messages. Both commands resolve the current LID first and then require fresh
coverage. Group JIDs (`…@g.us`) can be passed directly to `coverage` and other
read commands; only direct contacts use LID resolution.

A chat is `fresh` when the bridge is connected and healthy and either the chat
was observed on this connection or WhatsApp confirmed it finished replaying the
connection's offline queue (so a quiet chat is genuinely unchanged, not merely
unobserved). A remote cursor ahead of the local cache still marks the chat
`stale`. Right after a reconnect, `chat_not_observed_after_connection` can
appear briefly until that offline queue is drained; wait a few seconds and
re-run `wa coverage` instead of resetting anything. While `wa status` reports
`offline_queue_not_flushed`, every chat reports `offline_queue_stalled`: a live
message after the reconnect proves nothing about the backlog WhatsApp still
holds for that chat.

## Connected, but WhatsApp never finishes the offline queue

`connection: open` and `ingestionHealthy: true` are not proof that messages
arrive. `wa status` and `wa doctor` also report `healthy` and `linkHealth`:

- `offline_queue_not_flushed`: after 10 minutes of *connected* time
  (accumulated across reconnects; time asleep never counts) WhatsApp has not
  confirmed the end of the offline queue (`pendingNotificationsFlushedAt` is
  older than `lastConnectedAt`). `offlineQueue.pendingSince` says since when.
  `ingestionHealthy` is reported `false` while this holds.
- `unacked_stanza_stream_errors`: the server ended the stream at least twice in
  three hours with `<stream:error><ack class="…"/></stream:error>`, i.e. it
  waited ~50 minutes for an ack the bridge never sent. It clears once a
  connection outlives that timeout. `streamErrors.lastUnacked` names the class.

The daemon sends one owner alert when this opens and one when it recovers,
through the channel configured with `wa schedule alerts` (macOS notification
by default). Reconnects in between never repeat it, and a restart keeps the
alert state.

Known cause (2026-11-12, v0.13.3): WhatsApp started delivering contacts' status
updates as a top-level `<status>` stanza that Baileys 7.0.0-rc14 never acks
(WhiskeySockets/Baileys#2858). The unacked stanza held the offline queue, so
each reconnect drained one or two messages, and the stream ended every ~50
minutes (`stream errored out` with `ack class="status"`, then `link.closed`
500). Since v0.13.4 the bridge sends the plain ack for that stanza itself
(`src/status-stanza-ack.js`; `statusStanzaAck` and `statusStanzasAcked` in
`wa status`). It does not mark the status as seen and does not ingest it.

Diagnosis: check the bridge log for `stream errored out` and `link.closed`
with `unackedClass`. A new class there means another stanza type this Baileys
version does not handle: upgrade the dependency. Restarting the daemon is safe
but does not fix an unacked stanza, and it is never a reason to reset `auth/`.

## Phone notifications stopped arriving

WhatsApp only pushes notifications to the phone while no companion looks like
the client the user is actively reading — and that is decided by **presence**,
not by the connection's active/passive delivery mode. Since v0.9.7 the bridge
sends presence `unavailable` on every successful connect (on top of
`markOnlineOnConnect: false`), which keeps phone notifications flowing while
the connection stays in active delivery mode, so messages arrive in real time.

(v0.9.4–v0.9.6 instead reasserted a passive companion mode. That also
preserved notifications, but WhatsApp batches message delivery to passive
companions in ~5-minute flushes, which added minutes of latency to every
message the bridge observed.)

Diagnosis: `wa status` must show `presenceUnavailableAssertedAt` newer than
`lastConnectedAt`. If it is missing or null, restart the daemon and check the
bridge log for “Marked presence unavailable”. If it is present and the
problem persists, look for another linked device (an old bot, Evolution, a
stale bridge) claiming presence, and remove it from Linked Devices on the
phone.

## The bridge is connected but new messages stop arriving or decode empty

Removing **another** linked device from the phone (Linked Devices → remove)
rotates encryption sessions and can silently break the bridge's Signal
session: the connection stays `open`, but new messages either arrive as
`type: unknown` with empty text (decryption failures — the bridge log shows
`SessionCipher.decryptWithSessions` errors) or stop arriving entirely.

Diagnosis: `undecryptedMessages` (and `unknownTypeMessages`) in `wa status`
climbing while the sender's messages are visible on the phone. First run
`wa backfill --days 7 --wait`: it asks the phone to resend each undecryptable
placeholder, and recovered content replaces the placeholder under the same
message ID (`recoveredMessages` in `wa status`). Only if new messages keep
arriving undecryptable is this one of the few legitimate reasons to re-link: stop the daemon,
delete `auth/` only (mirror, aliases and config are untouched), run
`wa setup` and scan the new QR. Messages sent during the broken window stay
unreadable in the mirror (they were encrypted for the dead session) but are
intact on the phone; everything after the re-link decodes normally.

## The phone paused syncing to this device

The phone can silently pause its sync to a linked device (battery saver, the
app being backgrounded during a large transfer, or a freshly re-linked device
still settling). The bridge looks perfectly healthy — `open`, passive, no
errors — but new messages simply stop arriving, or arrive minutes late. Check
**Linked devices** on the phone: if the device shows a paused sync, open
WhatsApp in the foreground with the screen unlocked and good connectivity
until it resumes; the backlog then arrives in one burst. A local bridge also
cannot receive while the computer sleeps — messages queue and land on wake.

## The daemon cannot start its Node.js binary

Known cause (2026-12-28, v0.15.0): the LaunchAgent named the versioned Homebrew
path (`/opt/homebrew/Cellar/node/<version>/bin/node`), because Node reports
that resolved path as `process.execPath`. A later `brew upgrade` replaced a
library that binary links against (`dyld: Library not loaded: …libllhttp…`).
The running bridge kept going from memory and only died at the next
`wa daemon restart`; launchd then crash-looped it and `wa status` only said
`fetch failed`.

Since 0.15.1 `wa setup` / `wa daemon install` write the stable
`<prefix>/opt/<formula>/bin/node` (and its directory in `PATH`) whenever it
exists and belongs to the same formula, on macOS and Linuxbrew alike; other
paths are written unchanged. `wa doctor` reports `daemon.node`: it runs the
configured binary with `--version` and, if it is missing, not executable or
fails to start, makes that the `nextStep` even while the link is healthy. A
binary that still works from a versioned Cellar path only adds a `warnings`
entry. `wa status` adds the same explanation to `fetch failed`, and warns on
stderr when the configured binary is missing or versioned. The fix is
`wa setup` (or `wa daemon install`): it rewrites the daemon file and restarts
the bridge with the existing session, without a QR.

`wa daemon restart` runs the same inspection first and never restarts into a
crash loop. A working binary restarts exactly as before. A missing,
non-executable or unstartable one is replaced: if the binary `wa setup` would
write starts, the daemon file is rewritten with it and restarted, and the
command says so. Otherwise it refuses with the doctor advice, exits non-zero
and leaves the running bridge alone. `wa setup` / `wa daemon install` likewise
refuse, before writing or stopping anything, when the binary they would write
cannot start.

## Recovery checklist — before ever asking for a QR

If the bridge log reports `(updates || []) is not iterable` while processing
`group-participants.update`, update the bridge adapter: Baileys sends a single
object for this event, with participant objects carrying their JID in `id`.
This is a local ingestion bug, not a reason to reset authentication. The
adapter regression lives in `test/group-events.test.js`. After applying the
fix and passing the quality gates, restart once and verify connection,
ingestion health and the actual expected messages; `fresh` coverage alone is
not proof that every message seen on another linked device was recovered.

1. Check the daemon and cache:

   ```bash
   wa status
   wa daemon status
   ```

2. If it is not `open`, restart the existing service only:

   ```bash
   wa daemon restart
   ```

   Wait a few seconds and run `wa status` again. This preserves the linked
   session and normally reconnects without interaction.

3. If a conversation seems to be missing, inspect `wa status` and `wa coverage
   contacto`, then `wa latest-incoming contacto`. The observer automatically
reconnects with the existing linked session and the CLI resolves the current
LID before reading it. Messages outside the configured local window are
intentionally absent. The assistant is for operational context, not a
guaranteed archive.

## Receipts and reactions are factual, not inferred

For an outgoing direct message, `wa delivery contacto <message-id>` returns the
aggregate WhatsApp delivery/read/played state and the timestamp reported in the
corresponding protocol update.

For a message sent by this account to a group, use `wa receipts grupo@g.us
<message-id>` to see the per-participant receipts that WhatsApp actually
reported, or `wa unread-by` to list current participants that have no reported
read receipt. That latter list
must never be described as “people who did not read it”: privacy settings,
connectivity and observer uptime can all suppress a receipt. `wa reactions`
returns only the reaction state currently reported by WhatsApp; an emptied
reaction is removed when WhatsApp sends that update.

## Content lifecycle and group facts

The bridge keeps the factual lifecycle of recent messages: edited content is
shown as edited, ephemeral content is labelled, and a WhatsApp revocation marks
the local message as deleted and removes cached media for it. It deliberately
does not unwrap, expose or download *view once* content.

`wa polls` and `wa poll` expose votes only when the bridge has the local poll
key and observed the encrypted vote update while connected. `wa calls` lists
call events received while the observer was active plus missed-call message
events. `wa group-events` contains membership, join-request, member-tag and
metadata changes received while the observer was running. All three follow the
configured retention policy and are not an archive.

4. If `wa transcribe` says an old audio is unavailable, it may predate the
   current recent-sync window or the audio-envelope capture. Do **not** reset
   the session automatically. Explain that limitation and ask whether the user
   wants a deliberate re-link/re-sync.

## QR is the last resort

Only request a QR when one of these is true:

- WhatsApp marked the linked device as logged out.
- `auth/` was genuinely lost or corrupted and a service restart did not help.
- The user explicitly asks to deliberately re-link and accepts a new recent
  sync.

Before re-linking, back up `auth/` inside ignored `data/`, never delete it
blindly. Preserve the current cache and aliases. Then show one fresh QR and
wait for the user to scan it; do not cycle QRs or alter sync settings again
while waiting.

If the phone answers **“Can't link new devices right now”**, WhatsApp is
temporarily refusing new links for that account; every extra scan prolongs it.
Stop, update WhatsApp on the phone, keep it on a stable connection without VPN,
close stale sessions of this bridge in Linked devices (the limit is four), and
wait at least an hour before one new `wa daemon restart && wa qr`. `wa doctor`
shows `health.linkVersion`: the bridge announces the live WhatsApp Web version
from `web.whatsapp.com` (falling back to Baileys' file, then its bundled
version); a stale version is a known cause of this rejection. See
`docs/qr-link-validation.md`.

## Explicit guardrails

Never do these as a reaction to an ordinary missing-message report:

- Change `syncFullHistory` manually, or force full history processing outside
  `wa history-policy`. Use that command only after the user chose the larger
  retention trade-off.
- Clear/move `auth/`.
- Delete `data/mirror.sqlite`, `data/messages.json` or `data/aliases.json`.
- Re-link the device just to obtain a message outside the configured policy.

Those actions either widen the privacy scope or force an unnecessary QR. State
the trade-off and get the user's explicit agreement first.
