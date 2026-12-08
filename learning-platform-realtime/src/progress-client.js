function createProgressClient({
  url,
  getToken,
  WebSocketImpl = WebSocket,
  onEvent = () => {},
  onReset = () => {},
  onStatus = () => {},
  random = Math.random,
  minReconnectDelayMs = 250,
  maxReconnectDelayMs = 10_000,
}) {
  const subscriptions = new Map();
  let socket = null;
  let reconnectTimer = null;
  let reconnectAttempt = 0;
  let stopped = false;

  function connect() {
    if (stopped) return;
    onStatus("connecting");
    socket = new WebSocketImpl(url);

    socket.addEventListener("open", async () => {
      try {
        socket.send(JSON.stringify({ type: "auth", token: await getToken() }));
      } catch {
        onStatus("auth-failed");
        socket.close();
      }
    });

    socket.addEventListener("message", (messageEvent) => {
      let message;
      try {
        message = JSON.parse(messageEvent.data);
      } catch {
        onStatus("invalid-server-message");
        return;
      }

      if (message.type === "auth.ok") {
        reconnectAttempt = 0;
        onStatus("connected");
        for (const [courseId, state] of subscriptions) {
          socket.send(JSON.stringify({
            type: "subscribe",
            courseId,
            afterSequence: state.lastSequence,
          }));
        }
        return;
      }

      if (message.type === "replay.reset") {
        const state = subscriptions.get(message.courseId);
        if (!state) return;
        const previousSequence = state.lastSequence;
        state.resetPending = true;
        const resetContext = {
          courseId: message.courseId,
          latestSequence: message.latestSequence,
          reason: message.reason,
        };
        Promise.resolve(onReset(resetContext))
          .then((snapshot) => {
            if (subscriptions.get(message.courseId) !== state) return;
            const snapshotSequence = Number.isSafeInteger(snapshot?.latestSequence)
              ? snapshot.latestSequence
              : message.latestSequence;
            state.lastSequence = Math.max(state.lastSequence, message.latestSequence, snapshotSequence);
            state.seenEventIds.clear();
            state.resetPending = false;
            const pending = state.pendingEvents.splice(0).sort((a, b) => a.sequence - b.sequence);
            for (const event of pending) acceptEvent(state, event);
          })
          .catch(() => {
            if (subscriptions.get(message.courseId) !== state) return;
            state.lastSequence = previousSequence;
            state.pendingEvents = [];
            state.resetPending = false;
            onStatus("snapshot-refresh-failed");
            socket.close(1011, "Snapshot refresh failed");
          });
        return;
      }

      if (message.type === "course.progress.updated") {
        const state = subscriptions.get(message.courseId);
        if (!state) return;
        if (state.resetPending) {
          if (state.pendingEvents.length < 256) state.pendingEvents.push(message);
          return;
        }
        acceptEvent(state, message);
        return;
      }

      if (message.type === "error") onStatus(`error:${message.code}`);
    });

    socket.addEventListener("close", () => {
      if (stopped) return;
      onStatus("disconnected");
      const exponentialDelay = Math.min(
        maxReconnectDelayMs,
        minReconnectDelayMs * (2 ** reconnectAttempt),
      );
      const jitteredDelay = Math.round(exponentialDelay * (0.8 + random() * 0.4));
      reconnectAttempt += 1;
      reconnectTimer = setTimeout(connect, jitteredDelay);
    });
  }

  function acceptEvent(state, event) {
    if (event.sequence <= state.lastSequence || state.seenEventIds.has(event.eventId)) return;
    state.lastSequence = event.sequence;
    state.seenEventIds.add(event.eventId);
    if (state.seenEventIds.size > 256) {
      const oldestId = state.seenEventIds.values().next().value;
      state.seenEventIds.delete(oldestId);
    }
    onEvent(event);
  }

  connect();

  return {
    subscribe(courseId, lastSequence = 0) {
      if (!Number.isSafeInteger(lastSequence) || lastSequence < 0) {
        throw new TypeError("lastSequence must be a non-negative integer");
      }
      const existing = subscriptions.get(courseId);
      subscriptions.set(courseId, {
        lastSequence: Math.max(lastSequence, existing?.lastSequence || 0),
        seenEventIds: existing?.seenEventIds || new Set(),
        resetPending: false,
        pendingEvents: existing?.pendingEvents || [],
      });
      if (socket?.readyState === WebSocketImpl.OPEN) {
        socket.send(JSON.stringify({
          type: "subscribe",
          courseId,
          afterSequence: subscriptions.get(courseId).lastSequence,
        }));
      }
    },
    unsubscribe(courseId) {
      subscriptions.delete(courseId);
      if (socket?.readyState === WebSocketImpl.OPEN) {
        socket.send(JSON.stringify({ type: "unsubscribe", courseId }));
      }
    },
    getLastSequence(courseId) {
      return subscriptions.get(courseId)?.lastSequence || 0;
    },
    close() {
      stopped = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      socket?.close(1000, "Client closed");
    },
  };
}

module.exports = { createProgressClient };
