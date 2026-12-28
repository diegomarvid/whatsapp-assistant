export const DEFAULT_RETENTION_DAYS = 7
// Kept as an alias for callers built against earlier releases.
export const RECENT_RETENTION_DAYS = DEFAULT_RETENTION_DAYS
const CONNECTION_EVENT_ORDER_TOLERANCE_SECONDS = 5

function numberOrNull(value) {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? number : null
}

// WhatsApp confirms when the offline notification queue of a connection has
// been fully delivered. After that point, a chat with no new events is
// genuinely unchanged, not merely unobserved.
export function offlineQueueDrained(sync) {
  const offlineQueueFlushedAt = numberOrNull(sync?.pendingNotificationsFlushedAt)
  const connectedAt = numberOrNull(sync?.lastConnectedAt || sync?.connectedAt)
  return Boolean(
    offlineQueueFlushedAt && connectedAt
    && offlineQueueFlushedAt >= connectedAt - CONNECTION_EVENT_ORDER_TOLERANCE_SECONDS,
  )
}

export function coverageForChat({ chat, messages, connection, sync, retentionDays = DEFAULT_RETENTION_DAYS, linkHealth = null }) {
  const latestMessageAt = messages.reduce((latest, message) => Math.max(latest, Number(message.timestamp) || 0), 0) || null
  const remoteLatestAt = numberOrNull(chat?.remoteLastTimestamp)
  const connectedAt = numberOrNull(sync?.lastConnectedAt || sync?.connectedAt)
  const lastPersistedAt = numberOrNull(sync?.lastPersistedAt)
  const lastObservedLiveAt = numberOrNull(chat?.lastObservedLiveAt)
  const lastObservedHistoryAt = numberOrNull(chat?.lastObservedHistoryAt)
  // A history-set received after this connection opened is a fresh snapshot
  // from WhatsApp, not merely inherited disk state. The remote cursor check
  // below still rejects it when the returned messages do not reach that cursor.
  const observedAfterConnection = [lastObservedLiveAt, lastObservedHistoryAt]
    .some((observedAt) => observedAt && (!connectedAt || observedAt >= connectedAt))
  // Once the offline queue is drained, requiring per-chat activity would
  // wrongly mark every quiet chat stale after each reconnect.
  const offlineQueueFlushedAt = numberOrNull(sync?.pendingNotificationsFlushedAt)
  const queueDrained = offlineQueueDrained(sync)
  const reasons = []

  if (connection !== 'open') reasons.push('bridge_not_connected')
  if (sync?.ingestionHealthy === false) reasons.push('ingestion_unhealthy')
  if (!observedAfterConnection && !queueDrained) reasons.push('chat_not_observed_after_connection')
  // Live events can arrive while WhatsApp still holds this chat's backlog in a
  // stalled offline queue (link-health.js): a live sighting proves nothing then.
  if (linkHealth?.reasons?.includes('offline_queue_not_flushed')) reasons.push('offline_queue_stalled')
  if (remoteLatestAt && (!latestMessageAt || remoteLatestAt > latestMessageAt)) reasons.push('remote_chat_ahead_of_cache')

  return {
    status: reasons.length ? (reasons.includes('remote_chat_ahead_of_cache') ? 'stale' : 'unknown') : 'fresh',
    fresh: reasons.length === 0,
    reasons,
    latestMessageAt,
    remoteLatestAt,
    connectedAt,
    lastPersistedAt,
    lastObservedLiveAt,
    lastObservedHistoryAt,
    offlineQueueFlushedAt,
    observerStartedAt: numberOrNull(sync?.observerStartedAt),
    lastDisconnectedAt: numberOrNull(sync?.lastDisconnectedAt),
    retentionDays,
  }
}
