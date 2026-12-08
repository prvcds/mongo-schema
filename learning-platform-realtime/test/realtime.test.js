const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const jwt = require("jsonwebtoken");
const WebSocket = require("ws");
const { afterEach, beforeEach, test } = require("node:test");
const { createProgressClient } = require("../src/progress-client");
const {
  TOKEN_AUDIENCE,
  TOKEN_ISSUER,
  createRealtimeServer,
} = require("../src/realtime-server");

const ORIGIN = "http://localhost:4311";
const COURSE_ID = "course-web-basics";
const JWT_SECRET = crypto.randomBytes(32).toString("base64");
const users = new Map([
  ["student-1", { id: "student-1", role: "student", active: true }],
  ["student-2", { id: "student-2", role: "student", active: true }],
  ["instructor-1", { id: "instructor-1", role: "instructor", active: true }],
]);
const courses = new Map([
  [COURSE_ID, {
    id: COURSE_ID,
    studentIds: ["student-1"],
    instructorIds: ["instructor-1"],
  }],
  ["course-other", {
    id: "course-other",
    studentIds: ["student-2"],
    instructorIds: [],
  }],
]);

function tokenFor(userId, expiresIn = "5m") {
  return jwt.sign(
    { sub: userId },
    JWT_SECRET,
    {
      algorithm: "HS256",
      audience: TOKEN_AUDIENCE,
      expiresIn,
      issuer: TOKEN_ISSUER,
    },
  );
}

class Peer {
  constructor(socket) {
    this.socket = socket;
    this.messages = [];
    this.waiters = [];
    socket.on("message", (raw) => {
      const message = JSON.parse(raw.toString());
      const waiterIndex = this.waiters.findIndex((waiter) => waiter.predicate(message));
      if (waiterIndex >= 0) {
        const [waiter] = this.waiters.splice(waiterIndex, 1);
        clearTimeout(waiter.timer);
        waiter.resolve(message);
      } else {
        this.messages.push(message);
      }
    });
  }

  waitFor(predicate, timeoutMs = 1500) {
    const messageIndex = this.messages.findIndex(predicate);
    if (messageIndex >= 0) return Promise.resolve(this.messages.splice(messageIndex, 1)[0]);
    return new Promise((resolve, reject) => {
      const waiter = {
        predicate,
        resolve,
        timer: setTimeout(() => {
          this.waiters = this.waiters.filter((item) => item !== waiter);
          reject(new Error("Timed out waiting for WebSocket message"));
        }, timeoutMs),
      };
      this.waiters.push(waiter);
    });
  }

  send(message) {
    this.socket.send(JSON.stringify(message));
  }

  async close() {
    if (this.socket.readyState === WebSocket.CLOSED) return;
    const closed = new Promise((resolve) => this.socket.once("close", resolve));
    this.socket.close(1000, "test close");
    await closed;
  }

  waitForClose() {
    if (this.socket.readyState === WebSocket.CLOSED) return Promise.resolve(null);
    return new Promise((resolve) => this.socket.once("close", (code, reason) => {
      resolve({ code, reason: reason.toString() });
    }));
  }
}

let realtime;
let wsUrl;
let apiUrl;
let peers;

async function connectPeer(userId, { token = tokenFor(userId), origin = ORIGIN } = {}) {
  const socket = new WebSocket(wsUrl, { origin });
  const peer = new Peer(socket);
  peers.push(peer);
  await new Promise((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });
  peer.send({ type: "auth", token });
  const auth = await peer.waitFor((message) => message.type === "auth.ok" || message.type === "error");
  return { peer, auth };
}

async function subscribe(peer, courseId = COURSE_ID, afterSequence = 0) {
  peer.send({ type: "subscribe", courseId, afterSequence });
  return peer.waitFor((message) =>
    message.type === "course.progress.subscribed" ||
    (message.type === "error" && message.code === "COURSE_ACCESS_DENIED"));
}

function publish(eventId, studentId, progressPercent, progressVersion, courseId = COURSE_ID) {
  return realtime.publishProgress({
    eventId,
    courseId,
    studentId,
    progressPercent,
    progressVersion,
    updatedAt: new Date().toISOString(),
  });
}

beforeEach(async () => {
  realtime = createRealtimeServer({
    jwtSecret: JWT_SECRET,
    users,
    courses,
    allowedOrigin: ORIGIN,
    maxReplayEvents: 2,
    authTimeoutMs: 200,
    logger: { warn() {} },
  });
  await new Promise((resolve) => realtime.httpServer.listen(0, "127.0.0.1", resolve));
  const { port } = realtime.httpServer.address();
  wsUrl = `ws://127.0.0.1:${port}/realtime`;
  apiUrl = `http://127.0.0.1:${port}`;
  peers = [];
});

afterEach(async () => {
  for (const peer of peers) await peer.close();
  await realtime.close();
});

test("authenticated student receives own course progress but cannot subscribe to another course", async () => {
  const { peer, auth } = await connectPeer("student-1");
  assert.deepEqual(auth, { type: "auth.ok", userId: "student-1", role: "student" });
  await subscribe(peer);

  const publication = publish("event-1", "student-1", 25, 1);
  assert.equal(publication.accepted, true);
  const event = await peer.waitFor((message) => message.type === "course.progress.updated");
  assert.equal(event.eventId, "event-1");
  assert.equal(event.progressPercent, 25);

  peer.send({ type: "subscribe", courseId: "course-other", afterSequence: event.sequence });
  const denied = await peer.waitFor((message) => message.code === "COURSE_ACCESS_DENIED");
  assert.equal(denied.type, "error");
});

