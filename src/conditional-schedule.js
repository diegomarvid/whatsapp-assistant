import { chatBaseline, ConditionError, evaluateCondition, linkProblem, mergeJids, refreshIdentities } from './scheduled-condition.js'
import { waitReasonText } from './scheduled-messages.js'

const PERSON_JID = /^[^@\s]+@(s\.whatsapp\.net|lid)$/

// Owns the scheduled messages that depend on nobody having written: accepts
// them, cancels them as soon as someone answers, and lets one go out only
// while the bridge can tell that nobody did. The bridge has to create them
// because only it knows what each chat contained at that moment.
//   queue      ScheduledMessages over the file kept for conditional entries
//   mirror()   { messages, chats } currently in memory
//   link()     { connected, healthy, ingestionHealthy, settled }
//   isScheduledSend(messageId)  whether an own message left from a schedule queue
//   retainedSince(messages, now)  oldest time the mirror still keeps
//   aliasesOf(jid), groupOf(jid), selfJids()
export class ConditionalSchedule {
  constructor({ queue, mirror, link, isScheduledSend, retainedSince, aliasesOf, groupOf, selfJids, resolveJid, logger, now = () => Date.now() }) {
    Object.assign(this, { queue, mirror, link, isScheduledSend, retainedSince, aliasesOf, groupOf, selfJids, resolveJid, logger, now })
    this.ready = new Map()
  }

  async create({ target, jid, alias, phone, originalJid, text, at, condition } = {}) {
    if (condition?.type !== 'no_reply' || !Array.isArray(condition.from) || condition.from.some((person) => !PERSON_JID.test(person?.jid || '') || typeof person.label !== 'string' || !person.label)) {
      throw new ConditionError('invalid_condition', 'The condition must be { type: "no_reply", from: [{ jid, label }] }.')
    }
    if (typeof target !== 'string' || typeof jid !== 'string' || typeof text !== 'string') throw new ConditionError('invalid_message', 'A recipient and non-empty message are required.')
    this.requireLink()

    const self = mergeJids(...await Promise.all(this.selfJids().map((own) => this.aliasesOf(own))))
    const watched = jid.endsWith('@g.us')
      ? await this.watchGroup({ jid, from: condition.from, self })
      : await this.watchDirect({ jid, originalJid, target, from: condition.from, self })

    // From here to the baseline nothing is awaited: a message that arrives
    // while the queue is being written is newer than what was recorded.
    this.requireLink()
    const createdAt = Math.floor(this.now() / 1000)
    const mirror = this.mirror()
    const retainedSince = this.retainedSince(mirror.messages, createdAt)
    const chats = watched.chats.map((chat) => {
      const baseline = chatBaseline({ jids: chat.jids, createdAt, retainedSince, ...mirror })
      if (!baseline) throw new ConditionError('not_covered', `No programé nada: WhatsApp tiene en ${chat.kind === 'group' ? `el grupo ${chat.label}` : `el chat con ${chat.label}`} un mensaje que todavía no llegó a este dispositivo. Abrí ese chat en el teléfono y probá de nuevo en un rato.`)
      return { ...chat, ...baseline }
    })
    return this.queue.add({
      target, jid, alias, phone, originalJid, text, at,
      condition: { type: 'no_reply', createdAt, confirmedAt: createdAt, people: watched.people, chats },
    })
  }

  requireLink() {
    const problem = linkProblem(this.link())
    if (problem) throw new ConditionError('not_covered', `No programé nada: ahora no puedo saber si ya te escribieron (${waitReasonText(problem)}). Probá de nuevo en un rato.`)
  }

