/**
 * Bounded async audit-export queue representing downstream workers (cold WORM
 * archive, proctoring analytics, grade notifications).
 *
 * Failures here are isolated from the primary submission path: committed
 * audit events remain in the DB outbox until the worker recovers and drains.
 */
class AuditExportQueue {
  constructor({ store, maxPending = 1000 } = {}) {
    this.store = store;
    this.maxPending = maxPending;
    this.healthy = true;
    this.queue = [];
    this.exportedEvents = [];
    this.processedEventIds = new Set();
    this.failedDeliveries = 0;
  }

  setHealthy(healthy) {
    this.healthy = Boolean(healthy);
  }

  enqueue(outboxRecord) {
    if (this.queue.length >= this.maxPending) {
      this.failedDeliveries += 1;
      return { queued: false, reason: "queue_full" };
    }
    this.queue.push({ ...outboxRecord });
    return { queued: true, depth: this.queue.length };
  }

  /**
   * Drains queued jobs or recovers any pending outbox rows after a worker outage.
   * Idempotent by eventId so duplicate deliveries never double-export an event.
   */
  async drain() {
    if (!this.healthy) {
      this.failedDeliveries += this.queue.length;
      return {
        ok: false,
        processed: 0,
        pendingOutbox: this.store.getPendingOutbox().length,
      };
    }

    // Reconcile from durable outbox so events committed during a worker outage
    // are exported in order once the worker recovers.
    const pending = this.store.getPendingOutbox();
    this.queue = [];

    let processed = 0;
    for (const record of pending) {
      if (!this.processedEventIds.has(record.eventId)) {
        this.processedEventIds.add(record.eventId);
        this.exportedEvents.push({
          eventId: record.eventId,
          attemptId: record.attemptId,
          eventType: record.eventType,
          exportedAt: new Date().toISOString(),
        });
        processed += 1;
      }
      this.store.markOutboxExported(record.eventId);
    }

    return {
      ok: true,
      processed,
      pendingOutbox: this.store.getPendingOutbox().length,
    };
  }

  status() {
    return {
      healthy: this.healthy,
      queueDepth: this.queue.length,
      exportedCount: this.exportedEvents.length,
      pendingOutbox: this.store.getPendingOutbox().length,
      failedDeliveries: this.failedDeliveries,
    };
  }
}

module.exports = {
  AuditExportQueue,
};
