const crypto = require("node:crypto");
const os = require("node:os");
const path = require("node:path");
const MemoryRepository = require("./memory-repository");
const PrivateFileStore = require("./private-file-store");
const { createApp } = require("./app");

const port = Number(process.env.PORT) || 4320;
const userId = process.env.DEMO_USER_ID;
const sessionToken = process.env.DEMO_SESSION_TOKEN;
if (!userId || !sessionToken || Buffer.byteLength(sessionToken, "utf8") < 32) {
  throw new Error("Set DEMO_USER_ID and a random DEMO_SESSION_TOKEN of at least 32 bytes");
}

function sessionResolver(candidateToken) {
  const expected = Buffer.from(sessionToken);
  const candidate = Buffer.from(candidateToken);
  if (candidate.length !== expected.length || !crypto.timingSafeEqual(candidate, expected)) {
    return null;
  }
  return { userId };
}

const uploadDirectory = process.env.JOB_UPLOAD_DIR ||
  path.join(os.homedir(), ".job-application-tracker", "private-uploads");
const app = createApp({
  repository: new MemoryRepository(),
  fileStore: new PrivateFileStore(uploadDirectory),
  sessionResolver,
});

app.listen(port, "127.0.0.1", () => {
  console.log(`Job application tracker listening at http://127.0.0.1:${port}`);
});
