const MemoryRepository = require("./memory-repository");
const createApp = require("./app");

const port = Number(process.env.PORT) || 4320;
const app = createApp({ repository: new MemoryRepository() });

app.listen(port, "127.0.0.1", () => {
  console.log(`Job application tracker listening at http://127.0.0.1:${port}`);
});
