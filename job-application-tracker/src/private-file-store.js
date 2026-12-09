const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

class PrivateFileStore {
  constructor(directory) {
    if (!directory) throw new TypeError("A private upload directory is required");
    this.directory = path.resolve(directory);
  }

  async save(buffer) {
    await fs.promises.mkdir(this.directory, { recursive: true, mode: 0o700 });
    const storageName = `${crypto.randomUUID()}.pdf`;
    const destination = path.join(this.directory, storageName);
    const handle = await fs.promises.open(destination, "wx", 0o600);
    try {
      await handle.writeFile(buffer);
    } catch (error) {
      await handle.close();
      await fs.promises.unlink(destination).catch(() => {});
      throw error;
    }
    await handle.close();
    return storageName;
  }

  createReadStream(storageName) {
    if (!/^[0-9a-f-]{36}\.pdf$/.test(storageName)) {
      throw new TypeError("Invalid generated storage name");
    }
    return fs.createReadStream(path.join(this.directory, storageName));
  }

  async remove(storageName) {
    if (!/^[0-9a-f-]{36}\.pdf$/.test(storageName)) {
      throw new TypeError("Invalid generated storage name");
    }
    await fs.promises.unlink(path.join(this.directory, storageName));
  }
}

module.exports = PrivateFileStore;
