const crypto = require("node:crypto");
const express = require("express");
const multer = require("multer");
const { createApplication, RuleViolation } = require("./domain");

const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;
const ALLOWED_DOCUMENT_TYPES = new Set(["resume", "cover-letter"]);

function createApp({
  repository,
  fileStore,
  sessionResolver,
  clock = () => new Date(),
}) {
  if (!repository) throw new TypeError("A repository is required");
  if (!fileStore) throw new TypeError("A private file store is required");
  if (typeof sessionResolver !== "function") {
    throw new TypeError("A session resolver is required");
  }

  const app = express();
  app.disable("x-powered-by");
  app.use(express.json({ limit: "10kb" }));

  function authenticate(req, res, next) {
    const match = /^Bearer ([^\s]+)$/.exec(req.get("authorization") || "");
    const principal = match ? sessionResolver(match[1]) : null;
    if (!principal || typeof principal.userId !== "string") {
      return res.status(401).json({ error: "Authentication required" });
    }
    req.principal = principal;
    return next();
  }

  function requireOwnedApplication(req, res, next) {
    const application = repository.findById(req.params.id);
    if (!application || application.ownerId !== req.principal.userId) {
      return res.status(404).json({ error: "Application not found" });
    }
    req.application = application;
    return next();
  }

  const receivePdf = multer({
    storage: multer.memoryStorage(),
    limits: {
      fileSize: MAX_UPLOAD_BYTES,
      files: 1,
      fields: 2,
      parts: 3,
      fieldSize: 64,
    },
    fileFilter(req, file, callback) {
      if (file.mimetype !== "application/pdf") {
        const error = new Error("Only PDF documents are accepted");
        error.statusCode = 415;
        return callback(error);
      }
      return callback(null, true);
    },
  }).single("file");

  app.post("/api/applications", authenticate, (req, res, next) => {
    try {
      const application = createApplication(req.body || {}, { now: clock() });
      const saved = repository.insert({
        id: crypto.randomUUID(),
        ownerId: req.principal.userId,
        ...application,
      });
      const { ownerId, ...publicApplication } = saved;
      return res.status(201).json({ application: publicApplication });
    } catch (error) {
      return next(error);
    }
  });

  app.get("/api/applications/:id", authenticate, requireOwnedApplication, (req, res) => {
    const { ownerId, ...publicApplication } = req.application;
    return res.json({ application: publicApplication });
  });

  app.post(
    "/api/applications/:id/documents",
    authenticate,
    requireOwnedApplication,
    (req, res, next) => {
      receivePdf(req, res, async (uploadError) => {
        if (uploadError) return next(uploadError);
        try {
          if (!req.file) {
            return res.status(400).json({ error: "Upload one PDF in the file field" });
          }
          if (!req.file.buffer.subarray(0, 5).equals(Buffer.from("%PDF-"))) {
            return res.status(415).json({ error: "Uploaded file is not a valid PDF" });
          }

          const documentType = req.body.documentType;
          if (!ALLOWED_DOCUMENT_TYPES.has(documentType)) {
            return res.status(400).json({ error: "documentType must be resume or cover-letter" });
          }

          const storageName = await fileStore.save(req.file.buffer);
          const document = {
            id: crypto.randomUUID(),
            applicationId: req.application.id,
            ownerId: req.principal.userId,
            documentType,
            contentType: "application/pdf",
            sizeBytes: req.file.size,
            storageName,
            createdAt: clock().toISOString(),
          };
          try {
            repository.insertDocument(document);
          } catch (error) {
            await fileStore.remove(storageName);
            throw error;
          }

          return res.status(201).json({
            document: {
              id: document.id,
              applicationId: document.applicationId,
              documentType: document.documentType,
              contentType: document.contentType,
              sizeBytes: document.sizeBytes,
              createdAt: document.createdAt,
            },
          });
        } catch (error) {
          return next(error);
        }
      });
    },
  );

  app.get(
    "/api/applications/:id/documents/:documentId",
    authenticate,
    requireOwnedApplication,
    (req, res, next) => {
      const document = repository.findDocumentById(req.params.documentId);
      if (
        !document ||
        document.applicationId !== req.application.id ||
        document.ownerId !== req.principal.userId
      ) {
        return res.status(404).json({ error: "Document not found" });
      }

      let stream;
      try {
        stream = fileStore.createReadStream(document.storageName);
      } catch (error) {
        return next(error);
      }
      stream.once("error", (error) => {
        if (res.headersSent) return res.destroy(error);
        if (error.code === "ENOENT") {
          return res.status(404).json({ error: "Document not found" });
        }
        return next(error);
      });
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", 'attachment; filename="application-document.pdf"');
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Cache-Control", "private, no-store");
      return stream.pipe(res);
    },
  );

  app.use((req, res) => res.status(404).json({ error: "Route not found" }));
  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    if (error instanceof RuleViolation) {
      return res.status(400).json({ error: error.message });
    }
    if (error.type === "entity.parse.failed") {
      return res.status(400).json({ error: "Request body must be valid JSON" });
    }
    if (error.code === "LIMIT_FILE_SIZE") {
      return res.status(413).json({ error: "PDF must be 5 MB or smaller" });
    }
    if (error.code === "LIMIT_FILE_COUNT" || error.code === "LIMIT_UNEXPECTED_FILE") {
      return res.status(400).json({ error: "Upload one PDF in the file field" });
    }
    if (error.statusCode === 415) {
      return res.status(415).json({ error: error.message });
    }
    console.error(JSON.stringify({ errorName: error.name, message: error.message }));
    return res.status(500).json({ error: "Internal server error" });
  });

  return app;
}

module.exports = { MAX_UPLOAD_BYTES, createApp };
