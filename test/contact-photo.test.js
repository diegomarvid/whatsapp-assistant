import assert from 'node:assert/strict'
import test from 'node:test'
import { Boom } from '@hapi/boom'
import { CONTACT_PHOTO_TIMEOUT_MS, contactPhotoUnavailableMessage, defaultContactPhotoPath, fetchContactPhoto, validateContactPhoto } from '../src/contact-photo.js'

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46])
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00])

// A Baileys socket whose profilePictureUrl answers like WhatsApp: a URL, no
// picture node (undefined) or an <error> rejected as Boom { data: code }.
function photoSocket(answer) {
  const calls = []
  return {
    calls,
    profilePictureUrl: async (...args) => {
      calls.push(args)
      if (answer instanceof Error) throw answer
      return answer
    },
  }
}

function fakeFetch(body, { status = 200, headers = {} } = {}) {
  const requests = []
  const fetchImpl = async (url, options) => {
    requests.push({ url, options })
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: new Headers(headers),
      arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength),
    }
  }
  return { fetchImpl, requests }
}

test('asks WhatsApp for the full-size photo of that JID and downloads it once', async () => {
  const socket = photoSocket('https://pps.whatsapp.net/v/t61/photo.jpg?oh=1')
  const { fetchImpl, requests } = fakeFetch(JPEG, { headers: { 'content-type': 'image/jpeg' } })
  const photo = await fetchContactPhoto(socket, '111@lid', { fetchImpl })
  assert.deepEqual(socket.calls, [['111@lid', 'image', CONTACT_PHOTO_TIMEOUT_MS]])
  assert.equal(requests.length, 1)
  assert.equal(requests[0].url, 'https://pps.whatsapp.net/v/t61/photo.jpg?oh=1')
  assert.ok(requests[0].options.signal, 'the download has a timeout')
  assert.equal(photo.available, true)
  assert.deepEqual(photo.image, JPEG)
  assert.equal(photo.mimetype, 'image/jpeg')
  assert.equal(photo.extension, 'jpg')
})

test('the image type comes from its bytes, not from the CDN header', async () => {
  const { fetchImpl } = fakeFetch(PNG, { headers: { 'content-type': 'application/octet-stream' } })
  const photo = await fetchContactPhoto(photoSocket('https://pps.whatsapp.net/p.png'), '598000@s.whatsapp.net', { fetchImpl })
  assert.equal(photo.mimetype, 'image/png')
  assert.equal(photo.extension, 'png')
})

test('no photo or a privacy refusal is reported as unavailable, without downloading', async () => {
  const { fetchImpl, requests } = fakeFetch(JPEG)
  const notFound = await fetchContactPhoto(photoSocket(new Boom('item-not-found', { data: 404 })), '111@lid', { fetchImpl })
  assert.deepEqual(notFound, { available: false, reason: 'not_found', whatsappCode: 404 })
  const notAuthorized = await fetchContactPhoto(photoSocket(new Boom('not-authorized', { data: 401 })), '111@lid', { fetchImpl })
  assert.deepEqual(notAuthorized, { available: false, reason: 'not_authorized', whatsappCode: 401 })
  const noPicture = await fetchContactPhoto(photoSocket(undefined), '111@lid', { fetchImpl })
  assert.deepEqual(noPicture, { available: false, reason: 'not_found', whatsappCode: null })
  assert.equal(requests.length, 0)
  assert.match(contactPhotoUnavailableMessage('not_found'), /no tiene una o su privacidad no deja verla/)
  assert.match(contactPhotoUnavailableMessage('not_authorized'), /privacidad/)
})

test('any other WhatsApp or download failure is an error, never an empty photo', async () => {
  await assert.rejects(fetchContactPhoto(photoSocket(new Boom('Timed Out', { statusCode: 408 })), '111@lid', { fetchImpl: fakeFetch(JPEG).fetchImpl }), /Timed Out/)
  await assert.rejects(fetchContactPhoto(photoSocket('http://pps.whatsapp.net/p.jpg'), '111@lid', { fetchImpl: fakeFetch(JPEG).fetchImpl }), /not HTTPS/)
  await assert.rejects(fetchContactPhoto(photoSocket('https://pps.whatsapp.net/p.jpg'), '111@lid', { fetchImpl: fakeFetch(JPEG, { status: 403 }).fetchImpl }), /HTTP 403/)
  await assert.rejects(fetchContactPhoto(photoSocket('https://pps.whatsapp.net/p.jpg'), '111@lid', { fetchImpl: fakeFetch(Buffer.from('<html>')).fetchImpl }), /not a JPEG, PNG or WebP/)
  await assert.rejects(fetchContactPhoto(photoSocket('https://pps.whatsapp.net/p.jpg'), '111@lid', { fetchImpl: fakeFetch(Buffer.alloc(0)).fetchImpl }), /empty or larger/)
  await assert.rejects(fetchContactPhoto(photoSocket('https://pps.whatsapp.net/p.jpg'), '111@lid', { fetchImpl: fakeFetch(JPEG).fetchImpl, maxBytes: 4 }), /empty or larger/)
  await assert.rejects(fetchContactPhoto(photoSocket('https://pps.whatsapp.net/p.jpg'), '111@lid', { fetchImpl: fakeFetch(JPEG, { headers: { 'content-length': '999999999' } }).fetchImpl }), /larger than expected/)
})

test('only a direct contact JID is accepted', () => {
  assert.deepEqual(validateContactPhoto({ jid: '111@lid' }), { jid: '111@lid' })
  assert.deepEqual(validateContactPhoto({ jid: '598000@s.whatsapp.net' }), { jid: '598000@s.whatsapp.net' })
  assert.equal(validateContactPhoto({ jid: '120363000000000001@g.us' }).error, 'invalid_contact_jid')
  assert.equal(validateContactPhoto({ jid: 'status@broadcast' }).error, 'invalid_contact_jid')
  assert.equal(validateContactPhoto({}).error, 'invalid_contact_jid')
})

test('the default file is named after the alias or name, never the phone number', () => {
  assert.equal(defaultContactPhotoPath({ alias: 'saranovich', phone: '59899000000' }, 'jpg', 1700000000000), '/tmp/wa-photo-saranovich-1700000000000.jpg')
  assert.equal(defaultContactPhotoPath({ alias: null, name: 'Tomás Saranovich' }, 'png', 1), '/tmp/wa-photo-tomas-saranovich-1.png')
  assert.equal(defaultContactPhotoPath({ alias: null, name: null, phone: '59899000000' }, 'jpg', 2), '/tmp/wa-photo-contacto-2.jpg')
})
