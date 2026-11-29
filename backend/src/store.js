'use strict';
/**
 * Tiny JSON document store (data/db.json). Writes are atomic (temp file + rename),
 * and a corrupt file is moved aside instead of being silently overwritten.
 */
const fs = require('fs');
const path = require('path');

class Store {
  constructor(file, defaults) {
    this.file = file;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    let loaded = {};
    if (fs.existsSync(file)) {
      try {
        loaded = JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch (e) {
        const aside = `${file}.corrupt-${Date.now()}`;
        fs.renameSync(file, aside);
        console.error(`[store] ${file} was unreadable (${e.message}); moved to ${aside}`);
      }
    }
    const base = structuredClone(defaults);
    this.data = { ...base, ...loaded, settings: { ...base.settings, ...(loaded.settings || {}) } };
    for (const k of Object.keys(base)) if (Array.isArray(base[k]) && !Array.isArray(this.data[k])) this.data[k] = [];
    this.save();
  }

  save() {
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2));
    fs.renameSync(tmp, this.file);
  }
}

module.exports = { Store };
