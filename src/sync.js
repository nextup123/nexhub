'use strict';

/**
 * Change counters for the phone app's saved data (since 1.16).
 *
 * The app keeps what it has loaded on the phone and opens straight from it. To know whether anything
 * is new it asks GET /api/v1/sync, which answers three small numbers: one per area of the hub
 *   main   : everything else (people, projects, clients, robots, attendance, leave, assets…)
 *   robot  : bug reports, releases, machines
 *   events : tickets, their tasks, timelines and photos, and each person's notifications
 * Every change made through the API (the same ones that tell open dashboards to reload) adds one to
 * its area. Same numbers as last time: nothing changed, nothing is downloaded. A higher number: the
 * app checks the pages of that area again, and the hub sends a page only if it really differs
 * (ETag / 304 Not Modified, which Express already does for every answer).
 *
 * The numbers live in MongoDB (collection sync_state), so a restart or a sleeping Render instance
 * does not make every phone load everything again. `epoch` changes only if that record is lost:
 * the app then checks everything once.
 */

const crypto = require('crypto');

const AREAS = ['main', 'robot', 'events'];

function createSync({ db, log = console }) {
  const coll = db.collection('sync_state');
  const state = { epoch: '', main: 0, robot: 0, events: 0, loaded: false };

  async function load() {
    try {
      let doc = await coll.findOne({ _id: 'versions' });
      if (!doc) {
        doc = { _id: 'versions', epoch: crypto.randomBytes(6).toString('hex'), main: 1, robot: 1, events: 1, createdAt: new Date() };
        await coll.updateOne({ _id: 'versions' }, { $setOnInsert: doc }, { upsert: true });
        doc = (await coll.findOne({ _id: 'versions' })) || doc;
      }
      state.epoch = doc.epoch;
      AREAS.forEach((a) => { state[a] = Math.max(state[a], Number(doc[a]) || 0); });
      state.loaded = true;
    } catch (err) {
      // Without the record the counters still work for this run; a new epoch makes phones check everything.
      if (!state.epoch) state.epoch = `tmp-${crypto.randomBytes(6).toString('hex')}`;
      log.warn(`[sync] could not read the change counters: ${err.message}`);
    }
  }

  /** A change in this area: counted at once in memory, and saved without delaying the answer. */
  function bump(area) {
    if (!AREAS.includes(area)) area = 'main';
    state[area] += 1;
    coll.updateOne({ _id: 'versions' }, { $inc: { [area]: 1 }, $set: { updatedAt: new Date() } }).catch((err) => log.warn(`[sync] ${err.message}`));
  }

  const snapshot = () => ({ epoch: state.epoch, areas: { main: state.main, robot: state.robot, events: state.events } });

  return { load, bump, snapshot, AREAS };
}

module.exports = { createSync, AREAS };
