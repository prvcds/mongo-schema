const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { after, before, test } = require("node:test");
const MemoryRepository = require("../src/memory-repository");
const PrivateFileStore = require("../src/private-file-store");
const { MAX_UPLOAD_BYTES, createApp } = require("../src/app");

const FIXED_NOW = new Date("2026-12-04T10:00:00.000Z");
const OWNER_TOKEN = "test-session-owner";
const OTHER_TOKEN = "test-session-other";
let server;
let baseUrl;
let repository;
let fileStore;
let uploadDirectory;
let applicationId;

function authHeaders(token = OWNER_TOKEN) {
  return { authorization: `Bearer ${token}` };
}

function pdfForm({ bytes = Buffer.from("%PDF-1.7\nsynthetic resume\n%%EOF"), mime = "application/pdf", name = "../../resume.pdf", documentType = "resume" } = {}) {
  const form = new FormData();
  form.append("documentType", documentType);
  form.append("file", new Blob([bytes], { type: mime }), name);
  return form;
}

before(async () => {
  repository = new MemoryRepository();
  uploadDirectory = await fs.promises.mkdtemp(path.join(os.tmpdir(), "job-tracker-private-"));
  fileStore = new PrivateFileStore(uploadDirectory);
  server = createApp({
    repository,
    fileStore,
    sessionResolver(token) {
      if (token === OWNER_TOKEN) return { userId: "user-owner" };
      if (token === OTHER_TOKEN) return { userId: "user-other" };
      return null;
    },
    clock: () => new Date(FIXED_NOW),
  }).listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (server) {
    await new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  }
  if (uploadDirectory) await fs.promises.rm(uploadDirectory, { recursive: true, force: true });
});

test("POST /api/applications creates a normalized record with its follow-up reminder", async () => {
  const response = await fetch(`${baseUrl}/api/applications`, {
    method: "POST",
    headers: { ...authHeaders(), "content-type": "application/json" },
    body: JSON.stringify({
      company: "  Northstar Labs  ",
      jobTitle: "  Product Engineer ",
      appliedAt: "2026-12-03T15:00:00-05:00",
      followUpAt: "2026-12-08T10:00:00.000Z",
    }),
  });
  const body = await response.json();

  assert.equal(response.status, 201);
  applicationId = body.application.id;
  assert.match(body.application.id, /^[0-9a-f-]{36}$/);
  assert.deepEqual(body.application, {
    id: body.application.id,
    company: "Northstar Labs",
    jobTitle: "Product Engineer",
    stage: "applied",
    appliedAt: "2026-12-03T20:00:00.000Z",
    followUpAt: "2026-12-08T10:00:00.000Z",
    createdAt: FIXED_NOW.toISOString(),
  });
  assert.equal(repository.findById(body.application.id).ownerId, "user-owner");
  assert.equal("ownerId" in body.application, false);

  const readResponse = await fetch(`${baseUrl}/api/applications/${body.application.id}`);
  assert.equal(readResponse.status, 401);
  const ownerReadResponse = await fetch(`${baseUrl}/api/applications/${body.application.id}`, {
    headers: authHeaders(),
  });
  assert.equal(ownerReadResponse.status, 200);
  assert.deepEqual((await ownerReadResponse.json()).application, body.application);
});

test("uploads and downloads a PDF under a generated private name", async () => {
  const response = await fetch(`${baseUrl}/api/applications/${applicationId}/documents`, {
    method: "POST",
    headers: authHeaders(),
    body: pdfForm(),
  });
  const body = await response.json();
  assert.equal(response.status, 201);
  assert.equal(body.document.documentType, "resume");
  assert.equal(body.document.contentType, "application/pdf");
  assert.equal(body.document.sizeBytes, Buffer.byteLength("%PDF-1.7\nsynthetic resume\n%%EOF"));

  const document = repository.findDocumentById(body.document.id);
  assert.match(document.storageName, /^[0-9a-f-]{36}\.pdf$/);
  assert.equal(document.ownerId, "user-owner");
  assert.equal(document.storageName.includes("resume"), false);
  if (process.platform !== "win32") {
    assert.equal((await fs.promises.stat(path.join(uploadDirectory, document.storageName))).mode & 0o777, 0o600);
    assert.equal((await fs.promises.stat(uploadDirectory)).mode & 0o777, 0o700);
  }

  const download = await fetch(
    `${baseUrl}/api/applications/${applicationId}/documents/${body.document.id}`,
    { headers: authHeaders() },
  );
  assert.equal(download.status, 200);
  assert.equal(download.headers.get("content-type"), "application/pdf");
  assert.equal(download.headers.get("x-content-type-options"), "nosniff");
  assert.match(download.headers.get("content-disposition"), /attachment/);
  assert.equal(await download.text(), "%PDF-1.7\nsynthetic resume\n%%EOF");

  const otherUserDownload = await fetch(
    `${baseUrl}/api/applications/${applicationId}/documents/${body.document.id}`,
    { headers: authHeaders(OTHER_TOKEN) },
  );
  assert.equal(otherUserDownload.status, 404);
});

test("removes the stored file if metadata persistence fails", async () => {
  const originalInsertDocument = repository.insertDocument;
  repository.insertDocument = () => {
    throw new Error("simulated metadata store failure");
  };
  const beforeFiles = await fs.promises.readdir(uploadDirectory);
  try {
    const response = await fetch(`${baseUrl}/api/applications/${applicationId}/documents`, {
      method: "POST",
      headers: authHeaders(),
      body: pdfForm({ name: "private-name.pdf" }),
    });
    assert.equal(response.status, 500);
    assert.deepEqual(await fs.promises.readdir(uploadDirectory), beforeFiles);
  } finally {
    repository.insertDocument = originalInsertDocument;
  }
});

test("rejects non-PDF types, forged PDF content, oversized files, and invalid document types", async () => {
  const wrongMime = await fetch(`${baseUrl}/api/applications/${applicationId}/documents`, {
    method: "POST",
    headers: authHeaders(),
    body: pdfForm({ mime: "text/plain" }),
  });
  assert.equal(wrongMime.status, 415);

  const forged = await fetch(`${baseUrl}/api/applications/${applicationId}/documents`, {
    method: "POST",
    headers: authHeaders(),
    body: pdfForm({ bytes: Buffer.from("not actually a PDF") }),
  });
  assert.equal(forged.status, 415);

  const oversized = await fetch(`${baseUrl}/api/applications/${applicationId}/documents`, {
    method: "POST",
    headers: authHeaders(),
    body: pdfForm({ bytes: Buffer.concat([
      Buffer.from("%PDF-1.7\n"),
      Buffer.alloc(MAX_UPLOAD_BYTES),
    ]) }),
  });
  assert.equal(oversized.status, 413);

  const invalidType = await fetch(`${baseUrl}/api/applications/${applicationId}/documents`, {
    method: "POST",
    headers: authHeaders(),
    body: pdfForm({ documentType: "offer-letter" }),
  });
  assert.equal(invalidType.status, 400);
});

test("rejects upload without authentication and hides applications owned by others", async () => {
  const noAuth = await fetch(`${baseUrl}/api/applications/${applicationId}/documents`, {
    method: "POST",
    body: pdfForm(),
  });
  assert.equal(noAuth.status, 401);

  const foreignRead = await fetch(`${baseUrl}/api/applications/${applicationId}`, {
    headers: authHeaders(OTHER_TOKEN),
  });
  assert.equal(foreignRead.status, 404);
});