  async watchDirect({ jid, originalJid, target, from, self }) {
    if (from.length) throw new ConditionError('people_need_group', '--if-no-reply-from es para grupos; en un chat directo usá --if-no-reply.')
    if (!PERSON_JID.test(jid)) throw new ConditionError('unsupported_chat', 'La condición sólo se puede usar en chats directos y grupos.')
    const base = [jid, originalJid].filter((value) => PERSON_JID.test(value || ''))
    const jids = mergeJids(base, ...await Promise.all(base.map((value) => this.aliasesOf(value))))
    if (jids.some((value) => self.includes(value))) throw new ConditionError('own_chat', 'La condición no tiene sentido en tu propio chat: nadie más puede escribir ahí.')
    return { people: [{ label: target, jids }], chats: [{ kind: 'direct', label: target, person: 0, jids }] }
  }

  async watchGroup({ jid, from, self }) {
    if (!from.length) throw new ConditionError('group_needs_people', 'En un grupo hay que nombrar a la persona: --if-no-reply-from <contacto>.')
    const group = await this.groupOf(jid)
    if (!group) throw new ConditionError('unknown_group', 'No encontré ese grupo en WhatsApp.')
    // Only the named people are looked up: resolving an alias can be a request
    // to WhatsApp, and a group can have hundreds of participants.
    const participants = (group.participants || []).map((participant) => mergeJids([participant.id, participant.phoneNumber, participant.lid]))
    const people = []
    for (const { jid: personJid, label } of from) {
      const jids = mergeJids([personJid], await this.aliasesOf(personJid))
      if (jids.some((value) => self.includes(value))) throw new ConditionError('own_person', 'La condición tiene que nombrar a otra persona, no a vos.')
      const participant = participants.find((known) => known.some((value) => jids.includes(value)))
      if (!participant) throw new ConditionError('not_a_participant', `${label} no está en el grupo ${group.subject || jid}.`)
      const all = mergeJids(jids, participant)
      if (!people.some((person) => person.jids.some((value) => all.includes(value)))) people.push({ label, jids: all })
    }
    return {
      people,
      chats: [
        { kind: 'group', label: group.subject || jid, person: null, jids: [jid] },
        ...people.map((person, index) => ({ kind: 'direct', label: person.label, person: index, jids: person.jids })),
      ],
    }
  }

  evaluate(condition, jid = null) {
    return evaluateCondition(condition, { ...this.mirror(), link: this.link(), isScheduledSend: this.isScheduledSend, jid })
  }

  // One pass over the pending entries: cancels the answered ones (returned, to
  // be alerted) and remembers which are free to go out on this tick.
  async review() {
    this.ready.clear()
    const canceled = []
    for (const entry of await this.queue.list()) {
      if (entry.status !== 'scheduled') continue
      try {
        // Without a connection no alias can be learned and nothing goes out.
        const condition = this.link().connected ? await refreshIdentities(entry.condition, this.aliasesOf) : entry.condition
        const verdict = this.evaluate(condition)
        if (verdict.state === 'replied') canceled.push(await this.queue.cancelAnswered(entry.id, verdict.reason))
        else if (verdict.state === 'waiting') await this.queue.keepWaiting(entry.id, verdict.reason)
        else {
          await this.queue.confirmCoverage(entry.id, verdict.coveredThrough)
          this.ready.set(entry.id, condition)
        }
      } catch (error) {
        this.logger.error({ err: error, scheduledMessageId: entry.id }, 'Could not check a conditional scheduled message; it was not sent')
      }
    }
    // Without a reason it was canceled by hand while this pass was running.
    return canceled.filter((entry) => entry.status === 'canceled' && entry.cancelReason)
  }

  // Options for dispatchScheduledMessages.
  gate() {
    return {
      accept: (entry) => this.ready.has(entry.id),
      resolveRecipient: async (entry) => {
        const jid = await this.resolveJid(entry)
        // Resolving can teach the bridge a new identity of the same person.
        this.ready.set(entry.id, await refreshIdentities(this.ready.get(entry.id), this.aliasesOf))
        return jid
      },
      // Last look, synchronous: nothing can arrive between this and the send.
      confirm: (entry, jid) => {
        const verdict = this.evaluate(this.ready.get(entry.id), jid)
        this.ready.delete(entry.id)
        return verdict
      },
    }
  }
}
