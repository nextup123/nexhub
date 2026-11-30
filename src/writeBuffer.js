'use strict';

/**
 * Group commit for busy collections (project events since 1.14).
 *
 * Many people writing at once (engineers on site posting updates and photos, a department of ten being
 * notified) would otherwise mean one MongoDB round trip per document. Instead, writes that arrive within
 * a few milliseconds of each other are sent together:
 *
 *   inserts  createInserter(coll)  → add(docs) collects new documents and sends them in one insertMany.
 *   counters createToucher(coll)   → touch(id, { inc, set }) merges counter bumps and "last activity"
 *                                    fields per document and sends them in one bulkWrite.
 *
 * Each caller's promise resolves only after its own write is stored, so an answer never claims something
 * that is not in the database yet, and a read right after a write sees it. Nothing waits more than
 * `waitMs` (default 15 ms); a full batch (`max`) goes at once. If a batch fails, every caller in it gets
 * the error, as they would have without batching.
 */

function createInserter(coll, { max = 200, waitMs = 15 } = {}) {
  let queue = [];
  let timer = null;
  let flushing = Promise.resolve();
  const stats = { batches: 0, docs: 0 };

  function flush() {
    clearTimeout(timer); timer = null;
    const batch = queue; queue = [];
    if (!batch.length) return flushing;
    const docs = batch.flatMap((b) => b.docs);
    stats.batches += 1; stats.docs += docs.length;
    flushing = flushing.then(() => coll.insertMany(docs, { ordered: false }))
      .then(() => batch.forEach((b) => b.resolve()), (err) => batch.forEach((b) => b.reject(err)));
    return flushing;
  }

  return {
    /** Stores these documents (with others arriving at the same moment). Resolves once they are written. */
    add(docs) {
      const list = [].concat(docs).filter(Boolean);
      if (!list.length) return Promise.resolve();
      return new Promise((resolve, reject) => {
        queue.push({ docs: list, resolve, reject });
        if (queue.reduce((n, b) => n + b.docs.length, 0) >= max) flush();
        else if (!timer) timer = setTimeout(flush, waitMs);
      });
    },
    flush,
    stats,
  };
}

function createToucher(coll, { max = 200, waitMs = 15 } = {}) {
  let pending = new Map(); // _id → { inc, set, waiters }
  let timer = null;
  let flushing = Promise.resolve();
  const stats = { batches: 0, updates: 0, merged: 0 };

  function flush() {
    clearTimeout(timer); timer = null;
    const batch = pending; pending = new Map();
    if (!batch.size) return flushing;
    const ops = [...batch.entries()].map(([_id, p]) => {
      const update = {};
      if (Object.keys(p.inc).length) update.$inc = p.inc;
      if (Object.keys(p.set).length) update.$set = p.set;
      return { updateOne: { filter: { _id }, update } };
    });
    stats.batches += 1; stats.updates += ops.length;
    const waiters = [...batch.values()].flatMap((p) => p.waiters);
    flushing = flushing.then(() => coll.bulkWrite(ops, { ordered: false }))
      .then(() => waiters.forEach((w) => w.resolve()), (err) => waiters.forEach((w) => w.reject(err)));
    return flushing;
  }

  return {
    /** Adds to counters and sets fields on one document; bumps for the same document in one batch are merged. */
    touch(_id, { inc = {}, set = {} } = {}) {
      return new Promise((resolve, reject) => {
        let p = pending.get(_id);
        if (p) stats.merged += 1;
        else { p = { inc: {}, set: {}, waiters: [] }; pending.set(_id, p); }
        for (const [k, v] of Object.entries(inc)) p.inc[k] = (p.inc[k] || 0) + v;
        Object.assign(p.set, set); // the latest value wins (later writes arrive later)
        p.waiters.push({ resolve, reject });
        if (pending.size >= max) flush();
        else if (!timer) timer = setTimeout(flush, waitMs);
      });
    },
    flush,
    stats,
  };
}

module.exports = { createInserter, createToucher };
