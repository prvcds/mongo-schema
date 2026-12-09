class MemoryRepository {
  constructor() {
    this.applications = new Map();
    this.documents = new Map();
  }

  insert(application) {
    this.applications.set(application.id, application);
    return application;
  }

  findById(id) {
    return this.applications.get(id) || null;
  }

  insertDocument(document) {
    this.documents.set(document.id, document);
    return document;
  }

  findDocumentById(id) {
    return this.documents.get(id) || null;
  }
}

module.exports = MemoryRepository;
