class MemoryRepository {
  constructor() {
    this.applications = new Map();
  }

  insert(application) {
    this.applications.set(application.id, application);
    return application;
  }

  findById(id) {
    return this.applications.get(id) || null;
  }
}

module.exports = MemoryRepository;
