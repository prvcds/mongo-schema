const crypto = require("node:crypto");
const express = require("express");
const { createApplication, RuleViolation } = require("./domain");

function createApp({ repository, clock = () => new Date() }) {
  if (!repository) throw new TypeError("A repository is required");

  const app = express();
  app.disable("x-powered-by");
  app.use(express.json({ limit: "10kb" }));

  app.post("/api/applications", (req, res, next) => {
    try {
      const application = createApplication(req.body || {}, { now: clock() });
      const saved = repository.insert({
        id: crypto.randomUUID(),
        ...application,
      });
      return res.status(201).json({ application: saved });
    } catch (error) {
      return next(error);
    }
  });

  app.get("/api/applications/:id", (req, res) => {
    const application = repository.findById(req.params.id);
    if (!application) return res.status(404).json({ error: "Application not found" });
    return res.json({ application });
  });

  app.use((req, res) => res.status(404).json({ error: "Route not found" }));
  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    if (error instanceof RuleViolation) {
      return res.status(400).json({ error: error.message });
    }
    if (error.type === "entity.parse.failed") {
      return res.status(400).json({ error: "Request body must be valid JSON" });
    }
    console.error(JSON.stringify({ errorName: error.name, message: error.message }));
    return res.status(500).json({ error: "Internal server error" });
  });

  return app;
}

module.exports = createApp;
