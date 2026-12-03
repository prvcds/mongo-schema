const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");

const WEB_PORT = Number(process.env.WEB_PORT) || 4311;
const API_URL = process.env.API_URL || "http://127.0.0.1:4310";
const HTML_PATH = path.join(__dirname, "..", "public", "index.html");

const server = http.createServer((req, res) => {
  if (req.url === "/config.js") {
    res.writeHead(200, {
      "Content-Type": "application/javascript; charset=utf-8",
      "Cache-Control": "no-store",
    });
    return res.end(`window.LEARNING_API_URL = ${JSON.stringify(API_URL)};`);
  }
  if (req.url === "/" || req.url === "/index.html") {
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    });
    return fs.createReadStream(HTML_PATH).pipe(res);
  }
  res.writeHead(404);
  res.end("Not found");
});

server.listen(WEB_PORT, "127.0.0.1", () => {
  console.log(`Learning platform demo page listening at http://localhost:${WEB_PORT}`);
  console.log(`API target: ${API_URL}`);
});

server.on("error", (error) => {
  if (error.code === "EADDRINUSE") {
    console.error(`Web bind failed: port ${WEB_PORT} is already in use (EADDRINUSE).`);
  } else {
    console.error(`Web server error: ${error.message}`);
  }
  process.exitCode = 1;
});
