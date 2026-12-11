import path from 'node:path'

// The current profile photo of a direct contact, fetched on demand when the
// owner asks for it (for example, to compose a group cover). The bridge asks
// WhatsApp for the photo URL through Baileys and downloads it once; nothing is
// stored in the mirror. WhatsApp answers "not found" both when a contact has no
// photo and, for some privacy settings, when it hides it from this account, so
// the two cannot always be told apart.

export const CONTACT_PHOTO_MAX_BYTES = 5 * 1024 * 1024
export const CONTACT_PHOTO_TIMEOUT_MS = 20_000

const CONTACT_JID = /^\d+@(s\.whatsapp\.net|lid)$/

export function isContactJid(jid) {
  return typeof jid === 'string' && CONTACT_JID.test(jid)
}

export function validateContactPhoto({ jid } = {}) {
  if (!isContactJid(jid)) return { error: 'invalid_contact_jid' }
  return { jid }
}

// Identify the image by its bytes, not by the CDN's content-type header.
function imageType(image) {
  if (image.length >= 3 && image[0] === 0xff && image[1] === 0xd8 && image[2] === 0xff) return { mimetype: 'image/jpeg', extension: 'jpg' }
  if (image.length >= 8 && image.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { mimetype: 'image/png', extension: 'png' }
  if (image.length >= 12 && image.toString('latin1', 0, 4) === 'RIFF' && image.toString('latin1', 8, 12) === 'WEBP') return { mimetype: 'image/webp', extension: 'webp' }
  return null
}

const UNAVAILABLE_MESSAGES = {
  not_found: 'WhatsApp no devuelve foto de perfil para este contacto: no tiene una o su privacidad no deja verla.',
  not_authorized: 'La privacidad de este contacto no deja ver su foto de perfil.',
}

export function contactPhotoUnavailableMessage(reason) {
  return UNAVAILABLE_MESSAGES[reason] || UNAVAILABLE_MESSAGES.not_found
}

// Baileys rejects a WhatsApp <error> answer with a Boom whose data is the
// numeric code: 404 item-not-found, 401 not-authorized.
export async function fetchContactPhoto(socket, jid, { fetchImpl = fetch, timeoutMs = CONTACT_PHOTO_TIMEOUT_MS, maxBytes = CONTACT_PHOTO_MAX_BYTES } = {}) {
  let url
  try {
    url = await socket.profilePictureUrl(jid, 'image', timeoutMs)
  } catch (error) {
    const code = Number(error?.data)
    if (code === 404) return { available: false, reason: 'not_found', whatsappCode: code }
    if (code === 401 || code === 403) return { available: false, reason: 'not_authorized', whatsappCode: code }
    throw error
  }
  if (!url) return { available: false, reason: 'not_found', whatsappCode: null }
  if (!/^https:\/\//i.test(url)) throw new Error('WhatsApp returned a profile photo URL that is not HTTPS.')
  const response = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) })
  if (!response.ok) throw new Error(`Profile photo download failed (HTTP ${response.status}).`)
  if (Number(response.headers?.get?.('content-length') || 0) > maxBytes) throw new Error('The profile photo is larger than expected.')
  const image = Buffer.from(await response.arrayBuffer())
  if (!image.length || image.length > maxBytes) throw new Error('The profile photo download was empty or larger than expected.')
  const type = imageType(image)
  if (!type) throw new Error('The profile photo download is not a JPEG, PNG or WebP image.')
  return { available: true, image, ...type }
}

function slug(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '')
}

// /tmp/wa-photo-<alias or name>-<ms>.<ext>. A phone number never becomes part
// of the file name.
export function defaultContactPhotoPath(contact, extension = 'jpg', now = Date.now()) {
  const name = slug(contact?.alias) || slug(contact?.name) || 'contacto'
  return path.join('/tmp', `wa-photo-${name}-${now}.${extension}`)
}
