// Shared UI helpers for the inventory pages: HTML escaping, toasts,
// section accent colors, the availability cache, and the lazy count pool.
import { getUnitCounts, getUserProfile } from './firestore.js?v=11';

export function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ── Toast ──
let toastTimer = null;
export function showToast(message) {
  const el = document.getElementById('toast');
  if (!el) return;
  el.textContent = message;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 2500);
}

// ── Section accent (deterministic color per section name) ──
const ACCENT_COUNT = 8;
export function sectionAccent(name) {
  let hash = 0;
  for (let i = 0; i < name.length; i++) {
    hash = (hash * 31 + name.charCodeAt(i)) >>> 0;
  }
  return `accent-${hash % ACCENT_COUNT}`;
}

// ── Teacher profile (users doc) — one fetch per session, then sessionStorage ──
const PROFILE_KEY = 'eos:profile:v1';

/**
 * The cached profile for this uid, or null if it isn't there yet. Costs zero
 * reads, so pages that only need the teacher's name/room can degrade
 * gracefully instead of spending a read.
 */
export function readProfileFromSession(uid) {
  try {
    const cached = JSON.parse(sessionStorage.getItem(PROFILE_KEY));
    if (cached && cached.uid === uid) return cached;
  } catch { /* corrupt — treat as absent */ }
  return null;
}

/**
 * The teacher's profile: cached if present, otherwise one users-doc read
 * that is then cached for the rest of the session.
 * Returns { uid, teacherName, roomNumber }.
 */
export async function loadProfile(user) {
  const cached = readProfileFromSession(user.uid);
  if (cached) return cached;

  const p = await getUserProfile(user.uid);
  const profile = {
    uid: user.uid,
    teacherName: p.displayName || user.email,
    roomNumber: p.roomNumber ?? null,
  };
  try { sessionStorage.setItem(PROFILE_KEY, JSON.stringify(profile)); } catch { /* fine */ }
  return profile;
}

// ── Soft delete ──
/**
 * False once a type has been soft-deleted (deletedAt set). A missing field
 * (doc not yet backfilled) counts as not deleted.
 */
export function isActiveType(type) {
  return type.deletedAt == null;
}

// ── equipmentTypes handoff between pages (sessionStorage) ──
// v2: entries now carry totalUnits; a v1 entry left over from before the
// upgrade is ignored and the section page falls back to a fetch.
const TYPES_KEY = 'eos:types:v2';

export function saveTypesToSession(types) {
  try {
    const slim = types.map(({ id, name, section, category, totalUnits }) =>
      ({ id, name, section, category, totalUnits }));
    sessionStorage.setItem(TYPES_KEY, JSON.stringify({ savedAt: Date.now(), types: slim }));
  } catch { /* storage unavailable — section page falls back to a fetch */ }
}

export function loadTypesFromSession() {
  try {
    const raw = JSON.parse(sessionStorage.getItem(TYPES_KEY));
    if (raw && Array.isArray(raw.types)) return raw.types;
  } catch { /* corrupt — treat as absent */ }
  return null;
}

// The old 24h localStorage cache of per-type totals is gone — totals now
// come from each type doc's totalUnits. Clear the leftover entry.
try { localStorage.removeItem('eos:typeTotals:v1'); } catch { /* fine */ }

// ── Availability cache (sessionStorage, 5 min TTL) ──
// Keeps back-and-forth navigation between pages from re-spending reads,
// while staying fresh enough for checkout decisions.
const AVAIL_KEY = 'eos:availCounts:v1';
const AVAIL_TTL_MS = 5 * 60 * 1000;

function loadAvail() {
  try {
    return JSON.parse(sessionStorage.getItem(AVAIL_KEY)) ?? {};
  } catch { return {}; }
}

function getCachedAvail(typeId) {
  const entry = loadAvail()[typeId];
  return entry && Date.now() - entry.at < AVAIL_TTL_MS ? entry.n : undefined;
}

function setCachedAvail(typeId, n) {
  try {
    const all = loadAvail();
    all[typeId] = { n, at: Date.now() };
    sessionStorage.setItem(AVAIL_KEY, JSON.stringify(all));
  } catch { /* fine — just means a re-read later */ }
}

/** Drop one type's cached availability (e.g. right after a checkout). */
export function invalidateCachedAvail(typeId) {
  try {
    const all = loadAvail();
    delete all[typeId];
    sessionStorage.setItem(AVAIL_KEY, JSON.stringify(all));
  } catch { /* fine */ }
}

// ── Counts display ──
export function countsHtml(counts) {
  if (!counts) return '<span class="counts-loading">Loading…</span>';
  if (counts.error) return '<button class="counts-retry" data-retry>Couldn’t load — retry</button>';
  const availClass = counts.available === 0
    ? 'count-available count-available--zero'
    : 'count-available';
  return `<span class="${availClass}">${counts.available} available</span>` +
         `<span class="count-total"> / ${counts.total} total</span>`;
}

/**
 * Lazy availability loader with a small concurrency pool. Totals are not
 * fetched: getTotal(typeId) supplies them from the type doc's totalUnits.
 * Only a type doc that predates the totalUnits backfill falls back to a
 * total count() query. Availability comes from the 5-minute cache or one
 * count() aggregation (1 read). onResult(typeId, counts) fires for every
 * resolution, including cache hits and errors ({ error: true }).
 * isStillNeeded(typeId) lets the page drop queued work that scrolled away.
 */
export function createCountPool({
  onResult,
  getTotal = () => undefined,
  isStillNeeded = () => true,
  concurrency = 6,
}) {
  // typeId -> { available, fetchedTotal? } | { error: true }. The total is
  // looked up on every get(), so a live totalUnits change shows on the next
  // render without re-fetching anything.
  const results = new Map();
  const inflight = new Set();
  const queue = [];
  let active = 0;

  const knownTotal = (typeId) => {
    const t = getTotal(typeId);
    return typeof t === 'number' ? t : undefined;
  };

  function get(typeId) {
    const r = results.get(typeId);
    if (!r || r.error) return r;
    return { available: r.available, total: knownTotal(typeId) ?? r.fetchedTotal };
  }

  function request(typeId) {
    if (results.has(typeId) && !results.get(typeId).error) {
      onResult(typeId, get(typeId));
      return;
    }
    if (inflight.has(typeId)) return;

    const cachedAvail = getCachedAvail(typeId);
    if (cachedAvail !== undefined && knownTotal(typeId) !== undefined) {
      results.set(typeId, { available: cachedAvail });
      onResult(typeId, get(typeId));
      return;
    }

    inflight.add(typeId);
    queue.push(typeId);
    pump();
  }

  function retry(typeId) {
    results.delete(typeId);
    request(typeId);
  }

  function pump() {
    while (active < concurrency && queue.length > 0) {
      const typeId = queue.shift();
      if (!isStillNeeded(typeId)) {
        inflight.delete(typeId);
        continue;
      }
      active++;
      fetchOne(typeId).finally(() => {
        active--;
        inflight.delete(typeId);
        pump();
      });
    }
  }

  async function fetchOne(typeId) {
    try {
      const res = await getUnitCounts(typeId, knownTotal(typeId) === undefined);
      setCachedAvail(typeId, res.available);
      results.set(typeId, { available: res.available, fetchedTotal: res.total });
    } catch (err) {
      console.warn(`Count query failed for type ${typeId}:`, err);
      results.set(typeId, { error: true });
    }
    onResult(typeId, get(typeId));
  }

  return { request, retry, get };
}
