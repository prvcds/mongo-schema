const http = require("node:http");
const jwt = require("jsonwebtoken");
const { WebSocket, WebSocketServer } = require("ws");

const TOKEN_ISSUER = "learning-platform-demo";
const TOKEN_AUDIENCE = "learning-platform-api";
const MAX_MESSAGE_BYTES = 8 * 1024;
const AUTH_TIMEOUT_MS = 3000;
const MAX_REPLAY_EVENTS = 100;

function send(socket, message) {
  if (socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(message));
  }
}

function createRealtimeServer({
  jwtSecret,
  users,
  courses,
  allowedOrigin = "http://localhost:4311",
  maxReplayEvents = MAX_REPLAY_EVENTS,
  authTimeoutMs = AUTH_TIMEOUT_MS,
  logger = console,
}) {
  if (typeof jwtSecret !== "string" || Buffer.byteLength(jwtSecret, "utf8") < 32) {
    throw new TypeError("JWT secret must be at least 32 bytes");
  }
  if (!users || !courses) {
    throw new TypeError("User and course maps are required");
  }
  if (!Number.isSafeInteger(maxReplayEvents) || maxReplayEvents < 1) {
    throw new TypeError("maxReplayEvents must be a positive integer");
  }

  const progressByCourse = new Map();
  const progressVersions = new Map();
  const eventsByCourse = new Map();
  const latestSequenceByCourse = new Map();
  const eventById = new Map();
  const subscribersByCourse = new Map();
  const websocketServer = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES });

  const httpServer = http.createServer((req, res) => {
    const origin = req.headers.origin;
    if (origin && origin === allowedOrigin) {
      res.setHeader("Access-Control-Allow-Origin", allowedOrigin);
      res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
      res.setHeader("Vary", "Origin");
    }

    if (req.method === "OPTIONS" && req.url?.startsWith("/api/")) {
      if (origin && origin !== allowedOrigin) {
        res.writeHead(403);
        return res.end();
      }
      res.writeHead(204);
      return res.end();
    }

    if (req.method === "GET" && req.url === "/health") {
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      });
      return res.end(JSON.stringify({ status: "ok", realtime: "ready" }));
    }

    const snapshotRoute = /^\/api\/courses\/([a-zA-Z0-9_-]+)\/progress$/.exec(req.url || "");
    if (req.method === "GET" && snapshotRoute) {
      if (origin && origin !== allowedOrigin) {
        res.writeHead(403, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ error: "Origin is not allowed" }));
      }
      const tokenMatch = /^Bearer ([^\s]+)$/.exec(req.headers.authorization || "");
      let claims;
      try {
        if (!tokenMatch) throw new Error("Missing token");
        claims = jwt.verify(tokenMatch[1], jwtSecret, {
          algorithms: ["HS256"],
          audience: TOKEN_AUDIENCE,
          issuer: TOKEN_ISSUER,
        });
      } catch {
        res.writeHead(401, {
          "Content-Type": "application/json",
          "Cache-Control": "private, no-store",
        });
        return res.end(JSON.stringify({ error: "Authentication required" }));
      }

      const user = users.get(claims.sub);
      const courseId = snapshotRoute[1];
      const course = courses.get(courseId);
      if (!user || !user.active) {
        res.writeHead(401, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ error: "Account is unavailable" }));
      }
      if (!course || !isCourseMember(user, course)) {
        res.writeHead(403, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ error: "Course access denied" }));
      }

      const progress = progressByCourse.get(courseId) || new Map();
      const visibleProgress = user.role === "student"
        ? [progress.get(user.id)].filter(Boolean)
        : [...progress.values()];
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Cache-Control": "private, no-store",
      });
      return res.end(JSON.stringify({
        courseId,
        latestSequence: latestSequenceByCourse.get(courseId) || 0,
        progress: visibleProgress,
      }));
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ error: "Not found" }));
  });

  httpServer.on("upgrade", (req, socket, head) => {
    const origin = req.headers.origin;
    if (req.url !== "/realtime" || origin !== allowedOrigin) {
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    websocketServer.handleUpgrade(req, socket, head, (websocket) => {
      websocketServer.emit("connection", websocket, req);
    });
  });

  function isCourseMember(user, course) {
    if (user.role === "student") return course.studentIds.includes(user.id);
    if (user.role === "instructor") return course.instructorIds.includes(user.id);
    return false;
  }

  function canReceive(user, event) {
    if (user.role === "student") return user.id === event.studentId;
    return user.role === "instructor";
  }

  function unsubscribe(connection, courseId) {
    const subscribers = subscribersByCourse.get(courseId);
    if (subscribers) {
      subscribers.delete(connection);
      if (subscribers.size === 0) subscribersByCourse.delete(courseId);
    }
    connection.subscriptions.delete(courseId);
  }

  function deliver(connection, socket, event) {
    const subscription = connection.subscriptions.get(event.courseId);
    if (!subscription || !canReceive(connection.user, event)) return;
    if (event.sequence <= subscription.lastSequence) return;
    subscription.lastSequence = event.sequence;
    send(socket, event);
  }

  function subscribe(connection, socket, message) {
    const { courseId, afterSequence } = message;
    if (
      typeof courseId !== "string" ||
      !Number.isSafeInteger(afterSequence) ||
      afterSequence < 0
    ) {
      send(socket, { type: "error", code: "INVALID_SUBSCRIPTION", message: "Provide courseId and non-negative afterSequence" });
      return;
    }

    const course = courses.get(courseId);
    if (!course || !isCourseMember(connection.user, course)) {
      send(socket, { type: "error", code: "COURSE_ACCESS_DENIED", message: "Course access denied" });
      return;
    }

    unsubscribe(connection, courseId);
    const subscription = { lastSequence: afterSequence };
    connection.subscriptions.set(courseId, subscription);
    if (!subscribersByCourse.has(courseId)) subscribersByCourse.set(courseId, new Set());
    subscribersByCourse.get(courseId).add(connection);

    const eventLog = eventsByCourse.get(courseId) || [];
    const latestSequence = latestSequenceByCourse.get(courseId) || 0;
    const earliestSequence = eventLog[0]?.sequence || latestSequence + 1;
    send(socket, { type: "course.progress.subscribed", courseId, latestSequence });

    if (afterSequence < earliestSequence - 1 || afterSequence > latestSequence) {
      subscription.lastSequence = latestSequence;
      send(socket, {
        type: "replay.reset",
        courseId,
        latestSequence,
        reason: afterSequence > latestSequence ? "cursor_ahead" : "cursor_too_old",
      });
      return;
    }

    for (const event of eventLog) {
      if (event.sequence > afterSequence) deliver(connection, socket, event);
    }
  }

  function publishProgress({
    eventId,
    courseId,
    studentId,
    progressPercent,
    progressVersion,
    updatedAt = new Date().toISOString(),
  }) {
    if (
      typeof eventId !== "string" ||
      eventId.length < 1 ||
      eventId.length > 128 ||
      typeof courseId !== "string" ||
      typeof studentId !== "string" ||
      !Number.isFinite(progressPercent) ||
      progressPercent < 0 ||
      progressPercent > 100 ||
      !Number.isSafeInteger(progressVersion) ||
      progressVersion < 1
    ) {
      throw new TypeError("Invalid course progress event");
    }
    const course = courses.get(courseId);
    if (!course || !course.studentIds.includes(studentId)) {
      throw new TypeError("Progress event student is not enrolled in the course");
    }

    const idempotencyKey = `${courseId}:${eventId}`;
    if (eventById.has(idempotencyKey)) {
      return { accepted: false, reason: "duplicate", event: eventById.get(idempotencyKey) };
    }
    const versionKey = `${courseId}:${studentId}`;
    const currentVersion = progressVersions.get(versionKey) || 0;
    if (progressVersion <= currentVersion) {
      return { accepted: false, reason: "stale", event: null };
    }

    const sequence = (latestSequenceByCourse.get(courseId) || 0) + 1;
    const event = {
      type: "course.progress.updated",
      eventId,
      courseId,
      studentId,
      progressPercent,
      progressVersion,
      sequence,
      updatedAt,
    };
    progressVersions.set(versionKey, progressVersion);
    latestSequenceByCourse.set(courseId, sequence);
    progressByCourse.set(courseId, progressByCourse.get(courseId) || new Map());
    progressByCourse.get(courseId).set(studentId, {
      studentId,
      progressPercent,
      progressVersion,
      updatedAt,
    });
    eventById.set(idempotencyKey, event);

    const eventLog = eventsByCourse.get(courseId) || [];
    eventLog.push(event);
    if (eventLog.length > maxReplayEvents) {
      const removedEvents = eventLog.splice(0, eventLog.length - maxReplayEvents);
      for (const removedEvent of removedEvents) {
        eventById.delete(`${courseId}:${removedEvent.eventId}`);
      }
    }
    eventsByCourse.set(courseId, eventLog);

    for (const connection of subscribersByCourse.get(courseId) || []) {
      deliver(connection, connection.socket, event);
    }
    return { accepted: true, reason: null, event };
  }

  websocketServer.on("connection", (socket) => {
    const connection = {
      socket,
      user: null,
      subscriptions: new Map(),
      authTimer: null,
      expiryTimer: null,
    };

    connection.authTimer = setTimeout(() => {
      send(socket, { type: "error", code: "AUTH_TIMEOUT", message: "Authenticate promptly" });
      socket.close(4401, "Authentication timeout");
    }, authTimeoutMs);

    socket.on("message", (rawMessage) => {
      let message;
      try {
        message = JSON.parse(rawMessage.toString());
      } catch {
        send(socket, { type: "error", code: "INVALID_JSON", message: "Send a JSON message" });
        return;
      }
      if (!message || typeof message !== "object" || Array.isArray(message)) {
        send(socket, { type: "error", code: "INVALID_MESSAGE", message: "Invalid message shape" });
        return;
      }

      if (!connection.user) {
        if (message.type !== "auth" || typeof message.token !== "string") {
          send(socket, { type: "error", code: "AUTH_REQUIRED", message: "Authenticate first" });
          socket.close(4401, "Authentication required");
          return;
        }

        let claims;
        try {
          claims = jwt.verify(message.token, jwtSecret, {
            algorithms: ["HS256"],
            audience: TOKEN_AUDIENCE,
            issuer: TOKEN_ISSUER,
          });
          if (!Number.isSafeInteger(claims.exp) || claims.exp * 1000 <= Date.now()) {
            throw new Error("Token expiry is required");
          }
        } catch {
          send(socket, { type: "error", code: "INVALID_TOKEN", message: "Token is invalid or expired" });
          socket.close(4401, "Invalid token");
          return;
        }

        const user = users.get(claims.sub);
        if (!user || !user.active) {
          send(socket, { type: "error", code: "ACCOUNT_UNAVAILABLE", message: "Account is unavailable" });
          socket.close(4401, "Account unavailable");
          return;
        }
        connection.user = user;
        clearTimeout(connection.authTimer);
        const remainingMs = claims.exp ? Math.max(0, claims.exp * 1000 - Date.now()) : 0;
        connection.expiryTimer = setTimeout(() => {
          send(socket, { type: "auth.expiring", message: "Reconnect with a refreshed session" });
          socket.close(4401, "Session expired");
        }, remainingMs);
        send(socket, { type: "auth.ok", userId: user.id, role: user.role });
        return;
      }

      if (message.type === "subscribe") {
        subscribe(connection, socket, message);
        return;
      }
      if (message.type === "unsubscribe" && typeof message.courseId === "string") {
        unsubscribe(connection, message.courseId);
        send(socket, { type: "course.progress.unsubscribed", courseId: message.courseId });
        return;
      }
      send(socket, { type: "error", code: "UNKNOWN_MESSAGE", message: "Unsupported event type" });
    });

    socket.on("error", (error) => {
      logger.warn(JSON.stringify({ event: "websocket.error", errorName: error.name }));
    });
    socket.on("close", () => {
      clearTimeout(connection.authTimer);
      clearTimeout(connection.expiryTimer);
      for (const courseId of connection.subscriptions.keys()) {
        unsubscribe(connection, courseId);
      }
    });
  });

  return {
    httpServer,
    publishProgress,
    async close() {
      for (const socket of websocketServer.clients) socket.terminate();
      await new Promise((resolve) => websocketServer.close(resolve));
      if (httpServer.listening) {
        await new Promise((resolve, reject) => {
          httpServer.close((error) => error ? reject(error) : resolve());
        });
      }
    },
  };
}

module.exports = {
  MAX_REPLAY_EVENTS,
  TOKEN_AUDIENCE,
  TOKEN_ISSUER,
  createRealtimeServer,
};
