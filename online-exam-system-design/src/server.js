const http = require("node:http");
const { QuestionCache } = require("./cache");
const { ExamStore } = require("./store");
const { AuditExportQueue } = require("./queue");
const { createApiHandler } = require("./app");

const PORT = Number(process.env.PORT || 3015);
const HOST = process.env.HOST || "127.0.0.1";

const store = new ExamStore();
const cache = new QuestionCache();
const auditQueue = new AuditExportQueue({ store });
const handler = createApiHandler({ store, cache, auditQueue });

const server = http.createServer(handler);
server.listen(PORT, HOST, () => {
  console.log(`Online exam system design demo listening on http://${HOST}:${PORT}`);
});
