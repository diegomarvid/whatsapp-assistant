# 💬 WhatsApp Assistant

> **Tu WhatsApp reciente, disponible para vos o tu agente de IA desde una CLI
> local.** Lee el chat correcto, recupera adjuntos, entiende los hechos que
> WhatsApp reporta y actúa sólo cuando se lo pedís.

WhatsApp Assistant convierte una cuenta vinculada de WhatsApp en contexto local
**reciente, verificable y accionable**. En vez de hacer que un agente adivine
qué chat mirar o trabaje con una copia vieja, el comando `wa` le da mensajes,
media, replies, receipts, reacciones y cobertura de sincronización desde un
mirror privado de los últimos siete días por defecto —o de la ventana que la
persona configure conscientemente durante el onboarding.

No es una integración oficial de WhatsApp. Nunca publica una API a Internet ni
interpreta el significado de tus conversaciones por reglas de texto.

**Instalación en dos líneas** (detalle en [Instalación rápida](#-instalación-rápida)):

```bash
# macOS
brew tap diegomarvid/tap && brew install whatsapp-assistant && wa setup
# Linux / VPS (Node 22+ y systemd)
npm install -g @diegomarvid/whatsapp-assistant && wa setup
```

![Arquitectura del bridge local](docs/assets/whatsapp-assistant-architecture.drawio.png)

## ⚡ Una conexión, mucho más contexto útil

| | |
| --- | --- |
| 🔄 **Siempre reciente** | Un bridge en segundo plano recibe eventos y conserva una ventana móvil de siete días por defecto; se puede ampliar explícitamente cuando el caso lo justifica. |
| 🎯 **El chat correcto** | Resuelve números, aliases, nombres de WhatsApp y el LID actual antes de leer, responder o reaccionar. |
| ✅ **Acciones sobre hechos frescos** | `latest`, replies y reacciones validan cobertura `fresh` para no actuar sobre un mensaje que quedó viejo. |
| 🔒 **Privado por diseño** | API sólo en `127.0.0.1`; sesión, SQLite, aliases y adjuntos quedan en tu máquina, fuera de Git y Homebrew. |
| 🧠 **Ideal para agentes** | Devuelve datos estructurados y paths absolutos; la IA interpreta el contenido con sus propias capacidades, en cualquier idioma. |

## ✨ Todo lo que podés hacer

### 💬 Leer conversaciones con contexto real

- Encontrar personas por alias, teléfono, nombre de WhatsApp o actividad
  reciente, y grupos por su título: `wa find "Florencia"`, `wa find "Data"`.
- Encontrar el último audio, imagen o archivo sin saber en qué chat está:
  `wa media latest --type audio --from me`.
- Ver el último mensaje entrante, la conversación reciente o buscar en todos
  los chats de la ventana: `latest-incoming`, `history`, `search` y
  `search-all`.
- Revisar un tema dentro de una fecha o rango con cobertura fresca, filtro por
  autor, coincidencias exactas y contexto deduplicado: `wa review`.
- Saber si una lectura está realmente al día antes de concluir algo:
  `wa coverage contacto`.
- Mantener listas privadas de grupos de trabajo, inspeccionarlos y descubrir
  nuevos sin hardcodear el universo de grupos.

### 👀 Ver lo que pasó alrededor de un mensaje

- Consultar entrega, leído, reproducido y receipts por participante para
  mensajes propios; sin convertir la falta de un receipt en una conclusión.
- Ver reacciones actuales, encuestas y votos observables, respuestas
  interactivas, ubicaciones, contactos, llamadas perdidas y eventos de grupo.
- Listar URLs HTTP(S) como hechos estructurales con mensaje, autor, hora e ID;
  la IA las abre con su propia herramienta web, sin que el bridge scrapee ni
  clasifique destinos.
- Conservar el estado actual de mensajes editados, efímeros o revocados dentro
  de la ventana reciente.

### 📎 Trabajar con los adjuntos, no sólo con el texto

- Listar y descargar selectivamente audios, imágenes, videos, stickers y
  documentos. El resultado es un path local que cualquier IA puede abrir con
  su herramienta visual o documental.
- Transcribir audios localmente con un runtime Python privado y reutilizar un
  modelo Whisper ya descargado cuando existe.
- No asumir que una imagen o un PDF es texto: el bridge entrega el archivo y
  deja su interpretación al runtime que lo invoca.

### ✉️ Actuar cuando vos lo indicás

- Enviar texto, documentos, imágenes, videos, audios y notas de voz.
- Responder citando exactamente un mensaje o reaccionar al último entrante
  **confirmado**.
- Mencionar participantes explícitos en grupos.
- Nada se envía por iniciativa del bridge, salvo una automatización que hayas
  creado explícitamente y que figure como activa.

### 🧠 Conversaciones autónomas

El bridge recibe eventos, agrupa mensajes con una espera deslizante y un máximo,
y ejecuta el agente sólo cuando hay trabajo. Un juez opcional decide `ai`, `human`
o `none` mediante una herramienta sin permisos de envío. El agente usa `wa`
directamente y registra un resultado durable: la salida narrativa nunca se
convierte automáticamente en un mensaje.

```bash
wa agents profile set charla --provider codex --model gpt-5.6-sol \
  --reasoning-effort medium --timeout-ms 180000 \
  --prompt-file /ruta/absoluta/ai-group.md
wa agents doctor charla
wa agents validate charla          # prueba neutra explícita, consume proveedor
wa automation prompt add prueba \
  --from grupo@g.us --to grupo@g.us --profile charla --any \
  --debounce 15 --max-wait 60 --human-takeover off --mode live --paused --yes
wa automation prompt show prueba --json
wa automation prompt preview prueba --ids MENSAJE_1,MENSAJE_2
wa automation prompt resume prueba # activa sólo para mensajes futuros
wa automation prompt pause prueba
```

Las reglas nuevas usan `observe` por defecto. La observación y el juez reciben
permisos del bridge sin envío y se ejecutan sin workspace. Para chats compartidos
con una persona, `--human-takeover on` pone el chat bajo control humano cuando
responde el dueño. `human`/`release` permiten intervenir expresamente. Una pausa
invalida los envíos e interrumpe el proveedor; si había trabajo parcial requiere
revisión. Un mensaje nuevo invalida la respuesta de la corrida en curso. No puede retirar
un envío ya iniciado. Los mensajes de la automatización nunca vuelven a disparar
reglas. Un límite por hora corta posibles bucles con otros bots.

Cada corrida conserva decisión, resultado, resumen, IDs de envío y errores por
separado. Los perfiles nuevos no tienen corte por duración (`timeoutMs: 0`);
se puede fijar un límite de hasta una hora y pedir esperas programadas explícitas.
Se serializa el trabajo por conversación y workspace,
con hasta tres corridas independientes. Efectos inciertos requieren revisión y
no se reintentan automáticamente.

El bridge limita por operación y chat las credenciales efímeras. El alcance de
archivos y comandos del agente depende además del proveedor y su sandbox: no
es un aislamiento de sistema operativo implementado por este CLI. Un perfil con
`--workspace` debe definir expresamente el alcance de trabajo y releases.

[Guía completa, recuperación y prueba del grupo CLI CLI](docs/autonomous-conversations.md).

Para mensajes que necesitan aprobación, una regla puede usar una política de
revisión: publica el borrador con contexto, espera feedback humano, permite
corregir/cancelar y entrega únicamente la versión aprobada. El canal se conecta
mediante un adaptador genérico; Maspeak/Mustpeak Drafts para Telegram es opcional.
También admite disparos idempotentes desde Codex u otro scheduler, sin mantener
un modelo activo durante la espera. [Contrato y configuración](docs/draft-review.md).
Prompts reutilizables: [grupo dedicado a IA](docs/prompts/ai-group.md) y
[juez de soporte](docs/prompts/platform-judge.md), además del
[ejecutor con revisión](docs/prompts/reviewed-conversation.md).

Para continuar el desarrollo desde otra sesión o equipo, empezar por la
[guía técnica de automatizaciones](docs/automation-handoff.md): mapa del código,
piloto real, estado del despliegue, comandos de inspección y mejoras pendientes.

Las [consultas humanas durante el trabajo](docs/human-consultations.md) permiten
preguntar por el mismo bot, conversar lo necesario y confirmar antes de retomar.
Funcionan headless con Codex CLI y Claude Code CLI, sin modelo activo mientras
esperan. El estado es durable y una demora no cancela la consulta.

Para probar el circuito con un ejemplo que no puede enviar WhatsApp:
`wa automation human test --profile <perfil> --state-dir /ruta/privada/prueba`.
Agregar `--policy /ruta/privada/consulta.json` para usar replies reales de Telegram.

`wa automation forward` fue retirado: no queda ningún reenvío determinista
activo ni una capa que “arregle” texto antes del prompt.

### 🧱 Dejarlo funcionando una vez

- Escaneás un QR una vez; el servicio se reconecta luego de reinicios de macOS
  o Linux/VPS sin un navegador.
- En onboarding elegís 7 días (default) o una ventana mayor; el CLI explica
  que pedir full-history a WhatsApp no garantiza que el proveedor lo entregue.
- Funciona como LaunchAgent en macOS o servicio `systemd --user` en Linux.
- La sesión y SQLite sobreviven actualizaciones de Homebrew; `wa doctor` y
  `wa status` muestran qué falta sin revelar chats ni secretos.

## 🎯 Ejemplos que justifican tenerlo siempre activo

| Si necesitás… | El agente puede hacer… |
| --- | --- |
| **No perder un follow-up** | Leer los últimos mensajes de una persona o de un conjunto de grupos, con hora, autor y adjuntos reales. |
| **Responder con precisión** | Verificar cobertura, leer el último entrante y ejecutar un `reply` que cita ese mensaje —no uno anterior. |
| **Entender un audio o una foto** | Descargar el adjunto puntual, abrirlo con la capacidad disponible y transcribirlo localmente si es audio. |
| **Saber qué pasó en un grupo** | Consultar reacciones, receipts de tus mensajes, votos, participantes y eventos de grupo que WhatsApp haya reportado. |
| **Compartir una entrega** | Enviar un PDF, imagen, video o audio por WhatsApp desde una ruta local con un mensaje explícito. |

## 🤖 Guía rápida para una IA

La interfaz está diseñada para que un agente no tenga que conocer Baileys ni
adivinar el estado de WhatsApp. El recorrido seguro es:

```bash
# Si la IA todavía no sabe qué comando corresponde a la situación
wa help ai
wa help commands

# 1. Resolver la persona (o el grupo, por título) y comprobar que el mirror está actualizado
wa find "Nombre"
wa coverage contacto

# “Te mandé un audio” sin decir el chat: chat, JID, ID y el comando para bajarlo
wa media latest --type audio --from me

# 2. Leer hechos recientes, con IDs para cualquier acción posterior
wa latest-incoming contacto --ids
wa history contacto 20 --ids

# 3. Revisar un tema de hoy dicho por el contacto, con contexto deduplicado
wa review contacto --date today --from incoming \
  --any IP IPs dinámica dinámicas estática estáticas \
  --context 4 --ids

# 4. Si el tema apareció a las 10:44, ampliar sin términos al tramo completo
wa review contacto --date 2026-09-02 --start 09:00 --end 11:00 --ids

# 5. Sólo ante una instrucción explícita: actuar sobre el ID confirmado
wa reply contacto <message-id> "Mensaje pedido por el usuario"
```

Para límites temporales, receipts, reacciones y datos que no pueden
reconstruirse del pasado, ejecutar siempre `wa help data` antes de inferir algo.
Para el flujo de búsqueda temática y expansión horaria, ejecutar
`wa help review`. `wa help ai` funciona como selector por situación y
`wa help commands` documenta para qué sirve cada familia pública.
Para la instalación y recuperación completa, seguir
[`docs/onboarding-and-recovery.md`](docs/onboarding-and-recovery.md).

## 🤔 ¿Por qué no wacli?

[wacli](https://wacli.sh/) es una excelente CLI de WhatsApp (Go, whatsmeow,
búsqueda FTS5, canales, multi-cuenta) y para muchos usos es la mejor opción.
Este proyecto apunta a otra cosa: **que un agente de IA pueda actuar sobre tu
WhatsApp real sin equivocarse**, y varias decisiones salen de ahí.

| | WhatsApp Assistant | wacli |
| --- | --- | --- |
| Modelo | Observer permanente (daemon gestionado) + contrato de frescura | Sync bajo demanda (`sync --follow` opcional) |
| ¿Actuar sobre cache viejo? | `latest`/`reply`/`react` **se niegan** si el chat no está `fresh` | Devuelve lo que haya sincronizado |
| Identidad | PN → LID vivo antes de cada acción; ambigüedad = error, nunca adivina el chat | Por chat/contacto sincronizado |
| Señales | Receipts/reacciones/votos con semántica explícita (“sin receipt ≠ no lo vio”) | Datos crudos |
| Audio | Transcripción Whisper local opcional | No incluida |
| Historial | Ventana móvil acotada (7 días default) con poda: privacidad por diseño | Acumula lo sincronizado; backfill best-effort |
| Superficie WhatsApp | Chats directos y grupos | Más amplia: canales, presencia, multi-cuenta, archivar/fijar |
| Búsqueda | Substring sobre la ventana | FTS5 full-text |

En corto: si querés WhatsApp completo en la terminal, usá wacli. Si querés que
Claude Code u otro agente lea y responda tu WhatsApp con un harness que le
impida contestar al chat equivocado o sobre información vieja, este proyecto
existe para eso.

## 🚀 Instalación rápida

### 🍺 macOS con Homebrew (recomendada)

```bash
brew tap diegomarvid/tap
brew install whatsapp-assistant
wa setup
```

`wa setup` instala y arranca un LaunchAgent local, y abre la imagen QR sólo si
la cuenta todavía no está vinculada. Antes de iniciar el bridge, pregunta
cuántos días querés conservar: **7** es el default. Si elegís más, solicita
full-history a WhatsApp con perfil desktop y guarda esa preferencia privada. La
solicitud puede tardar, consumir más disco y WhatsApp puede entregar menos —o
fallar el sync—; no se borra la sesión para cambiarla. Después del vínculo
inicial, el servicio se reconecta automáticamente al iniciar sesión en macOS.

Si venías corriendo el bridge desde un checkout de desarrollo de este
repositorio, migrá primero el estado privado para conservar la sesión y el
mirror sin escanear otro QR (una instalación nueva no necesita este paso):

```bash
wa migrate-state /ruta/al/checkout
wa setup
```

El estado instalado queda en `~/Library/Application Support/WhatsApp Assistant/`:
ahí viven `auth/`, SQLite, aliases, token y logs. Homebrew puede actualizar o
desinstalar el código sin borrar conversaciones recientes ni credenciales.

### 🗓️ Elegir la ventana de historial

La retención local y el pedido de historial a WhatsApp son explícitos y quedan
en un archivo privado. En una terminal interactiva `wa setup` pregunta la
ventana; para una IA o instalación no interactiva, el default seguro es siete
días.

```bash
wa history-policy show       # ver política activa y qué solicitó al proveedor
wa history-policy set 30     # conservar 30 días y pedir full-history
wa history-policy set 365    # un año, si WhatsApp lo entrega
wa history-policy set all    # hasta 10 años locales; puede ser pesado
wa daemon restart            # aplica un cambio a una sesión ya instalada
```

Más de siete días activa `syncFullHistory` y un perfil desktop de Baileys, que
es un **pedido** al proveedor, no una garantía ni un bypass de WhatsApp. Si el
vínculo o sync extendido falla, volver a `wa history-policy set 7`, reiniciar el
daemon y conservar `auth/`; no hace falta borrar estado ni escanear un QR de
nuevo salvo que WhatsApp haya cerrado la sesión.

Con una ventana extendida el bridge también **procesa** los bloques `FULL` de
historial que pidió (Baileys los descarta por defecto). Para llenar la ventana
hacia atrás sin volver a vincular:

```bash
wa backfill --days 90 --wait   # pide al teléfono, chat por chat, lo anterior al mensaje más viejo guardado
wa backfill status             # progreso; wa backfill stop lo corta
```

`wa backfill` primero le pide al teléfono que reenvíe los mensajes que llegaron
sin poder descifrarse (`undecryptedMessages` en `wa status`) y después pagina
cada chat hacia atrás, de a 50 mensajes, hasta cubrir la ventana. Es lo mismo
que hace WhatsApp Web al subir en un chat: necesita el teléfono prendido y con
internet, nunca escribe a un contacto y se puede repetir: siempre retoma desde
el mensaje más viejo que ya está guardado. Un chat sin ningún mensaje guardado
no tiene ancla y queda afuera.

Si una persona o un agente necesita orientación dentro del propio CLI:

```bash
wa --help
wa help setup
wa help data
wa doctor
```

`wa setup` espera el arranque del bridge, abre el QR en macOS cuando WhatsApp
necesita vincular un dispositivo y deja como verificación final `wa status`.
`wa doctor` muestra rutas, estado del daemon, presencia de SQLite/auth y si hay
un QR pendiente; nunca muestra credenciales ni contenido de chats.

### 🐧 Linux / VPS con systemd

Requiere Node.js 22+ y una distribución con systemd. No requiere navegador ni
interfaz gráfica. Usá un usuario normal del VPS —no `root` ni `sudo wa`— para
que el servicio, QR y sesión privada pertenezcan al mismo usuario. Si todavía
no tenés Node, la ruta recomendada evita permisos globales de npm instalándolo
con `nvm` para el mismo usuario que va a vincular WhatsApp:

```bash
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh | bash
. "$HOME/.nvm/nvm.sh"
nvm install 22
```

Abrí una shell nueva si el instalador lo indica y confirmá antes de seguir:

```bash
node --version # v22 o superior
```

Después instalá el paquete público desde npm:

```bash
npm install -g @diegomarvid/whatsapp-assistant
wa setup
```

npm moderno puede avisar que omitió scripts `postinstall` de dependencias
(`allow-scripts ... baileys, protobufjs`). Es esperable e inofensivo: el bridge
funciona sin esos scripts y no hace falta habilitarlos.

Si `npm install -g` falla con `EACCES` es porque el Node instalado es del
sistema (root). La salida recomendada es instalar Node con `nvm` como el
usuario final (arriba); alternativamente `sudo npm install -g …` funciona,
pero el estado privado y el servicio siguen siendo del usuario que corre
`wa setup`, nunca de root.

`wa setup` crea un servicio de usuario de systemd en
`~/.config/systemd/user/whatsapp-assistant.service`, conserva el estado privado
en `~/.local/state/whatsapp-assistant/` (o `WA_STATE_DIR`) e imprime el QR
directamente en la terminal SSH, además de guardar una imagen privada. Para que
el observer siga vivo al cerrar la sesión SSH o reiniciar el VPS, habilitá
linger una sola vez con permisos de administrador:

```bash
sudo loginctl enable-linger "$USER"
```

`wa setup` detecta si no hay un `systemd --user` utilizable o si Node es
demasiado viejo y devuelve una instrucción accionable antes de crear estado
parcial. Al finalizar, `wa doctor` no dice `ready` mientras falte `linger`.

Verificá el servicio sin exponer la cuenta:

```bash
wa doctor
wa daemon status
wa status
```

Esto asume una distro con systemd. En un contenedor o distro sin systemd, el
bridge sigue funcionando con `npm start`, pero hay que ejecutarlo bajo el
supervisor propio del entorno.

### 🛠 Desarrollo desde checkout (opcional)

Para contribuir o correr el bridge desde el repositorio en vez de instalar el
paquete, necesitás Node.js **22 o superior**. La búsqueda opcional en Contactos
es una mejora exclusiva de macOS.

```bash
git clone https://github.com/diegomarvid/whatsapp-assistant.git
cd whatsapp-assistant
npm install
npm link
npm start
```

En el primer arranque aparece un QR. En WhatsApp móvil: **Ajustes →
Dispositivos vinculados → Vincular un dispositivo**. Escanealo una sola vez.
Después, conservar `auth/` permite reconectar tras reiniciar la Mac sin volver a
escanear.

En un checkout de desarrollo, el estado se conserva en `auth/` y `data/` del
proyecto para compatibilidad. En la instalación Homebrew queda fuera del
paquete. En ambos casos, el token, las credenciales y el mirror privado están
excluidos de Git.

> [!IMPORTANT]
> Antes de tocar una sesión, pedir un QR o modificar sincronización, leer
> [`docs/onboarding-and-recovery.md`](docs/onboarding-and-recovery.md). El modo
> normal es **sync reciente**, no un archivo histórico completo.

### 🕰️ Qué se puede saber y desde cuándo

El CLI lo explica también con `wa help data`, pensado para que una persona o una
IA conozca el límite antes de interpretar una salida.

| Dato | De antes de instalar | Desde que el bridge está activo |
| --- | --- | --- |
| Texto, hora, remitente, citas y adjuntos | Sí, sólo si WhatsApp lo incluyó en el sync y sigue dentro de la ventana local configurada. | Sí, mientras WhatsApp lo entregue. |
| Edición y contenido efímero | Puede verse el estado actual que llegó en el sync; no la versión original ni la secuencia anterior. | Se registran los cambios recibidos. |
| Reacciones, entregas y vistos | Sólo si ese dato vino incluido en el mensaje sincronizado; no se promete para mensajes pasados. | Se registran las actualizaciones que WhatsApp reporte. |
| Votos de encuestas | No se pueden reconstruir si no se observó la clave local y el voto. | Sí, cuando se observan creación y actualización. |
| Llamadas perdidas y eventos de grupo | No se reconstruyen retroactivamente. | Sí, cuando WhatsApp los entrega al observer. |

Nunca se obtiene un historial completo ni se interpreta la falta de un *read
receipt* como “no lo vio” o “me está ignorando”. Los receipts individuales de
un grupo sólo aplican a mensajes propios. Los mensajes *view once* no se
exponen ni descargan. Antes de responder sobre “el último” mensaje, la IA debe
consultar `wa coverage contacto`; `fresh` confirma cobertura reciente, no una
prueba de que WhatsApp haya emitido cada señal de interacción posible.

### 🎧 Transcripción local (opcional)

El bridge funciona sin Whisper. La transcripción se instala aparte, pero queda
encapsulada en un venv privado del CLI: no modifica el Python global ni depende
de `ct`.

```bash
wa transcribe doctor       # inspecciona runtime y modelos locales; no descarga
wa transcribe setup        # opcional: instala anticipadamente la librería Python adecuada
wa transcribe pull         # descarga un modelo, explícitamente
wa transcribe flor latest
```

Al pedir una transcripción por primera vez, el CLI crea ese runtime privado
automáticamente. Nunca baja un modelo de forma implícita: si
no encuentra uno local, termina con una instrucción para que la IA pida
aprobación antes de ejecutar `wa transcribe pull`.

En Apple Silicon usa `mlx-whisper`; en Linux y Macs Intel usa
`faster-whisper`. Ambos backends usan el cache estándar de Hugging Face. Antes
de descargar, el CLI busca un snapshot compatible ya presente allí —por ejemplo
un `mlx-community/whisper-large-v3-turbo` existente— y le pasa su path local al
backend, sin pedir ni bajar el modelo de nuevo.

Si no hay modelo, `wa transcribe doctor` devuelve el modelo sugerido y el
comando exacto, pero **no descarga nada por sí mismo**. La IA debe consultar al
usuario si prefiere descargarlo o indicar una carpeta local existente:

```bash
wa transcribe config model-path /ruta/al/modelo
wa transcribe config model mlx-community/whisper-large-v3-turbo
wa transcribe pull mlx-community/whisper-large-v3-turbo
wa transcribe config language en   # default: es; "auto" delega la detección a Whisper
```

En macOS, `mlx-whisper` necesita `ffmpeg` disponible; instalalo con `brew
install ffmpeg` si hiciera falta. `faster-whisper` en Linux usa su runtime
Python aislado.

## 🧭 Uso diario

```bash
wa status
wa find "Florencia"
wa latest-incoming Florencia --ids
wa history Florencia 20 --ids
wa review Florencia --date today --from incoming --any presupuesto fecha --context 4 --ids
wa review Florencia --date 2026-09-02 --start 09:00 --end 11:00 --ids
```

Guardá una relación estable entre un nombre y un teléfono como alias privado:

```bash
wa alias add flor +598XXXXXXXX "Florencia Ferrario"
wa latest-incoming flor
```

Si no tenés el número, el alias también puede apuntar al JID que muestra
`wa find` (`…@lid`). Ese JID se guarda tal cual: nunca se convierte en un
teléfono. Un valor que no es ni teléfono ni JID se rechaza. Para borrar un
alias: `wa alias remove flor`.

Los aliases viven en `data/aliases.json`, fuera de Git. `wa find` también puede
usar nombres sincronizados por WhatsApp, mensajes recientes y, en macOS,
Contactos como complemento. No copia la agenda al mirror.

## ⌨️ Comandos

### Consultar chats y cobertura

| Comando | Para qué sirve |
| --- | --- |
| `wa status` | Estado del bridge, cantidad de mensajes cacheados y `healthy`/`linkHealth`: si WhatsApp terminó de entregar la cola offline y si el servidor está cortando la conexión por acks pendientes. |
| `wa doctor` | Diagnóstico sin secretos: daemon, rutas privadas, SQLite, QR y health. No dice `ready` si la conexión está abierta pero no entran mensajes. |
| `wa qr` | Abre el QR en macOS o lo imprime en la terminal (ideal por SSH). |
| `wa find "Nombre"` | Busca aliases, identidad WhatsApp, grupos por título (con su JID), mensajes recientes y Contactos de macOS opcionales. Primero los nombres y títulos (exactos antes que parciales), después los chats que sólo lo mencionan. Los grupos salen del mirror local (los que tuvieron actividad); para cualquier grupo de la cuenta, `wa groups list <texto>`. |
| `wa recent 20` | Chats con actividad reciente, directos y grupos juntos como en WhatsApp; los grupos llevan `· grupo` y su JID. `--direct` o `--groups` filtran. |
| `wa latest contacto` | Último evento del chat, entrante o saliente. |
| `wa latest-incoming contacto` | Último mensaje **recibido** de ese contacto. |
| `wa history contacto 20 --ids` | Últimos mensajes, con IDs para descargar, responder o reaccionar. |
| `wa coverage contacto` | Indica si el chat está sincronizado (`fresh`) o si hay un hueco verificable. |
| `wa help data` | Explica qué hechos recientes pueden venir del sync y qué eventos sólo se conocen desde que el bridge los observó. |
| `wa message contacto <message-id>` | Hechos completos del evento: hora, autor, adjuntos, estado, reactions y receipts que el mirror haya recibido. |
| `wa delivery contacto <message-id>` | Estado agregado de un mensaje propio en un chat directo (`enviado`, `entregado`, `leído` o `reproducido`) y su timestamp reportado por WhatsApp. |
| `wa receipts grupo <message-id>` | Receipts individuales reportados por WhatsApp para **un mensaje propio** de grupo: entregado, leído o reproducido por participante. |
| `wa unread-by grupo <message-id>` | Para un mensaje propio, participantes actuales sin **read receipt reportado**. No los llama “no leídos”. |
| `wa reactions contacto-o-grupo <message-id>` | Reacciones actuales al mensaje, participante, emoji y hora si WhatsApp la reportó. |
| `wa polls contacto` / `wa poll contacto <message-id>` | Encuestas observadas y sus votos descifrables, agrupados por opción y participante. |
| `wa calls contacto` | Eventos de llamada que WhatsApp entregó mientras el bridge estaba activo, más mensajes de llamada perdida cuando existan. |
| `wa links contacto` | URLs HTTP(S) literales del chat, con ID, autor, hora y cobertura del mirror; no abre ni resume destinos. |
| `wa group-events grupo` | Cambios de participantes y metadatos de grupo observados por el bridge. |
| `wa search contacto presupuesto "precio final"` | Busca dentro de un chat en **toda** la ventana retenida, con índice full-text (SQLite FTS5): sin distinguir tildes ni mayúsculas, cada argumento es una palabra entera y uno entre comillas es una frase. Acepta las mismas opciones que `search-all` salvo `--chat`. |
| `wa search-all "Oracle" [--since 7d] [--ids]` | Busca en todos los chats e indica de qué chat es cada resultado. Filtros estructurales: `--chat <contacto>`, `--from me\|incoming\|<contacto>`, `--after/--before/--date YYYY-MM-DD` (hora local de Montevideo), `--since 30d`, `--type text\|image\|audio\|video\|document`, `--direct`, `--groups <lista>`. Operadores: `--any` (OR), `--prefix` (`reserv` → reserva/reservas), `--raw` (sintaxis FTS5: `OR`, `NOT`, `NEAR`, `"frase"`, `prefijo*`). `--rank` ordena por relevancia, `--limit` hasta 1000 y `--json` devuelve `wa-search.v1` con fragmento resaltado. |
| `wa history contacto 500 --before 2026-10-01` | Lee mensajes de cualquier tramo de la ventana (`--before`, `--after`, `--date`), sin el tope fijo de 200. |
| `wa backfill [--days 90] [--chat contacto] [--wait]` | Le pide al teléfono, sin QR, el historial anterior de cada chat y el reenvío de mensajes sin descifrar. `status` y `stop` para seguirlo. |
| `wa review contacto --date today --from incoming --any término... --context 4 --ids` | Arma evidencia contextual de un tema: identidad canónica, cobertura fresca, hora local de cada match, diálogo cercano y media disponible. |
| `wa review contacto --date 2026-09-02 --start 09:00 --end 11:00 --ids` | Devuelve todos los mensajes del tramo horario local, sin depender de que contengan un término. |

`wa review` es el comando preferido para pedidos como “revisá la conversación
de hoy con X sobre Y”. Antes de leer exige cobertura `fresh`, resuelve el LID
actual y consulta toda la ventana local retenida, no sólo los últimos 200
mensajes. `--date` interpreta `today`, `yesterday` o `YYYY-MM-DD` en
`America/Montevideo`; como alternativa acepta `--since 12h|7d` y `--until`.
`--from incoming` limita las coincidencias a lo que mandó el contacto y
`--from me` a mensajes propios, pero el contexto conserva ambos lados del
diálogo. `--any` acepta cualquiera de los términos y `--all` exige todos en el
mismo mensaje.

La salida muestra `localTimestamp` en cada match y mensaje del timeline. Eso
permite un flujo de dos pasos: primero descubrir que un tema apareció, por
ejemplo, a las `10:44`; después repetir `wa review` sin `--any`/`--all` usando
`--date 2026-09-02 --start 09:00 --end 11:00`. Sin términos, el comando devuelve
absolutamente todos los mensajes de ese tramo —incluidos saludos, antecedentes,
respuestas y cambios de tema que la búsqueda original no podía encontrar—. La
ventana y sus timestamps se expresan explícitamente en `America/Montevideo`.

Los términos son palabras o frases completas, comparadas sin distinguir
mayúsculas ni acentos. Esto evita que `IP` coincida accidentalmente con
“tipo”; cuando singular y plural importan, se pasan las dos variantes. Las
ventanas de contexto superpuestas se deduplican. En salida humana, `▶` marca
la coincidencia y `--ids` imprime los IDs; `--json` devuelve el contrato
`wa-review.v1` con identidad, cobertura, ventana, timestamps locales, textos
coincidentes, timeline y media cercana. Es un paquete factual: la
interpretación sigue en la IA que invoca el CLI.

> `latest` incluye tus propios mensajes; para “¿qué me mandó X?”, usar siempre
> `latest-incoming`. Ambos exigen cobertura reciente antes de responder.
> El CLI no clasifica saludos, urgencia ni “pendientes”: expone eventos y la IA
> decide su significado, en cualquier idioma.
>
> Un participante sin read receipt no es evidencia de que no haya visto el
> mensaje. WhatsApp puede omitirlo por privacidad, conectividad o porque el
> bridge todavía no recibió el evento. La salida usa deliberadamente
> `withoutReportedReadReceipt` para reflejar ese límite.
>
> Los mensajes editados, efímeros y respuestas interactivas se representan como
> tales. Un mensaje revocado se marca como eliminado y se purgan sus adjuntos
> locales. Los mensajes *view once* no se abren ni descargan deliberadamente.
>
> Cada mensaje nuevo también preserva hechos de contexto: mensaje citado
> (sin revelar contenido *view once*), menciones, si fue reenviado, preview
> local de un link (URL/título/descripción) y metadatos de media como tamaño,
> dimensiones, duración, nota de voz, GIF y páginas de documento. No son
> resúmenes generados por IA.

### 👥 Grupos de trabajo

| Comando | Para qué sirve |
| --- | --- |
| `wa groups list [texto]` | Sin texto: todos los grupos conocidos (los que WhatsApp lista para la cuenta y los que tienen actividad en el mirror) con título, JID, última actividad y participantes; muestra 50 (`--limit N` o `--all`). Con texto filtra por título; si el texto es el nombre de una lista guardada, muestra esa lista como antes. |
| `wa groups find maspeak` | Muestra grupos ya confirmados y propone candidatos recientes. |
| `wa groups inspect <jid>` | Lee título, descripción y mensajes recientes antes de clasificar. |
| `wa groups add maspeak <jid>` | Guarda un grupo confirmado en la lista privada. |
| `wa groups participants <jid>` | Lista participantes, nombre conocido y rol de un grupo para poder mencionarlos explícitamente. |
| `wa coverage <grupo-jid>` | Verifica cobertura de un grupo usando su JID `…@g.us`. |
| `wa groups create "<nombre>" <contacto>... [--admins-add]` | Crea un grupo con las personas pedidas (sólo ante pedido explícito). Por defecto cualquier participante puede agregar gente; `--admins-add` lo deja sólo para admins. Resuelve cada contacto como `send`, no repite la creación si se pierde la respuesta e informa a quién WhatsApp no sumó (por ejemplo, porque su privacidad exige invitación). |
| `wa groups member-add <grupo-jid> all\|admins` | Cambia quién puede agregar participantes. `wa groups create` deja por defecto `all` (cualquiera); `--admins-add` lo limita a los admins. |
| `wa groups photo <grupo-jid> <imagen>` | Pone la foto de un grupo donde sos admin (JPG, PNG o WebP; se recorta al centro a 640×640). Sólo ante pedido explícito. |

La lista está en `data/group-lists.json`, no en el código ni en Git. `find`
siempre vuelve a revisar los grupos actuales para poder descubrir nuevos.

### 📎 Media y mensajes estructurados

| Comando | Para qué sirve |
| --- | --- |
| `wa media latest [--type audio\|image\|video\|file\|sticker] [--from me\|incoming] [--since 2h\|7d] [--direct\|--groups] [--limit N] [--json]` | El adjunto más nuevo en **cualquier** chat, para “te mandé un audio” sin decir dónde: chat, JID, ID, hora, si está disponible y el comando exacto para bajarlo (`wa audio <jid> <id>`, o `wa transcribe`). Revisa los chats del más activo al menos dentro de la ventana (7 días por defecto) y avisa si el bridge o el chat del resultado no tienen cobertura `fresh`. Sin `--type`: audio, imagen, video y archivo. `--json` devuelve `wa-media.v1`. |
| `wa audios contacto` | Lista audios recientes y si su envelope está disponible. |
| `wa audio contacto <message-id>` | Descarga un audio seleccionado. |
| `wa transcribe setup` | Instala el backend Python aislado, sin descargar modelo. |
| `wa transcribe doctor` | Muestra backend, runtime y modelos locales compatibles. |
| `wa transcribe pull [modelo]` | Descarga explícitamente un modelo compatible. |
| `wa transcribe contacto latest` | Descarga el audio más reciente y lo transcribe localmente. |
| `wa transcribe contacto <message-id>` | Transcribe un audio concreto; el ID sale de `wa audios` o `wa history --ids`. |
| `wa images contacto` / `wa image contacto <message-id>` | Lista o descarga una imagen seleccionada. |
| `wa videos contacto` / `wa video contacto <message-id>` | Lista o descarga un video o GIF seleccionado. |
| `wa stickers contacto` / `wa sticker contacto <message-id>` | Lista o descarga un sticker seleccionado. |
| `wa files contacto` / `wa file contacto <message-id>` | Lista o descarga un documento entrante seleccionado. |
| `wa locations contacto` | Devuelve coordenadas y datos de ubicación como JSON factual. |
| `wa contacts contacto` | Devuelve tarjetas de contacto/vCard como JSON factual. |
| `wa contacts photo contacto [--out archivo.jpg]` | Baja la foto de perfil actual del contacto (alias, teléfono o JID; resuelve el LID vigente) e imprime su path absoluto: `--out` o `/tmp/wa-photo-<alias>-<ts>.jpg`. No la guarda en el mirror. Si no tiene foto o su privacidad no deja verla, sale con error y lo dice. |
| `wa polls contacto` | Devuelve pregunta y opciones de encuestas, sin inferir intención ni votos. |
| `wa message contacto <message-id>` | Devuelve el evento normalizado completo, incluidos los datos estructurados. |

El comando de transcripción correcto es `wa transcribe contacto latest` o
`wa transcribe contacto <message-id>`: no recibe un selector genérico
`<id|latest>` en la tabla porque el ID tiene que corresponder a un audio.

`wa image`, `wa video`, `wa sticker`, `wa file` y `wa audio` descargan sólo el adjunto seleccionado y
devuelven su **path absoluto privado**. La CLI no interpreta imágenes, PDFs ni
documentos: el agente que la invoca abre ese path con la capacidad visual o de
documentos que tenga disponible. Así no se asume que una imagen es texto ni se
acopla el bridge a un runtime concreto de IA.

### ✉️ Acciones explícitas

| Comando | Para qué sirve |
| --- | --- |
| `wa react contacto latest-incoming 👍` | Reacciona al último mensaje entrante confirmado. |
| `wa reply contacto latest-incoming "Entendido"` | Responde citando un mensaje concreto. |
| `wa send contacto "mensaje"` | Envía un texto. |
| `wa schedule add --at 2026-08-03T21:00:00-03:00 contacto "mensaje"` | Programa un texto explícitamente pedido; la hora lleva timezone. Sale siempre. |
| `wa schedule add --at 2026-08-03T10:00:00-03:00 --if-no-reply contacto "mensaje"` | Igual, pero se cancela si la persona escribe antes de esa hora. |
| `wa schedule add --at 2026-08-03T10:00:00-03:00 --if-no-reply-from persona grupo "mensaje"` | En un grupo: se cancela si esa persona escribe antes, ahí o en su chat directo. Se puede repetir. |
| `wa schedule list` / `wa schedule list --all` | Muestra la cola activa en hora local, o también el historial con `sent`, `delivered` o `read` según lo que confirmó WhatsApp. Con `--json`, para scripts. |
| `wa schedule show <id>` / `wa schedule cancel <id>` | Abre un mensaje programado (destino usado, ack del servidor, entregado, leído, motivo de falla o de cancelación) o lo cancela antes de que empiece el envío. |
| `wa schedule alerts set /ruta/absoluta/comando [args...]` | Define cómo se avisa un programado `failed`, `uncertain`, `expired` o cancelado porque la persona escribió, y también una conexión que dejó de recibir mensajes (un aviso al abrirse y otro al recuperarse); sin comando, macOS muestra una notificación local. `wa schedule alerts test` prueba el aviso sin tocar WhatsApp. |
| `wa send-file contacto /ruta/resumen.pdf "mensaje"` | Envía un archivo como documento. |
| `wa send-image contacto /ruta/foto.jpg "caption" --reply-to latest-incoming` | Envía una imagen nativa, opcionalmente citando un mensaje. |
| `wa send-video contacto /ruta/video.mp4 "caption"` | Envía un video nativo. |
| `wa send-audio contacto /ruta/audio.ogg --voice` | Envía audio; `--voice` lo marca como nota de voz. |
| `wa send grupo@g.us "Hola" --mention flor` | Envía texto y menciona contactos explícitos en un grupo. |
| `wa edit contacto <id\|latest> "texto nuevo"` | Edita un mensaje **propio** ya enviado. |
| `wa unsend contacto <id\|latest>` | Revoca (elimina para todos) un mensaje **propio**. |
| `wa mark-read contacto <id\|latest-incoming>` | Emite un read receipt explícito para un mensaje entrante. El bridge nunca marca leído por su cuenta. |

El bridge nunca envía, reacciona ni responde por su cuenta. `send`, `send-file`, `send-image`, `send-video`, `send-audio`,
`react` y `reply` requieren un comando explícito; las operaciones que usan
`latest` sólo se ejecutan si el mismo chat tiene cobertura `fresh`.

### 🛡️ Confirmación de envíos

Cada envío explícito (`send`, `reply` y cualquier adjunto) lleva un identificador
de idempotencia privado durante 24 horas. Si WhatsApp aceptó el envío pero la
respuesta local se perdió —por una desconexión o un timeout— repetir exactamente
el comando recupera la confirmación original; **no crea un segundo mensaje**.

Si el bridge se interrumpió cuando el estado quedó incierto, el CLI responde que
el envío anterior sigue sin confirmar y tampoco lo reintenta a ciegas. Verificá
primero con el destinatario o con `wa history`; sólo enviá un reemplazo si se
pidió explícitamente. El registro local conserva únicamente un fingerprint, no
el texto, caption, número ni ruta del archivo.

Un envío sólo cuenta como hecho cuando WhatsApp lo confirmó. Baileys da por
bueno un mensaje cifrado para **cero dispositivos** (un número inexistente o un
LID sin dispositivos resueltos), así que el bridge verifica antes de enviar que
el destinatario tenga al menos un dispositivo; si un LID no tiene, prueba su
número equivalente según el mapeo LID↔PN de Baileys y, si tampoco, falla sin
enviar nada. Después espera el ack del servidor para ese ID exacto: un rechazo
es una falla definitiva y la falta de ack queda incierta, sin reintento. Un LID
nunca se reinterpreta como número de teléfono. El resultado indica el destino
usado y el ack recibido.

Los mensajes programados re-resuelven el destinatario al enviar (un alias se
vuelve a buscar). Si no salió nada, se reintentan hasta tres veces dentro de la
hora de entrega y después quedan `failed` con el motivo; cada `failed`,
`uncertain` o `expired` se avisa con `wa schedule alerts`.

Con `--if-no-reply` un programado sirve de seguimiento: si la persona escribe
cualquier cosa antes de la hora, se cancela y avisa. En un chat directo también
lo cancela un mensaje propio, salvo que sea otro programado. No interpreta qué
dice el mensaje, y las reacciones no cuentan. Si a la hora el bridge no puede
asegurar que recibió todos los mensajes, espera hasta una hora y después vence
con aviso: ante la duda no sale. Detalles en `wa help schedule`.

## 🏗️ Cómo se mantiene actualizado

WhatsApp puede representar el mismo contacto con un número telefónico (PN,
`…@s.whatsapp.net`) o un identificador privado de cuenta (LID, `…@lid`). Los
mensajes nuevos pueden llegar bajo el LID aunque un alias viejo señale al PN.

1. El observer de Baileys recibe eventos en tiempo real y persiste el batch en
   SQLite antes de que el CLI lo consulte.
2. Cuando se consulta un contacto directo, el CLI pide `/resolve`: el bridge
   traduce PN → LID actual usando el mapping de Baileys.
3. `coverage` comprueba conexión, salud del observer y cursor. Un chat sin
   eventos nuevos cuenta como `fresh` recién cuando WhatsApp confirmó que
   drenó la cola offline de la conexión actual; hasta entonces —o si el cursor
   remoto está adelante del mirror— el CLI no inventa un “último mensaje” ni
   actúa sobre uno viejo.
4. Una acción usa el JID y el message ID que salieron de esa misma lectura
   confirmada.

```mermaid
flowchart LR
  U["👤 Usuario / alias / teléfono"] --> C["⌨️ CLI wa"]
  C --> R["🔎 /resolve\nPN → LID actual"]
  R --> B["🔌 Bridge Baileys\n127.0.0.1"]
  B --> M[("🗄️ SQLite\nventana configurable\n7 días por default")]
  W["💬 WhatsApp Web events"] --> B
  C --> V{"✅ coverage\nfresh?"}
  M --> V
  V -->|"sí"| Q["latest / history /\nreply / react"]
  V -->|"no"| S["⛔ sin conclusión ni acción"]
```

Los grupos mantienen su JID `…@g.us` y no se remapean como contactos.

## 🔐 Privacidad y límites

- La API escucha solamente en `127.0.0.1`; todas las rutas salvo `/health`
  requieren el token local.
- El mirror conserva **siete días y hasta 10.000 mensajes** por default. Una
  persona puede ampliar la ventana con `wa history-policy`; eso solicita más
  historial a WhatsApp, pero nunca promete recuperar lo que el proveedor no
  entregue y puede usar bastante más disco.
- También guarda envelopes raw recientes para reintentos de Baileys, media
  seleccionada y un audit técnico sin texto. Nada se sube.
- El CLI no intenta detectar saludos, urgencia, intención ni “pendientes” por
  regex o palabras clave. La IA interpreta el contenido después de leer los
  hechos estructurales.
- Canales/newsletters (`…@newsletter`), comunidades y estados de WhatsApp no
  se espejan: el mirror cubre chats directos, grupos y sus eventos. Si un JID
  de canal aparece en una cita o reenvío se conserva como dato, pero no hay
  historial ni acciones sobre él.
- `unknownTypeMessages` en `wa status` es el canary de drift: si WhatsApp
  cambia formatos de mensaje sin romper la API, ese contador sube.

Para el detalle de qué estado es privado y queda excluido de Git, ver
[`docs/private-state.md`](docs/private-state.md).

### 🔔 Las notificaciones del teléfono siguen llegando

Un daemon conectado 24/7 puede afectar las notificaciones push del teléfono si
WhatsApp interpreta que la conversación se está leyendo en ese dispositivo.
El bridge **marca la presencia como no disponible en cada conexión**, conservando
la entrega activa de mensajes. `wa status` debe mostrar
`presenceUnavailableAssertedAt` igual o posterior a `lastConnectedAt`.
`passiveModeAssertedAt: null` es intencional: el antiguo modo pasivo provocaba
entregas agrupadas con demora. Si faltan notificaciones, revisar esa confirmación
y los demás clientes vinculados; comprobar también el comportamiento del teléfono.

## 🩺 Operación y recuperación

- `wa daemon status` muestra el servicio; `wa daemon restart` lo reinicia sin
  desvincular WhatsApp. `wa daemon uninstall` elimina sólo el servicio y deja
  intacto el estado privado.
- `wa setup` instala un LaunchAgent en macOS o un servicio `systemd --user` en
  Linux. En SSH imprime el QR en la terminal, sin navegador.
- Dejá el proceso/LaunchAgent corriendo para recibir los eventos nuevos.
- Si algo parece viejo, usar primero `wa status`, `wa coverage contacto` y
  `wa latest-incoming contacto`. `connection: open` no alcanza: `healthy` y
  `linkHealth.reasons` dicen si WhatsApp terminó de entregar la cola offline
  (`offline_queue_not_flushed`) o si corta la conexión cada ~50 min esperando
  un ack (`unacked_stanza_stream_errors`). El daemon avisa una vez cuando pasa
  y otra cuando se recupera, por el canal de `wa schedule alerts`.
- Los estados de WhatsApp que llegan como stanza `<status>` (Baileys rc14 no
  los confirma) los confirma el bridge con el ack de transporte, sin marcarlos
  como vistos ni guardarlos; si no, el servidor retiene la cola offline.
- Si `wa status` dice `fetch failed` justo después de un `brew upgrade`, mirá
  `daemon.node` en `wa doctor`: el daemon puede estar apuntando a un Node que ya
  no arranca. `wa setup` lo reescribe con la ruta estable de Homebrew
  (`/opt/homebrew/opt/node/bin/node`, nunca la versionada de `Cellar/`) y no
  pide QR. `wa daemon restart` revisa ese binario antes de reiniciar: si no
  arranca, reescribe el daemon con el Node que escribiría `wa setup`, y si
  ese tampoco arranca, no reinicia y deja el bridge como está.
- Un reinicio normal con las credenciales existentes **no necesita QR**.
- Pedir o resetear la sesión es el último recurso: seguí el checklist completo
  en [`docs/onboarding-and-recovery.md`](docs/onboarding-and-recovery.md).

## 🔌 API local

Todas las rutas, salvo `GET /health`, requieren:

```text
Authorization: Bearer <contenido de data/bridge-token>
```

El endpoint default es `127.0.0.1:3847`; se puede cambiar con la variable
`WA_BRIDGE_PORT` (si está definida al correr `wa setup`, queda fijada en el
servicio). El CLI y el bridge la leen del mismo lugar, y la API nunca deja de
ser loopback-only.

| Ruta | Uso |
| --- | --- |
| `GET /health` | Estado de conexión, sin token. |
| `GET /snapshot` | Vista reciente consistente del mirror. |
| `GET /resolve?jid=<jid>` | Resuelve un PN al LID vivo conocido por Baileys. |
| `GET /coverage?jid=<jid>` | Frescura verificable de un chat (`fresh`, razones y timestamps). |
| `GET /identities` | Nombres, actividad y conteos por chat, sin cuerpos de mensajes. |
| `GET /chats?limit=50` | Chats conocidos, más recientes primero. |
| `GET /messages?jid=<jid>&limit=50` | Mensajes sincronizados de un chat. |
| `GET /search?q=&since=&scope=&jids=&normalized=1` | Búsqueda local con ventana, alcance y folding de diacríticos opcionales. |
| `GET /events?kind=group\|call&jid=` | Eventos de grupo o llamadas observados por el bridge. |
| `POST /messages/edit` / `POST /messages/revoke` | Edita o revoca un mensaje propio. |
| `POST /messages/read` | Emite un read receipt explícito para un mensaje entrante. |
| `GET /groups` / `GET /groups?jid=<jid>` | Grupos participados o detalle con participantes. |
| `POST /groups/create` | Crea un grupo (`subject`, `participants` como JIDs de personas, `requestId` idempotente) y devuelve participantes y `notAdded`. Sólo con el token del dueño. |
| `POST /groups/member-add-mode` | Cambia quién puede agregar participantes (`jid`, `mode`: `all_member_add` o `admin_add`). Sólo con el token del dueño. |
| `POST /groups/photo` | Pone la foto de un grupo (`jid` del grupo y `filePath` absoluto de una imagen). Sólo con el token del dueño. |
| `POST /contacts/photo` | Foto de perfil actual de un contacto (`jid` de persona): devuelve `mimetype`, `bytes` y la imagen en base64 (`data`); `404 contact_photo_unavailable` si no tiene o su privacidad no la deja ver. No guarda nada. Sólo con el token del dueño. |
| `POST /messages/send` | Envía texto, opcionalmente citando un mensaje (usa el envelope raw local para que la cita de media renderice) y con menciones. |
| `POST /messages/react` | Reacciona a un mensaje concreto. |
| `POST /documents/send` / `POST /media/send` | Envía documento, imagen, video o audio desde un path local. |
| `POST /audio\|images\|videos\|stickers\|documents/download` | Descarga selectiva del adjunto de un mensaje. |

---

Hecho para ser un asistente de contexto reciente: **local, verificable y sin
convertirse en un archivo de toda la cuenta**.