test("expired JWT and untrusted WebSocket origins are rejected", async () => {
  const expired = await connectPeer("student-1", { token: tokenFor("student-1", -1) });
  assert.equal(expired.auth.code, "INVALID_TOKEN");
  const expiredClose = await expired.peer.waitForClose();
  assert.equal(expiredClose.code, 4401);

  const badOriginSocket = new WebSocket(wsUrl, { origin: "http://evil.example" });
  const error = await new Promise((resolve) => badOriginSocket.once("error", resolve));
  assert.match(error.message, /Unexpected server response: 403/);
  badOriginSocket.terminate();
});

test("unauthenticated sockets are closed after the short auth deadline", async () => {
  const socket = new WebSocket(wsUrl, { origin: ORIGIN });
  const peer = new Peer(socket);
  peers.push(peer);
  await new Promise((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });

  const error = await peer.waitFor((message) => message.type === "error");
  assert.equal(error.code, "AUTH_TIMEOUT");
  const closed = await peer.waitForClose();
  assert.equal(closed.code, 4401);
});

test("duplicate event IDs and stale progress versions do not broadcast", async () => {
  const { peer } = await connectPeer("student-1");
  await subscribe(peer);

  const first = publish("stable-event", "student-1", 40, 4);
  const delivered = await peer.waitFor((message) => message.type === "course.progress.updated");
  const duplicate = publish("stable-event", "student-1", 99, 99);
  const stale = publish("older-event", "student-1", 20, 3);

  assert.equal(first.accepted, true);
  assert.equal(duplicate.accepted, false);
  assert.equal(duplicate.reason, "duplicate");
  assert.equal(stale.accepted, false);
  assert.equal(stale.reason, "stale");
  assert.equal(delivered.sequence, 1);
  await assert.rejects(
    peer.waitFor((message) => message.type === "course.progress.updated", 100),
    /Timed out/,
  );
});

test("reconnect cursor replays only newer events and stale cursors request a snapshot", async () => {
  publish("event-a", "student-1", 10, 1);
  publish("event-b", "student-1", 20, 2);
  publish("event-c", "student-1", 30, 3);

  const { peer: stalePeer } = await connectPeer("student-1");
  await subscribe(stalePeer, COURSE_ID, 0);
  const reset = await stalePeer.waitFor((message) => message.type === "replay.reset");
  assert.equal(reset.latestSequence, 3);
  assert.equal(reset.reason, "cursor_too_old");

  const snapshotResponse = await fetch(`${apiUrl}/api/courses/${COURSE_ID}/progress`, {
    headers: { authorization: `Bearer ${tokenFor("student-1")}`, origin: ORIGIN },
  });
  const snapshot = await snapshotResponse.json();
  assert.equal(snapshotResponse.status, 200);
  assert.equal(snapshot.latestSequence, 3);
  assert.equal(snapshot.progress[0].progressPercent, 30);

  const nextPublication = publish("event-d", "student-1", 40, 4);
  const nextEvent = await stalePeer.waitFor((message) => message.type === "course.progress.updated");
  assert.equal(nextPublication.accepted, true);
  assert.equal(nextEvent.sequence, 4);

  const replayPeer = await connectPeer("student-1");
  await subscribe(replayPeer.peer, COURSE_ID, 2);
  const replayed = await replayPeer.peer.waitFor((message) =>
    message.type === "course.progress.updated");
  assert.equal(replayed.eventId, "event-c");
  assert.equal(replayed.sequence, 3);
});

test("client reconnects with its last cursor and does not reapply a delivered event", async () => {
  const trackedSockets = [];
  class TrackingWebSocket extends WebSocket {
    constructor(url) {
      super(url, { origin: ORIGIN });
      trackedSockets.push(this);
    }
  }
  const received = [];
  const statuses = [];
  const client = createProgressClient({
    url: wsUrl,
    getToken: async () => tokenFor("student-1"),
    WebSocketImpl: TrackingWebSocket,
    onEvent: (event) => received.push(event),
    onStatus: (status) => statuses.push(status),
    random: () => 0.5,
    minReconnectDelayMs: 20,
    maxReconnectDelayMs: 40,
  });
  client.subscribe(COURSE_ID);

  try {
    const first = publish("client-event-1", "student-1", 10, 1);
    assert.equal(first.accepted, true);
    for (let attempt = 0; attempt < 30 && received.length < 1; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(received.length, 1);
    assert.equal(client.getLastSequence(COURSE_ID), 1);

    trackedSockets[0].close(1012, "simulate connection loss");
    for (let attempt = 0; attempt < 50 && trackedSockets.length < 2; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(trackedSockets.length >= 2);
    for (let attempt = 0; attempt < 50 && !statuses.includes("connected", 1); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }

    const second = publish("client-event-2", "student-1", 20, 2);
    assert.equal(second.accepted, true);
    for (let attempt = 0; attempt < 30 && received.length < 2; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.deepEqual(received.map((event) => event.eventId), ["client-event-1", "client-event-2"]);
    assert.equal(client.getLastSequence(COURSE_ID), 2);
  } finally {
    client.close();
  }
});
