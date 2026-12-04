'use strict';
/**
 * Sending lane (2026-12-04): the one queue every campaign sends through, so two campaigns never double the
 * sending speed of the WhatsApp number. At most `capacity` campaigns hold a sending slot at the same time
 * (Settings › Campaign Rules › Sending › campaigns at once, default 1); the others wait in order.
 *
 *   - A campaign joins the queue only when it is ready to send (not paused, inside its sending hours,
 *     daily limit left): see send-flow.js, which calls tryAcquire() right before each message.
 *   - A campaign that is paused or outside its sending hours gives its slot away (yieldTurn) and gets
 *     priority when it comes back, so a started campaign is not overtaken by a new one.
 *   - Every active campaign is listed with what it is doing (sending / queued / outside hours / daily
 *     limit / paused): GET /api/campaign-queue and the `campaign_queue_changed` socket event.
 *
 * State is in memory: after a restart the recovered campaigns join again (send-flow re-registers them).
 */
const { EventEmitter } = require('events');

const isTestEnv = () => process.env.NODE_ENV === 'test' || process.env.JEST_WORKER_ID !== undefined;

const bus = new EventEmitter();
const flows = new Map(); // key -> { key, campaignId, name, engine, state, since, resumeAt, holding, waitingSince, resumed, factor, detail }
let capacity = 1;
// The engine tests run campaigns side by side and leave some hanging on purpose: there the lane is open
// unless a test turns it on (setEnforced) to test the queue itself.
let enforce = !isTestEnv();

let emitTimer = null;
const changed = () => {
    if (emitTimer) return;
    emitTimer = setTimeout(() => { emitTimer = null; bus.emit('change', snapshot()); }, isTestEnv() ? 0 : 250);
    if (emitTimer.unref) emitTimer.unref();
};

const holders = () => [...flows.values()].filter((f) => f.holding);
/** Flows ready to send but waiting for a slot: resumed ones first, then first come first served. */
const waiters = () => [...flows.values()]
    .filter((f) => !f.holding && f.waitingSince)
    .sort((a, b) => (Number(b.resumed) - Number(a.resumed)) || (a.waitingSince - b.waitingSince));

/** Adds (or updates) a campaign in the list. info: { campaignId, name, engine } */
const register = (key, info = {}) => {
    const k = String(key);
    const f = flows.get(k) || { key: k, since: Date.now(), holding: false, waitingSince: null, resumed: !!info.resumed, state: 'starting', resumeAt: null, factor: 1, detail: null };
    Object.assign(f, info, { key: k });
    flows.set(k, f);
    changed();
    return f;
};

/** Updates what a campaign is doing (state, resumeAt, factor, detail); emits only on a real change. */
const update = (key, patch = {}) => {
    const f = flows.get(String(key));
    if (!f) return;
    let diff = false;
    for (const [k, v] of Object.entries(patch)) if (f[k] !== v) { f[k] = v; diff = true; }
    if (diff) changed();
};

/** Position in the queue (1 = next), 0 when it holds a slot or is not waiting. */
const position = (key) => {
    const i = waiters().findIndex((w) => w.key === String(key));
    return i < 0 ? 0 : i + 1;
};

/** True when this campaign may send now (it holds a slot); otherwise it waits in the queue. */
const tryAcquire = (key) => {
    const f = flows.get(String(key));
    if (!f) return true;
    if (f.holding) return true;
    if (!f.waitingSince) { f.waitingSince = Date.now(); changed(); }
    if (enforce) {
        const free = capacity - holders().length;
        if (free <= 0) return false;
        if (!waiters().slice(0, free).some((w) => w.key === f.key)) return false;
    }
    f.holding = true;
    f.waitingSince = null;
    f.resumed = true; // from now on it comes back ahead of campaigns that have not started
    changed();
    return true;
};

/** Gives the slot (and any place in the queue) away: paused or outside sending hours. */
const yieldTurn = (key) => {
    const f = flows.get(String(key));
    if (f && (f.holding || f.waitingSince)) { f.holding = false; f.waitingSince = null; changed(); }
};

/** The campaign ended (finished, cancelled, crashed): leaves the list and frees its slot. */
const release = (key) => { if (flows.delete(String(key))) changed(); };

/** Campaigns that may send at once (1–3). */
const setCapacity = (n) => {
    const c = Math.min(3, Math.max(1, parseInt(n, 10) || 1));
    if (c !== capacity) { capacity = c; changed(); }
};

const snapshot = () => ({
    capacity,
    flows: [...flows.values()]
        .map((f) => ({
            key: f.key, campaignId: f.campaignId ?? null, name: f.name || null, engine: f.engine || null,
            state: f.state, since: f.since, resumeAt: f.resumeAt || null, factor: f.factor || 1, detail: f.detail || null,
            holding: f.holding, position: f.holding ? 0 : position(f.key),
        }))
        .sort((a, b) => (Number(b.holding) - Number(a.holding)) || ((a.position || 99) - (b.position || 99)) || (a.since - b.since)),
});

const onChange = (fn) => { bus.on('change', fn); return () => bus.off('change', fn); };
/** Broadcasts every change to the dashboard. */
const attachIo = (io) => onChange((s) => io.emit('campaign_queue_changed', s));

const setEnforced = (v) => { enforce = !!v; };
const _reset = () => { flows.clear(); capacity = 1; enforce = !isTestEnv(); };

module.exports = { register, update, tryAcquire, yieldTurn, release, position, setCapacity, snapshot, onChange, attachIo, setEnforced, _reset };
