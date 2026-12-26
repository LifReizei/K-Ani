// AniPM Hybrid Revamp — v1.0.0
// Catálogo: AnimeAV1 + AniList  |  Episodios/Videos: AniPM (Settlar/Fallback/Auto)

// ============================================================
// CONSTANTES
// ============================================================
const AV1_BASE = "https://animeav1.com";
const AV1_CDN  = "https://cdn.animeav1.com";

const ANIPM_DOMAINS = [
  "anipm.pk","ani.nz","ani.vg","ani.pm","anipm.net",
  "anipm.org","anipm.xyz","anipm.live","anipm.online",
];
const SETTLAR_EMBED_HOST = "https://embed.settlar.io";
const ANILIST_URL  = "https://graphql.anilist.co";
const ANISKIP_API  = "https://api.aniskip.com/v2/skip-times";
const BROWSER_UA   = "Mozilla/5.0 (Linux; Android 11) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const LOGO_BASE64 = "data:image/png;base64, aqui pendiente";

const SEARCH_PAGES = 3, HOME_ROW_LIMIT = 6, TOP_LIMIT = 10;
const PAGE_LIMIT = 50, RESOLVE_BUDGET_MS = 20000;
const CACHE_TTL_MS = 30 * 60 * 1000, TOP_CACHE_TTL_MS = 30 * 60 * 1000;
const BASE_PROBE_TTL_MS = 10 * 60 * 1000;
const DEBUG = false;

const FETCH_DEFAULT_TIMEOUT_MS  = 10000;
const FETCH_CRITICAL_TIMEOUT_MS = 15000;
const MAX_CONCURRENT_FETCHES    = 10;
const ANILIST_TIMEOUT_MS        = 7000;
const ANILIST_BLOCK_MS          = 30000;
const ANILIST_FAIL_THRESHOLD    = 2;
const ANISKIP_TIMEOUT_MS        = 6000;

function log(...args) { if (!DEBUG) return; try { kino.log("[anipm-hybrid]", ...args); } catch (_) {} }

// ============================================================
// REQUEST LIMITER + CIRCUIT BREAKER
// ============================================================
let _activeFetches = 0;
const _fetchQueue = [];
async function _acquireFetchSlot() {
  if (_activeFetches < MAX_CONCURRENT_FETCHES) { _activeFetches++; return; }
  await new Promise((resolve) => _fetchQueue.push(resolve));
  _activeFetches++;
}
function _releaseFetchSlot() {
  _activeFetches = Math.max(0, _activeFetches - 1);
  const next = _fetchQueue.shift();
  if (next) next();
}
async function limitedFetch(url, options) {
  await _acquireFetchSlot();
  try { return await kino.fetch(url, options); }
  finally { _releaseFetchSlot(); }
}

let _anilistBlockedUntil = 0, _anilistFailStreak = 0;
function _anilistIsBlocked() { return Date.now() < _anilistBlockedUntil; }
function _anilistRecordFailure() {
  _anilistFailStreak++;
  if (_anilistFailStreak >= ANILIST_FAIL_THRESHOLD) {
    _anilistBlockedUntil = Date.now() + ANILIST_BLOCK_MS;
    _anilistFailStreak = 0;
    log("AniList circuit breaker ABIERTO por", ANILIST_BLOCK_MS, "ms");
  }
}
function _anilistRecordSuccess() { _anilistFailStreak = 0; }

// ============================================================
// CONFIG
// ============================================================
function getConfig(key) {
  if (typeof kino !== "undefined" && kino.config?.get) return kino.config.get(key);
  if (typeof kino !== "undefined" && typeof kino.getSetting === "function") return kino.getSetting(key);
  return undefined;
}
function getEffectiveConfig() {
  const profile = getConfig("device_profile") || "auto";
  const manifest = (typeof kino !== "undefined" && kino.manifest) ? kino.manifest : null;
  if (profile !== "auto" && profile !== "custom" && manifest?.profiles?.[profile]) {
    return { ...manifest.profiles[profile], cache_enabled: true, locked: true };
  }
  return {
    audio: getConfig("audio") || "sub",
    resolve_mode: getConfig("resolve_mode") || "auto",
    anipm_domain: getConfig("anipm_domain") || "auto",
    cache_enabled: true, locked: false,
    anilist_enrich: getConfig("anilist_enrich") !== false,
    enable_aniskip: getConfig("enable_aniskip") !== false,
  };
}
function anilistEnrichEnabled() {
  try { const v = getConfig("anilist_enrich"); return v === undefined ? true : !!v; }
  catch (_) { return true; }
}
function aniskipEnabled() {
  try { const v = getConfig("enable_aniskip"); return v === undefined ? true : !!v; }
  catch (_) { return true; }
}
function resolveMode() {
  try {
    const v = getConfig("resolve_mode");
    return (v === "stellar" || v === "fallback") ? v : "auto";
  } catch (_) { return "auto"; }
}

// ============================================================
// CACHÉS EN MEMORIA
// ============================================================
const paramCache = new Map();
let homeCache = null, homeCacheTs = 0;
let baselineIds = null, baselineTs = 0;
let calWeekPromise = null, calWeekTs = 0;
let topWeekCache = null, topWeekTs = 0;
let cdnOkCache = null;
const anilistMediaCache = new Map();
const anilistImageCache = new Map();
const anipmSeriesCache = new Map();

let _anipmBase = null, _anipmBaseTs = 0;

function cacheFresh(ts, ttl = CACHE_TTL_MS) { return ts && Date.now() - ts < ttl; }
function clearInMemoryCaches() {
  homeCache = null; homeCacheTs = 0;
  baselineIds = null; baselineTs = 0;
  calWeekPromise = null; calWeekTs = 0;
  topWeekCache = null; topWeekTs = 0;
  cdnOkCache = null;
  paramCache.clear();
  anilistMediaCache.clear();
  anilistImageCache.clear();
  anipmSeriesCache.clear();
  _anilistFailStreak = 0; _anilistBlockedUntil = 0;
  _anipmBase = null; _anipmBaseTs = 0;
}

// ============================================================
// ANIPM BASE (multi-dominio con probing)
// ============================================================
async function _probeAniPMDomain(domain) {
  try {
    const r = await limitedFetch(`https://${domain}/api/anime/home-feed?content=3`, {
      headers: { "User-Agent": BROWSER_UA, Accept: "application/json" },
      timeoutMs: 5000,
    });
    if (!r.ok) return false;
    const body = await r.json();
    return body && typeof body === "object";
  } catch (_) { return false; }
}
async function getAniPMBase() {
  const pref = getConfig("anipm_domain") || "auto";
  if (pref !== "auto") return `https://${pref}`;
  if (_anipmBase && Date.now() - _anipmBaseTs < BASE_PROBE_TTL_MS) return _anipmBase;
  for (const d of ANIPM_DOMAINS) {
    if (await _probeAniPMDomain(d)) {
      _anipmBase = `https://${d}`; _anipmBaseTs = Date.now();
      return _anipmBase;
    }
  }
  _anipmBase = `https://${ANIPM_DOMAINS[0]}`; _anipmBaseTs = Date.now();
  return _anipmBase;
}
async function anipmFetch(path, options = {}) {
  await _acquireFetchSlot();
  try {
    const base = await getAniPMBase();
    const url = path.startsWith("http") ? path : `${base}/api/anime${path}`;
    const r = await kino.fetch(url, {
      headers: { "User-Agent": BROWSER_UA, Accept: "application/json", Referer: base + "/", ...(options.headers || {}) },
      timeoutMs: options.timeoutMs || FETCH_DEFAULT_TIMEOUT_MS,
      ...options,
    });
    if (r.status === 429) throw kino.error("rate_limited", `AniPM API 429: ${path}`);
    if (r.status === 403) throw kino.error("unavailable", `AniPM API 403: ${path}`);
    if (r.status === 404) throw kino.error("not_found", `AniPM API 404: ${path}`);
    if (!r.ok) throw kino.error("unavailable", `AniPM API ${r.status}: ${path}`);
    return await r.json();
  } finally { _releaseFetchSlot(); }
}

// ============================================================
// PERSISTENCIA
// ============================================================
async function saveProgress(slug, epId, time, media) {
  if (!slug || epId === undefined || epId === null) return;
  const t = Number(time);
  if (!Number.isFinite(t) || t < 0) return;

  const storage = (await kino.storage.get("history")) || {};
  storage[`${slug}_${epId}`] = { time: t, ts: Date.now() };
  await kino.storage.set("history", storage);

  try {
    if (typeof kino !== "undefined" && kino.progress && typeof kino.progress.set === "function") {
      const parts = String(epId).split("-");
      const season = parts[0] || "1";
      const episode = parts[1] || "1";
      const id = `${slug}:${epId}`;
      const ref = `${slug}/${season}/${episode}`;
      const title = (media && media.title) || slugToTitle(slug);
      const label = `T${season} E${episode}`;
      const poster = (media && media.poster) || undefined;

      let alreadyRegistered = false;
      try {
        const raw = await kino.progress.list();
        const existing = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.items) ? raw.items : []);
        alreadyRegistered = existing.some((e) => e && (e.id === id || (e.resume && e.resume.ref === ref)));
      } catch (_) {}

      if (!alreadyRegistered) {
        const payload = {
          id, fraction: 0.05, title, label,
          resume: { ref, slug, season: parseInt(season, 10) || 1, episode: parseInt(episode, 10) || 1 },
        };
        if (poster) payload.poster = poster;
        await kino.progress.set(payload);
        log("Registrado en kino.progress:", id);
      }
    }
  } catch (e) { log("kino.progress.set failed:", e?.message); }
}
async function getHistory(slug) {
  const storage = (await kino.storage.get("history")) || {};
  if (!slug) return storage;
  const prefix = `${slug}_`; const out = {};
  for (const k of Object.keys(storage)) if (k.startsWith(prefix)) out[k] = storage[k];
  return out;
}
async function clearCache() {
  try {
    clearInMemoryCaches();
    if (kino.storage?.remove) {
      await kino.storage.remove("catalog_cache");
      await kino.storage.remove("anipm_map");
    }
  } catch (e) { log("clearCache error:", e?.message); }
}
function resetHosts() {
  try { if (typeof kino.resetHostApprovals === "function") kino.resetHostApprovals(); }
  catch (e) { log("resetHosts error:", e?.message); }
}
export { clearCache, resetHosts, getHistory, saveProgress };

// ============================================================
// SVELTEKIT (AnimeAV1) — CATÁLOGO
// ============================================================
function unflatten(flat) {
  const cache = new Map();
  function get(i) {
    if (typeof i !== "number" || i < 0) return undefined;
    if (cache.has(i)) return cache.get(i);
    const v = flat[i];
    if (Array.isArray(v)) {
      if (typeof v[0] === "string") { cache.set(i, v[1]); return v[1]; }
      const out = []; cache.set(i, out);
      for (const x of v) out.push(get(x));
      return out;
    }
    if (v && typeof v === "object") {
      const out = {}; cache.set(i, out);
      for (const k of Object.keys(v)) out[k] = get(v[k]);
      return out;
    }
    cache.set(i, v); return v;
  }
  return get(0);
}
async function loadData(path, what) {
  let r;
  try {
    r = await limitedFetch(`${AV1_BASE}${path}/__data.json`, {
      headers: { Accept: "application/json" }, timeoutMs: FETCH_CRITICAL_TIMEOUT_MS,
    });
  } catch (e) {
    const msg = e?.message || "fetch error";
    if (/timeout/i.test(msg)) throw kino.error("unavailable", `${what}: timeout`);
    throw kino.error("unavailable", `${what}: ${msg}`);
  }
  if (r.status === 404) throw kino.error("not_found", `${what}: ${path}`);
  if (r.status === 429) throw kino.error("rate_limited", `${what}: HTTP 429`);
  if (!r.ok) throw kino.error("unavailable", `${what}: HTTP ${r.status}`);
  const body = await r.json();
  if (body.type === "redirect" || body.type === "error") throw kino.error("not_found", `${what}: ${body.type}`);
  const nodes = (body.nodes || []).filter((n) => n?.type === "data" && Array.isArray(n.data));
  if (nodes.length === 0) throw kino.error("unavailable", `${what}: empty`);
  return unflatten(nodes[nodes.length - 1].data);
}

function isMovieAV1(media) {
  const c = media.category || {};
  return c.slug === "pelicula" || c.malId === "Movie";
}
function toItem(media) {
  const id = String(media.id);
  const movie = isMovieAV1(media);
  const item = {
    id, ref: media.slug, title: media.title, kind: movie ? "movie" : "series",
    poster: `${AV1_CDN}/covers/${id}.jpg`, backdrop: `${AV1_CDN}/backdrops/${id}.jpg`,
    genres: ["Anime"],
  };
  if (media.synopsis) item.overview = String(media.synopsis).trim();
  const year = String(media.startDate || "").slice(0, 4);
  if (/^\d{4}$/.test(year)) item.year = year;
  const extIds = {};
  if (media.malId && /^\d+$/.test(String(media.malId))) extIds.mal = String(media.malId);
  if (media.anilistId && /^\d+$/.test(String(media.anilistId))) extIds.anilist = String(media.anilistId);
  if (Object.keys(extIds).length > 0) item.ids = extIds;
  return item;
}

// ============================================================
// ANILIST
// ============================================================
async function anilistQuery(query, variables) {
  if (_anilistIsBlocked()) throw new Error("AniList temporarily blocked");
  let r;
  try {
    r = await limitedFetch(ANILIST_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", "User-Agent": BROWSER_UA },
      body: JSON.stringify({ query, variables }),
      timeoutMs: ANILIST_TIMEOUT_MS,
    });
  } catch (e) { _anilistRecordFailure(); throw new Error("AniList fetch: " + (e?.message || "error")); }
  if (r.status === 429) { _anilistRecordFailure(); throw new Error("AniList HTTP 429"); }
  if (!r.ok) throw new Error("AniList HTTP " + r.status);
  _anilistRecordSuccess();
  return (await r.json()).data;
}

const ANILIST_FRAGMENT = `id title { romaji english native } description coverImage { extraLarge large } bannerImage episodes nextAiringEpisode { episode airingAt } seasonYear format`;

async function resolveAniListImagesBatch(items) {
  if (!anilistEnrichEnabled() || _anilistIsBlocked()) return new Map();
  const result = new Map(); const toFetch = [];
  for (const it of items) {
    if (!it?.ref || !it?.title) continue;
    const cached = anilistImageCache.get(it.ref);
    if (cached && cacheFresh(cached.ts)) { if (cached.poster) result.set(it.ref, cached); }
    else toFetch.push(it);
  }
  if (toFetch.length === 0) return result;

  const CHUNK = 15;
  for (let i = 0; i < toFetch.length; i += CHUNK) {
    if (_anilistIsBlocked()) break;
    const chunk = toFetch.slice(i, i + CHUNK);
    const aliases = chunk.map((it, idx) =>
      `m${idx}: Media(search: ${JSON.stringify(String(it.title).trim())}, type: ANIME) { id coverImage { extraLarge large } bannerImage }`
    ).join("\n  ");
    const query = `query {\n  ${aliases}\n}`;
    try {
      const data = await anilistQuery(query, {});
      if (!data) continue;
      for (let idx = 0; idx < chunk.length; idx++) {
        const m = data[`m${idx}`]; const it = chunk[idx];
        if (m && (m.coverImage?.extraLarge || m.coverImage?.large || m.bannerImage)) {
          const entry = {
            poster: m.coverImage?.extraLarge || m.coverImage?.large || null,
            backdrop: m.bannerImage || m.coverImage?.extraLarge || m.coverImage?.large || null,
            anilistId: m.id, ts: Date.now(),
          };
          anilistImageCache.set(it.ref, entry);
          if (entry.poster) result.set(it.ref, entry);
        } else {
          anilistImageCache.set(it.ref, { poster: null, backdrop: null, ts: Date.now() });
        }
      }
    } catch (e) { log("resolveAniListImagesBatch chunk error:", e?.message); }
  }
  return result;
}
async function enrichWithAniList(items) {
  if (!items || items.length === 0) return items;
  if (!anilistEnrichEnabled() || _anilistIsBlocked()) return items;
  try {
    const imageMap = await resolveAniListImagesBatch(items);
    return items.map((it) => {
      const imgs = imageMap.get(it.ref);
      if (imgs && imgs.poster) return { ...it, poster: imgs.poster, backdrop: imgs.backdrop || imgs.poster };
      return it;
    });
  } catch (e) { log("enrichWithAniList error:", e?.message); return items; }
}

// ============================================================
// SEARCH (AnimeAV1)
// ============================================================
async function loadSearch(enc, page) {
  let r;
  try {
    r = await limitedFetch(`${AV1_BASE}/catalogo/__data.json?search=${enc}` + (page > 1 ? `&page=${page}` : ""), {
      headers: { Accept: "application/json" }, timeoutMs: FETCH_CRITICAL_TIMEOUT_MS,
    });
  } catch (e) {
    if (/timeout/i.test(e?.message || "")) throw kino.error("unavailable", "search: timeout");
    throw kino.error("unavailable", "search: " + (e?.message || "fetch"));
  }
  if (r.status === 429) throw kino.error("rate_limited", "search: HTTP 429");
  if (!r.ok) throw kino.error("unavailable", "search: HTTP " + r.status);
  const body = await r.json();
  const nodes = (body.nodes || []).filter((n) => n?.type === "data" && Array.isArray(n.data));
  const data = nodes.length ? unflatten(nodes[nodes.length - 1].data) : {};
  return {
    items: (data.results || []).filter((m) => m?.id != null && m.slug && m.title).map(toItem),
    totalPages: data.pagination?.totalPages || 1,
  };
}
async function searchOnce(q) {
  const enc = encodeURIComponent(q).replace(/%20/g, "+");
  const first = await loadSearch(enc, 1);
  const items = [...first.items];
  const pages = Math.min(first.totalPages, SEARCH_PAGES);
  for (let p = 2; p <= pages; p++) { try { items.push(...(await loadSearch(enc, p)).items); } catch (_) { break; } }
  return items;
}
export async function search(query) {
  const tries = [query.q, query.originalTitle, ...(query.altTitles || [])]
    .map((s) => (s || "").trim()).filter((s, i, all) => s && all.indexOf(s) === i);
  for (const q of tries) {
    const items = await searchOnce(q);
    if (items.length === 0) continue;
    const seen = new Set();
    const unique = items.filter((it) => !seen.has(it.id) && seen.add(it.id));
    if (query.type === "movie" || query.type === "series") {
      unique.sort((a, b) => (a.kind === query.type ? 0 : 1) - (b.kind === query.type ? 0 : 1));
    }
    return await enrichWithAniList(unique.slice(0, 100));
  }
  return [];
}

// ============================================================
// CATALOG (AnimeAV1)
// ============================================================
const MACRO_GENEROS = {
  "Acción y Aventura": ["accion","artes-marciales","aventura","militar"],
  "Comedia": ["comedia","parodia"], "Drama": ["drama"],
  "Romance": ["romance","shoujo-ai","shounen-ai"],
  "Fantasía": ["fantasia","isekai","mahou-shoujo","antropomorfico"],
  "Sci-Fi y Mecha": ["ciencia-ficcion","espacial","mecha"],
  "Terror y Suspenso": ["terror","gore","psicologico","suspenso"],
  "Misterio": ["misterio","detectives"], "Slice of Life": ["recuentos-de-la-vida","escolares","gourmet"],
  "Deportes": ["deportes","carreras","juegos-estrategia"], "Histórico": ["historico","samurai"],
  "Musical e Idol": ["musica","idols-hombre","idols-mujer"],
  "Sobrenatural": ["sobrenatural","mitologia","superpoderes","vampiros"],
  "Demografías": ["josei","seinen","shoujo","shounen","infantil","elenco-adulto"],
  "Nicho y Adulto": ["ecchi","harem"],
};
const ORDER_CANDIDATES = ["popular","popularity","views","score","rating"];
const STATUS_CANDIDATES = ["emision","en-emision","airing","1"];
const MOVIE_CANDIDATES = ["pelicula","peliculas","movie"];

async function loadCatalog(params, page) {
  const qs = Object.keys(params).map((k) => `${k}=${encodeURIComponent(params[k])}`)
    .concat(page > 1 ? [`page=${page}`] : []).join("&");
  let r;
  try {
    r = await limitedFetch(`${AV1_BASE}/catalogo/__data.json${qs ? "?" + qs : ""}`, {
      headers: { Accept: "application/json" }, timeoutMs: FETCH_CRITICAL_TIMEOUT_MS,
    });
  } catch (e) {
    if (/timeout/i.test(e?.message || "")) throw kino.error("unavailable", "catalog: timeout");
    throw kino.error("unavailable", "catalog: " + (e?.message || "fetch"));
  }
  if (r.status === 429) throw kino.error("rate_limited", "catalog: HTTP 429");
  if (!r.ok) throw kino.error("unavailable", "catalog: HTTP " + r.status);
  const body = await r.json();
  const nodes = (body.nodes || []).filter((n) => n?.type === "data" && Array.isArray(n.data));
  const data = nodes.length ? unflatten(nodes[nodes.length - 1].data) : {};
  const raw = (data.results || []).filter((m) => m?.id != null && m.slug && m.title);
  return { raw, items: raw.map(toItem), totalPages: data.pagination?.totalPages || 1, orderKey: data.orderKey };
}
async function baseline() {
  if (!cacheFresh(baselineTs) || !baselineIds) {
    const b = await loadCatalog({}, 1);
    baselineIds = b.raw.slice(0, 10).map((m) => m.id).join(",");
    baselineTs = Date.now();
  }
  return baselineIds;
}
async function pickParams(candidates, extra) {
  const cacheKey = JSON.stringify({ candidates, extra });
  if (paramCache.has(cacheKey)) return paramCache.get(cacheKey);
  const base = await baseline();
  for (const c of candidates) {
    try {
      const p = Object.assign({}, extra, c);
      const res = await loadCatalog(p, 1);
      const ids = res.raw.slice(0, 10).map((m) => m.id).join(",");
      if (res.raw.length > 0 && (ids !== base || (res.orderKey && res.orderKey !== "default"))) {
        paramCache.set(cacheKey, p); return p;
      }
    } catch (e) { log("probe failed:", e?.message); }
  }
  paramCache.set(cacheKey, null);
  return null;
}
async function paramsFor(ref) {
  if (ref === "ord") return pickParams(ORDER_CANDIDATES.map((o) => ({ order: o })));
  if (ref === "emi") return pickParams(STATUS_CANDIDATES.map((s) => ({ status: s })));
  if (ref === "score") { const p = await pickParams([{ order: "score" }, { order: "rating" }]); return p || { order: "score" }; }
  if (ref === "latest") { const p = await pickParams([{ order: "latest_added" }, { order: "latest" }]); return p || { order: "latest_added" }; }
  if (ref === "peli") return pickParams(MOVIE_CANDIDATES.map((c) => ({ category: c })));
  if (ref === "tv") return { category: "tv-anime" };
  if (ref === "ova") return { category: "ova" };
  if (ref === "ona") return { category: "ona" };
  if (ref === "especial") return { category: "especial" };
  if (ref.startsWith("gen:")) return { genre: ref.slice(4) };
  return null;
}
function mediaFromEpisode(e) {
  const m = e?.media;
  if (!m || m.id == null || !m.slug || !m.title) return null;
  const it = toItem(m);
  if (e.number != null) { it.badges = ["EP " + e.number]; it.backdrop = `${AV1_CDN}/screenshots/${it.id}/${e.number}.jpg`; }
  return it;
}
async function loadHome() {
  if (!cacheFresh(homeCacheTs) || !homeCache) { homeCache = await loadData("", "home"); homeCacheTs = Date.now(); }
  return homeCache;
}
function dedupe(items) { const seen = new Set(); return items.filter((it) => !seen.has(it.id) && seen.add(it.id)); }
async function parallelLimit(items, limit, fn) {
  const out = [];
  for (let i = 0; i < items.length; i += limit) out.push(...(await Promise.all(items.slice(i, i + limit).map(fn))));
  return out;
}
async function parallelLimitSettled(items, limit, fn) {
  const out = [];
  for (let i = 0; i < items.length; i += limit) {
    const batch = items.slice(i, i + limit);
    const results = await Promise.allSettled(batch.map(fn));
    for (const r of results) {
      if (r.status === "fulfilled" && r.value) out.push(r.value);
      else if (r.status === "rejected") log("parallelLimitSettled rejected:", r.reason?.message);
    }
  }
  return out;
}
async function checkCdnOnce() {
  if (cdnOkCache !== null) return cdnOkCache;
  try {
    const r = await limitedFetch(`${AV1_CDN}/covers/1.jpg`, { headers: { Range: "bytes=0-0" }, timeoutMs: 5000 });
    cdnOkCache = r.ok || r.status === 206 || r.status === 404 || r.status === 403;
  } catch (_) { cdnOkCache = false; }
  return cdnOkCache;
}
async function withVerifiedBackdrops(rows) {
  const ok = await checkCdnOnce();
  if (ok) return rows;
  return rows.map((row) => ({ ...row, items: row.items.map((it) => ({ ...it, backdrop: it.poster || it.backdrop })) }));
}

// ============================================================
// ANIPM — MAPEO Y EPISODIOS
// ============================================================
const ANIPM_MAP_KEY = "anipm_map";

async function getAniPMMap() {
  try { const raw = await kino.storage.get(ANIPM_MAP_KEY); return raw && typeof raw === "object" ? raw : {}; }
  catch (_) { return {}; }
}
async function setAniPMMap(key, data) {
  try { const map = await getAniPMMap(); map[key] = data; await kino.storage.set(ANIPM_MAP_KEY, map); } catch (_) {}
}
async function getCachedAniPM(key) {
  const map = await getAniPMMap();
  return map[key] || null;
}
function mapCacheKey(media) {
  if (media.anilistId) return `al:${media.anilistId}`;
  if (media.malId) return `mal:${media.malId}`;
  return `slug:${media.slug || media.id}`;
}

async function findAniPMByTitle(title, anilistId) {
  if (!title) return null;
  const cleanTitle = String(title).toLowerCase().trim();
  const tries = [title];
  if (anilistId) tries.push(String(anilistId));

  for (const q of tries) {
    try {
      const data = await anipmFetch(`/search?q=${encodeURIComponent(q)}`);
      const items = (data.items || data.results || []).filter((a) => a?.slug);
      if (items.length === 0) continue;

      // 1) Exact title match
      const exact = items.find((a) => String(a.title || "").toLowerCase().trim() === cleanTitle);
      if (exact) return exact;

      // 2) AniList ID match
      if (anilistId) {
        const byId = items.find((a) => String(a.anilistId) === String(anilistId));
        if (byId) return byId;
      }

      // 3) Partial title match
      const partial = items.find((a) => {
        const t = String(a.title || "").toLowerCase().trim();
        return t.includes(cleanTitle) || cleanTitle.includes(t);
      });
      if (partial) return partial;

      // 4) First result
      return items[0];
    } catch (e) { log("findAniPMByTitle error:", e?.message); }
  }
  return null;
}

async function getAniPMSeries(slug) {
  if (anipmSeriesCache.has(slug)) {
    const c = anipmSeriesCache.get(slug);
    if (cacheFresh(c.ts)) return c.data;
  }
  const numericId = String(slug).split("-").pop();
  let seriesData = null;
  if (/^\d+$/.test(numericId)) {
    try { seriesData = await anipmFetch(`/series/${numericId}`); } catch (_) {}
  }
  if (!seriesData) {
    try {
      const s = await anipmFetch(`/search?q=${encodeURIComponent(slug)}`);
      const found = (s.items || s.results || []).find((a) =>
        a.slug === slug || a.routeId === slug || String(a.id) === numericId
      );
      if (found) seriesData = await anipmFetch(`/series/${found.id}`);
    } catch (_) {}
  }
  if (seriesData) anipmSeriesCache.set(slug, { ts: Date.now(), data: seriesData });
  return seriesData;
}

function buildAniPMEpisodesResponse(seriesData, anipmSlug, av1Media, base) {
  const anime = seriesData.anime || seriesData;
  const rawEps = seriesData.episodes || [];
  if (rawEps.length === 0) throw kino.error("not_found", "AniPM: sin episodios");

  const extIds = {};
  if (anime.malId) extIds.mal = String(anime.malId);
  if (anime.anilistId) extIds.anilist = String(anime.anilistId);

  const series = {
    title: anime.title || (av1Media && av1Media.title) || anipmSlug,
    poster: anime.poster
      ? (anime.poster.startsWith("http") ? anime.poster : `${base}${anime.poster}`)
      : (av1Media ? `${AV1_CDN}/covers/${av1Media.id}.jpg` : undefined),
    backdrop: anime.banner
      ? (anime.banner.startsWith("http") ? anime.banner : `${base}${anime.banner}`)
      : (av1Media ? `${AV1_CDN}/backdrops/${av1Media.id}.jpg` : undefined),
  };
  if (Object.keys(extIds).length > 0) series.ids = extIds;
  if (anime.synopsis) series.overview = String(anime.synopsis).trim();
  else if (av1Media?.synopsis) series.overview = String(av1Media.synopsis).trim();
  if (anime.year) series.year = String(anime.year);
  else if (av1Media?.startDate) {
    const y = String(av1Media.startDate).slice(0, 4);
    if (/^\d{4}$/.test(y)) series.year = y;
  }

  const seasonsMap = new Map();
  for (const ep of rawEps) {
    const seasonNum = ep.season || 1;
    const epNum = ep.number || ep.epNumber || ep.ep || 1;
    if (!seasonsMap.has(seasonNum)) seasonsMap.set(seasonNum, []);
    const still = ep.still
      ? (ep.still.startsWith("http") ? ep.still : `${base}${ep.still}`)
      : undefined;
    const epItem = {
      season: seasonNum, number: epNum, originalNumber: epNum,
      ref: `${anipmSlug}/${seasonNum}/${epNum}`,
      title: ep.title || `Episodio ${epNum}`,
      overview: ep.description || null, still,
    };
    if (Object.keys(extIds).length > 0) epItem.ids = extIds;
    seasonsMap.get(seasonNum).push(epItem);
  }

  const seasons = Array.from(seasonsMap.keys()).sort((a, b) => a - b).map((sNum) => ({
    seasonNumber: sNum, label: `Temporada ${sNum}`,
    episodes: seasonsMap.get(sNum).sort((a, b) => a.number - b.number),
  }));
  const allEpisodes = [];
  seasons.forEach((s) => allEpisodes.push(...s.episodes));

  return { series, seasons, episodes: allEpisodes, totalSeasons: seasons.length, totalEpisodes: allEpisodes.length };
}

// ============================================================
// EPISODES
// ============================================================
export async function episodes(ref) {
  const r = String(ref);
  if (r.startsWith("cal:")) return calendarEpisodes(r.slice(4));

  const slug = r.split("/")[0];
  const base = await getAniPMBase();

  // 1) Try AnimeAV1 first → get media metadata
  let av1Media = null;
  try {
    const data = await loadData(`/media/${slug}`, "episodes");
    av1Media = data.media;
  } catch (_) {}

  let anipmSlug = null;

  if (av1Media) {
    // AnimeAV1 ref → find AniPM equivalent
    const cacheKey = mapCacheKey(av1Media);
    const cached = await getCachedAniPM(cacheKey);
    if (cached && cached.slug) {
      anipmSlug = cached.slug;
    } else {
      const match = await findAniPMByTitle(av1Media.title, av1Media.anilistId);
      if (match && match.slug) {
        anipmSlug = match.slug;
        await setAniPMMap(cacheKey, { slug: match.slug, title: match.title });
      }
    }
  } else {
    // Assume AniPM ref
    anipmSlug = slug;
  }

  if (!anipmSlug) {
    throw kino.error("not_found", `No se encontró en AniPM: ${slug}`);
  }

  const seriesData = await getAniPMSeries(anipmSlug);
  if (!seriesData) {
    throw kino.error("not_found", `Serie no encontrada en AniPM: ${anipmSlug}`);
  }

  return buildAniPMEpisodesResponse(seriesData, anipmSlug, av1Media, base);
}

// ============================================================
// RESOLVE — AniPM (Settlar / Fallback / Auto)
// ============================================================
function slugToTitle(slug) {
  const clean = String(slug).replace(/-\d+$/, "").replace(/-/g, " ").trim();
  if (!clean) return slug;
  return clean.split(" ").map((w) => (w ? w.charAt(0).toUpperCase() + w.slice(1) : w)).join(" ");
}
function anipmLanguagesToTry(cfg) {
  const audio = cfg?.audio || getConfig("audio") || "sub";
  switch (audio) {
    case "sub": return ["sub"];
    case "dub": return ["dub"];
    case "dub-sub": return ["dub", "sub"];
    default: return ["sub", "dub"];
  }
}

async function resolveViaSettlar({ slug, season, episode, numericId, lang, base }) {
  const boot = await anipmFetch(`/playback-bootstrap/settlar/${numericId}?ep=${episode}&lang=${lang}`);
  const selection = boot.settlarSelection;
  if (!selection) throw kino.error("unavailable", "Settlar: bootstrap sin settlarSelection");

  const session = await anipmFetch(
    `/settlar/session?selection=${encodeURIComponent(selection)}&provider=anipm&ep=${episode}&channel=${lang}&telemetry=0`
  );
  const embedUrl = session.embedUrl;
  if (!embedUrl) throw kino.error("unavailable", "Settlar: session sin embedUrl");

  const token = new URL(embedUrl).searchParams.get("t");
  if (!token) throw kino.error("unavailable", "Settlar: embedUrl sin token");

  const sessionData = await anipmFetch(
    `${SETTLAR_EMBED_HOST}/api/embed/session?t=${encodeURIComponent(token)}`,
    { headers: { "User-Agent": BROWSER_UA, Referer: base + "/", Origin: base } }
  );
  const source = sessionData.source || sessionData.file;
  if (!source) throw kino.error("unavailable", "Settlar: sesión sin fuente");

  const mime = source.includes(".m3u8") ? "application/vnd.apple.mpegurl" : "video/mp4";
  const headers = { "User-Agent": BROWSER_UA, Referer: SETTLAR_EMBED_HOST + "/", Origin: base };
  if (sessionData.keyProof) headers["X-Settlar-Key-Proof"] = sessionData.keyProof;

  const title = boot.anime?.title || boot.series?.title || boot.title || slugToTitle(slug);
  try { await saveProgress(slug, `${season || 1}-${episode}`, 0, { title }); } catch (_) {}

  return {
    url: source, mime, headers,
    captions: sessionData.captions || sessionData.tracks || undefined,
    expiresInSeconds: 3600,
  };
}

async function resolveViaFallback({ slug, season, episode, numericId, lang, base }) {
  // Get series to find AniList ID for embed URL
  let anilistId = null;
  try {
    const seriesData = await getAniPMSeries(slug);
    if (seriesData) {
      const anime = seriesData.anime || seriesData;
      anilistId = anime.anilistId || anime.anilist_id || null;
    }
  } catch (_) {}

  const embedId = anilistId || numericId;
  const embedUrl = `${base}/embed/ani/${embedId}/${episode}/${lang}`;

  // Strategy A: browser.capture (if available)
  if (typeof kino !== "undefined" && kino.browser && typeof kino.browser.capture === "function") {
    try {
      const capture = await kino.browser.capture(embedUrl, {
        headers: { "User-Agent": BROWSER_UA, Referer: base + "/" },
        match: [".m3u8", ".mp4", "googlevideo"],
        timeoutMs: 20000,
      });
      const media = (capture.media || []).filter(
        (m) => m?.url && !m.url.includes("ads") && !m.url.includes("telemetry") &&
          /\.m3u8|\.mp4|googlevideo/.test(m.url)
      );
      if (media.length > 0) {
        const pick = media.find((m) => /\.m3u8/.test(m.url)) || media[0];
        try { await saveProgress(slug, `${season || 1}-${episode}`, 0, { title: slugToTitle(slug) }); } catch (_) {}
        return {
          url: pick.url,
          mime: /\.m3u8/.test(pick.url) ? "application/vnd.apple.mpegurl" : "video/mp4",
          headers: pick.headers || { "User-Agent": BROWSER_UA, Referer: base + "/" },
          expiresInSeconds: 3600,
        };
      }
    } catch (e) { log("browser.capture failed:", e?.message); }
  }

  // Strategy B: HTML regex
  try {
    const r = await limitedFetch(embedUrl, {
      headers: { "User-Agent": BROWSER_UA, Referer: base + "/" },
      timeoutMs: FETCH_DEFAULT_TIMEOUT_MS,
    });
    if (r.ok) {
      const html = await r.text();
      const m3u8 = html.match(/["'](https?:\/\/[^"']+\.m3u8[^"']*)["']/);
      const mp4 = html.match(/["'](https?:\/\/[^"']+\.mp4[^"']*)["']/);
      const src = m3u8?.[1] || mp4?.[1];
      if (src) {
        try { await saveProgress(slug, `${season || 1}-${episode}`, 0, { title: slugToTitle(slug) }); } catch (_) {}
        return {
          url: src,
          mime: m3u8 ? "application/vnd.apple.mpegurl" : "video/mp4",
          headers: { "User-Agent": BROWSER_UA, Referer: base + "/" },
          expiresInSeconds: 3600,
        };
      }
    }
  } catch (e) { log("embed HTML fallback failed:", e?.message); }

  throw kino.error("unavailable", "Fallback: sin fuente de video");
}

async function resolveAniPMInternal(slug, season, episode) {
  const cfg = getEffectiveConfig();
  const base = await getAniPMBase();
  const numericId = String(slug).split("-").pop();
  if (!/^\d+$/.test(numericId)) {
    throw kino.error("not_found", `No se pudo extraer ID de ${slug}`);
  }

  const epNum = String(episode || "1");
  const mode = resolveMode();
  const langs = anipmLanguagesToTry(cfg);
  const errors = [];

  for (const lang of langs) {
    const perLangErrors = [];

    if (mode === "auto" || mode === "stellar") {
      try {
        return await resolveViaSettlar({ slug, season, episode: epNum, numericId, lang, base });
      } catch (e) {
        perLangErrors.push(`settlar: ${e?.message}`);
        if (mode === "stellar") { errors.push(`[${lang}] ${perLangErrors.join(" | ")}`); continue; }
      }
    }

    if (mode === "auto" || mode === "fallback") {
      try {
        return await resolveViaFallback({ slug, season, episode: epNum, numericId, lang, base });
      } catch (e) {
        perLangErrors.push(`fallback: ${e?.message}`);
      }
    }

    errors.push(`[${lang}] ${perLangErrors.join(" | ")}`);
  }

  throw kino.error("unavailable", `Resolve ${slug}/${season}/${episode}: ${errors.join(" || ")}`);
}

export async function resolve(a, b, c) {
  const first = String(a || "");
  if (first.startsWith("cal:")) return calendarResolve(first.slice(4));

  let slug, season, episode;
  if (b === undefined && c === undefined && first.includes("/")) {
    const parts = first.split("/").filter(Boolean);
    slug = parts[0];
    if (parts.length >= 3) { season = parts[1]; episode = parts[2]; }
    else if (parts.length === 2) { season = "1"; episode = parts[1]; }
    else { season = "1"; episode = "1"; }
  } else {
    slug = first; season = b; episode = c;
  }

  // Check if slug is AnimeAV1 (needs translation) or AniPM (direct)
  // First try AniPM directly
  const numericId = slug.split("-").pop();
  if (/^\d+$/.test(numericId)) {
    try {
      return await resolveAniPMInternal(slug, season, episode);
    } catch (e) {
      log("Direct AniPM resolve failed:", e?.message);
    }
  }

  // Try translating from AnimeAV1
  try {
    const av1Data = await loadData(`/media/${slug}`, "resolve");
    if (av1Data && av1Data.media) {
      const match = await findAniPMByTitle(av1Data.media.title, av1Data.media.anilistId);
      if (match && match.slug) {
        return await resolveAniPMInternal(match.slug, season, episode);
      }
    }
  } catch (e) { log("AnimeAV1 translation failed:", e?.message); }

  throw kino.error("unavailable", `No se pudo resolver: ${a}/${b}/${c}`);
}

// ============================================================
// CALENDARIO (AniList)
// ============================================================
const CAL_WEEK = [
  { slug: "lunes", name: "Lunes", dayIdx: 1 }, { slug: "martes", name: "Martes", dayIdx: 2 },
  { slug: "miercoles", name: "Miércoles", dayIdx: 3 }, { slug: "jueves", name: "Jueves", dayIdx: 4 },
  { slug: "viernes", name: "Viernes", dayIdx: 5 }, { slug: "sabado", name: "Sábado", dayIdx: 6 },
  { slug: "domingo", name: "Domingo", dayIdx: 0 },
];
const CAL_DAY_NAMES_SHORT = ["Dom", "Lun", "Mar", "Mié", "Jue", "Vie", "Sáb"];

async function getCalFollows() {
  try { const d = await kino.storage.get("cal_follows"); return Array.isArray(d) ? d : []; }
  catch (_) { return []; }
}
async function toggleCalFollow(id) {
  const list = await getCalFollows();
  const idx = list.indexOf(id);
  if (idx >= 0) list.splice(idx, 1); else list.push(id);
  await kino.storage.set("cal_follows", list);
}
async function fetchCalWeek() {
  if (calWeekPromise && cacheFresh(calWeekTs)) return calWeekPromise;
  calWeekPromise = (async () => {
    const q = `query { Page(page: 1, perPage: 50) { media(type: ANIME, status: RELEASING, sort: POPULARITY_DESC) { ${ANILIST_FRAGMENT} } } }`;
    const data = await anilistQuery(q, {});
    return data.Page?.media || [];
  })().catch((e) => { calWeekPromise = null; calWeekTs = 0; throw e; });
  calWeekTs = Date.now();
  return calWeekPromise;
}
function filterByDay(media, dayIdx) {
  return media.filter((m) => m.nextAiringEpisode && new Date(m.nextAiringEpisode.airingAt * 1000).getDay() === dayIdx);
}
async function toCalendarItem(media) {
  const title = media.title.romaji || media.title.english || media.title.native;
  const item = {
    id: String(media.id), ref: `cal:${media.id}`, title, kind: "series",
    poster: media.coverImage?.extraLarge, backdrop: media.bannerImage || media.coverImage?.extraLarge,
  };
  if (media.description) item.overview = media.description.replace(/<[^>]*>?/gm, "").trim().slice(0, 300);
  if (media.seasonYear) item.year = String(media.seasonYear);
  if (media.nextAiringEpisode) {
    const d = new Date(media.nextAiringEpisode.airingAt * 1000);
    const hh = String(d.getHours()).padStart(2, "0"), mm = String(d.getMinutes()).padStart(2, "0");
    item.badges = [`Ep ${media.nextAiringEpisode.episode} · ${CAL_DAY_NAMES_SHORT[d.getDay()]} ${hh}:${mm}`];
  }
  return item;
}

async function calendarEpisodes(anilistId) {
  const idNum = parseInt(anilistId, 10);
  if (!Number.isInteger(idNum)) throw kino.error("not_found", "calendar: ID inválido");
  const gql = `query ($id: Int) { Media(id: $id) { ${ANILIST_FRAGMENT} } }`;
  const data = await anilistQuery(gql, { id: idNum });
  const media = data.Media;
  if (!media) throw kino.error("not_found", "Anime no encontrado en AniList");
  const title = media.title.romaji || media.title.english || media.title.native;

  // Try to find AniPM equivalent
  const match = await findAniPMByTitle(title, anilistId);
  if (match && match.slug) {
    try {
      const seriesData = await getAniPMSeries(match.slug);
      if (seriesData) {
        const base = await getAniPMBase();
        return buildAniPMEpisodesResponse(seriesData, match.slug, null, base);
      }
    } catch (_) {}
  }

  // Fallback: generate episodes from AniList
  const series = {
    title, poster: media.coverImage?.extraLarge, backdrop: media.bannerImage || media.coverImage?.extraLarge,
    overview: media.description ? media.description.replace(/<[^>]*>?/gm, "").trim() : "",
  };
  if (media.seasonYear) series.year = String(media.seasonYear);
  const followed = (await getCalFollows()).includes(String(anilistId));
  const actions = [{ season: 0, number: 0, ref: `cal:${anilistId}:toggle`,
    title: followed ? "❌ Quitar de mi lista" : "➕ Seguir en mi lista" }];
  const totalEps = Math.max(1, parseInt(media.episodes, 10) || 12);
  const latestAired = media.nextAiringEpisode ? media.nextAiringEpisode.episode - 1 : totalEps;
  const titleEnc = encodeURIComponent(title);
  const eps = [];
  for (let i = 1; i <= totalEps; i++) {
    const notAired = i > latestAired ? " (No emitido)" : "";
    eps.push({ season: 1, number: i, ref: `cal:${anilistId}:${i}:${titleEnc}`, title: `Episodio ${i}${notAired}` });
  }
  return { series, seasons: [
    { seasonNumber: 0, label: "Acciones", episodes: actions },
    { seasonNumber: 1, label: "Episodios", episodes: eps },
  ], episodes: [...actions, ...eps], totalSeasons: 2, totalEpisodes: totalEps };
}

async function calendarResolve(rest) {
  const parts = rest.split(":");
  const anilistId = parts[0], action = parts[1];
  if (action === "toggle") {
    await toggleCalFollow(anilistId);
    const followed = (await getCalFollows()).includes(anilistId);
    return { message: followed ? "Añadido a Mi Lista" : "Quitado de Mi Lista" };
  }
  const episodeNum = parseInt(action, 10);
  if (!Number.isInteger(episodeNum) || episodeNum < 1) throw kino.error("not_found", "Episodio inválido");
  const title = decodeURIComponent(parts.slice(2).join(":") || "");
  if (!title) throw kino.error("not_found", "Título vacío");

  // Find AniPM by title
  const match = await findAniPMByTitle(title, anilistId);
  if (!match || !match.slug) throw kino.error("not_found", `No encontrado en AniPM: ${title}`);

  return resolveAniPMInternal(match.slug, 1, episodeNum);
}

// ============================================================
// TOP SEMANAL
// ============================================================
async function fetchTopWeek() {
  if (cacheFresh(topWeekTs, TOP_CACHE_TTL_MS) && topWeekCache) return topWeekCache;
  try {
    const query = `query { Page(page: 1, perPage: ${TOP_LIMIT}) { media(type: ANIME, sort: TRENDING_DESC) { id title { romaji english native } description coverImage { extraLarge } bannerImage seasonYear } } }`;
    const data = await anilistQuery(query, {});
    const media = data.Page?.media || [];
    const items = media.map((m) => {
      const title = m.title.romaji || m.title.english || m.title.native;
      const it = {
        id: `anilist:${m.id}`, ref: `cal:${m.id}`, title, kind: "series",
        poster: m.coverImage?.extraLarge, backdrop: m.bannerImage || m.coverImage?.extraLarge,
      };
      if (m.description) it.overview = m.description.replace(/<[^>]*>?/gm, "").trim().slice(0, 300);
      if (m.seasonYear) it.year = String(m.seasonYear);
      return it;
    }).filter((it) => it.poster || it.backdrop);
    if (items.length === 0) throw new Error("empty");
    topWeekCache = items; topWeekTs = Date.now();
    return items;
  } catch (e) { log("topWeek failed:", e?.message); return []; }
}

// ============================================================
// ANISKIP
// ============================================================
async function resolveMalIdFromAniList(anilistId, showTitle) {
  if (_anilistIsBlocked()) return null;
  try {
    let query, variables;
    if (anilistId && Number.isInteger(Number(anilistId))) {
      query = "query ($id: Int) { Media(id: $id, type: ANIME) { idMal } }";
      variables = { id: Number(anilistId) };
    } else if (showTitle && typeof showTitle === "string" && showTitle.trim().length > 1) {
      query = "query ($search: String) { Media(search: $search, type: ANIME) { idMal } }";
      variables = { search: showTitle.trim() };
    } else return null;
    const data = await anilistQuery(query, variables);
    return data?.Media?.idMal || null;
  } catch (e) { log("resolveMalIdFromAniList failed:", e?.message); return null; }
}
async function fetchAniSkipSegments(malId, episode, durationMs) {
  if (!malId || !episode || episode <= 0) return [];
  const episodeLength = durationMs && durationMs > 0 ? Math.round(durationMs / 1000) : 0;
  const url = `${ANISKIP_API}/${encodeURIComponent(malId)}/${encodeURIComponent(episode)}` +
    `?types=op&types=ed&types=mixed-op&types=mixed-ed&types=recap&episodeLength=${episodeLength}`;
  let res;
  try { res = await limitedFetch(url, { headers: { Accept: "application/json" }, timeoutMs: ANISKIP_TIMEOUT_MS }); }
  catch (e) { log("AniSkip fetch failed:", e?.message); return []; }
  if (!res || !res.ok) return [];
  let data;
  try { data = await res.json(); } catch (_) { return []; }
  if (!data || !data.found || !Array.isArray(data.results)) return [];
  const segments = [];
  for (const item of data.results) {
    if (!item || !item.interval) continue;
    const { startTime, endTime } = item.interval;
    if (typeof startTime !== "number" || typeof endTime !== "number") continue;
    const startMs = Math.round(startTime * 1000), endMs = Math.round(endTime * 1000);
    if (startMs < 0 || endMs - startMs < 1000) continue;
    let type = null;
    if (item.skipType === "op" || item.skipType === "mixed-op") type = "intro";
    else if (item.skipType === "ed" || item.skipType === "mixed-ed") {
      if (startMs > 180000 || (durationMs && startMs > durationMs * 0.4)) type = "outro";
    } else if (item.skipType === "recap") type = "recap";
    if (type) segments.push({ type, startMs, endMs });
  }
  return segments;
}
function cleanSkipSegments(list, durationMs) {
  const validTypes = ["intro", "outro", "recap"];
  const knownDuration = Number.isInteger(durationMs) && durationMs > 0;
  const valid = [];
  for (const seg of list) {
    if (!seg || typeof seg !== "object") continue;
    if (!validTypes.includes(seg.type)) continue;
    if (!Number.isInteger(seg.startMs) || !Number.isInteger(seg.endMs)) continue;
    if (seg.startMs < 0) continue;
    let end = seg.endMs;
    if (knownDuration) { if (seg.startMs >= durationMs) continue; end = Math.min(end, durationMs); }
    if (end - seg.startMs < 1000) continue;
    valid.push({ type: seg.type, startMs: seg.startMs, endMs: end });
  }
  valid.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  const kept = [];
  for (const seg of valid) {
    if (kept.some((k) => k.type === seg.type && seg.startMs < k.endMs && k.startMs < seg.endMs)) continue;
    kept.push(seg);
    if (kept.length >= 10) break;
  }
  return kept;
}
export async function segments(query) {
  if (!query || typeof query !== "object") return [];
  if (!aniskipEnabled()) return [];
  if (_anilistIsBlocked()) return [];

  const queryIds = query.ids || {};
  const showIds = query.show?.ids || {};
  let malId = queryIds.mal || showIds.mal || null;
  const anilistId = queryIds.anilist || showIds.anilist || null;
  const title = query.show?.title || query.title || null;
  const kind = query.kind || null;
  let episode = typeof query.episode === "number" ? query.episode : null;
  const durationMs = query.durationMs && Number.isInteger(query.durationMs) && query.durationMs > 0 ? query.durationMs : null;

  if ((!episode || episode <= 0) && kind === "movie") episode = 1;
  if (!episode || episode <= 0) return [];

  if (!malId && (anilistId || title)) malId = await resolveMalIdFromAniList(anilistId, title);
  if (!malId) { log("segments: no se pudo resolver malId"); return []; }

  const rawSegments = await fetchAniSkipSegments(malId, episode, durationMs);
  return cleanSkipSegments(rawSegments, durationMs);
}

// ============================================================
// CONTINUAR VIENDO
// ============================================================
const CONTINUE_LIMIT = 15;
async function getContinueWatchingItems() {
  let items = [];
  if (typeof kino !== "undefined" && kino.progress && typeof kino.progress.list === "function") {
    try {
      let raw;
      try { raw = await kino.progress.list({ limit: CONTINUE_LIMIT }); } catch (_) { raw = await kino.progress.list(); }
      const progressItems = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.items) ? raw.items : []);
      if (progressItems.length > 0) {
        for (const p of progressItems) {
          if (!p) continue;
          let ref = null;
          if (p.resume && typeof p.resume === "object") ref = p.resume.ref || p.resume.slug || p.resume.id || null;
          if (!ref) ref = p.ref || p.id;
          if (!ref) continue;
          const item = {
            id: String(p.id || ref), ref: String(ref),
            title: String(p.title || "Sin título"), kind: p.kind || "series",
            poster: p.poster || "", backdrop: p.backdrop || p.poster || "",
          };
          if (p.label) item.badges = [String(p.label)];
          if (typeof p.fraction === "number" && p.fraction > 0 && p.fraction <= 1) item.progress = p.fraction;
          items.push(item);
        }
      }
    } catch (e) { log("kino.progress.list failed:", e?.message); }
  }
  if (items.length === 0) {
    try {
      const history = await getHistory();
      const entries = Object.entries(history || {})
        .filter(([_, v]) => v && typeof v.ts === "number")
        .sort((a, b) => b[1].ts - a[1].ts)
        .slice(0, CONTINUE_LIMIT);
      if (entries.length > 0) {
        const parsed = [];
        for (const [key, val] of entries) {
          const sep = key.lastIndexOf("_");
          if (sep <= 0) continue;
          const slug = key.substring(0, sep), epPart = key.substring(sep + 1);
          const dash = epPart.indexOf("-");
          let season = 1, episode = 1;
          if (dash >= 0) {
            season = parseInt(epPart.substring(0, dash), 10) || 1;
            episode = parseInt(epPart.substring(dash + 1), 10) || 1;
          } else episode = parseInt(epPart, 10) || 1;
          parsed.push({ slug, season, episode, ts: val.ts });
        }
        const uniqueSlugs = [...new Set(parsed.map((p) => p.slug))];
        const seriesMap = new Map();
        await parallelLimit(uniqueSlugs, 4, async (slug) => {
          try {
            const data = await getAniPMSeries(slug);
            if (data) seriesMap.set(slug, data);
          } catch (_) {}
        });
        for (const p of parsed) {
          const seriesData = seriesMap.get(p.slug);
          if (!seriesData) continue;
          const anime = seriesData.anime || seriesData;
          items.push({
            id: String(anime.id || p.slug),
            ref: `${p.slug}/${p.season}/${p.episode}`,
            title: anime.title || slugToTitle(p.slug),
            kind: "series",
            poster: anime.poster ? (anime.poster.startsWith("http") ? anime.poster : `${await getAniPMBase()}${anime.poster}`) : "",
            backdrop: anime.banner ? (anime.banner.startsWith("http") ? anime.banner : `${await getAniPMBase()}${anime.banner}`) : "",
            badges: [`T${p.season} E${p.episode}`],
          });
        }
      }
    } catch (e) { log("history fallback failed:", e?.message); }
  }
  return items;
}

// ============================================================
// ROW BUILDERS
// ============================================================
async function buildContinueWatchingRow() {
  try {
    const items = await getContinueWatchingItems();
    if (items.length === 0) return null;
    return { id: "continue", title: "Continuar viendo", titleEn: "Continue Watching", ref: "continue", items };
  } catch (e) { log("buildContinueWatchingRow error:", e?.message); return null; }
}
async function buildTopWeekRow() {
  const items = await fetchTopWeek();
  if (items.length === 0) return null;
  return { id: "top_week", title: "Top Semana", titleEn: "Weekly Top", ref: "top_week", numbered: true, items };
}
async function buildTodayRow() {
  try {
    const all = await fetchCalWeek();
    const media = filterByDay(all, new Date().getDay());
    if (media.length === 0) return null;
    const items = await Promise.all(media.slice(0, HOME_ROW_LIMIT).map(toCalendarItem));
    return { id: "today", title: "Hoy", titleEn: "Today", ref: "cal_hoy", items };
  } catch (e) { log("today failed:", e?.message); return null; }
}
async function buildCatalogRow(id, title, ref, genre) {
  let items = [];
  try {
    if (id === "eps") {
      const d = await loadHome();
      items = dedupe((d.latestEpisodes || []).map(mediaFromEpisode).filter(Boolean));
    } else if (id === "serie") {
      const res = await loadCatalog({}, 1);
      items = res.raw.filter((m) => !isMovieAV1(m)).map(toItem);
    } else {
      const p = await paramsFor(ref);
      if (p) items = (await loadCatalog(p, 1)).items;
      if (items.length === 0 && (id === "emi" || id === "latest" || id === "ord")) {
        const d = await loadHome();
        items = dedupe((d.latestEpisodes || []).map(mediaFromEpisode).filter(Boolean));
      }
    }
  } catch (e) { log("row", id, "failed:", e?.message); }
  if (items.length === 0) return null;
  let sliced = items.slice(0, HOME_ROW_LIMIT);
  if (id !== "eps") sliced = await enrichWithAniList(sliced);
  const row = { id, title, titleEn: title, items: sliced };
  if (ref) row.ref = ref;
  if (genre) row.genre = genre;
  return row;
}
async function buildCalendarDayRow(day) {
  try {
    const all = await fetchCalWeek();
    const media = filterByDay(all, day.dayIdx);
    if (media.length === 0) return null;
    const items = await Promise.all(media.slice(0, HOME_ROW_LIMIT).map(toCalendarItem));
    return { id: `cal_${day.slug}`, title: day.name, titleEn: day.name, ref: `cal_${day.slug}`, items };
  } catch (e) { log("cal", day.slug, "failed:", e?.message); return null; }
}

// ============================================================
// TABS / DEFS
// ============================================================
const TABS = [
  { id: "home",     label: "Inicio",     labelEn: "Home" },
  { id: "calendar", label: "Calendario", labelEn: "Calendar" },
  { id: "tv",       label: "TV",         labelEn: "TV" },
  { id: "movies",   label: "Películas",  labelEn: "Movies" },
  { id: "ovas",     label: "OVAs",       labelEn: "OVAs" },
  { id: "onas",     label: "ONAs",       labelEn: "ONAs" },
  { id: "specials", label: "Especiales", labelEn: "Specials" },
  { id: "genres",   label: "Géneros",    labelEn: "Genres" },
];
const HOME_ROW_DEFS = [
  { id: "continue", builder: "continue" },
  { id: "today",    builder: "today" },
  { id: "top_week", builder: "top_week" },
  { id: "emi",      title: "En Emisión",        builder: "catalog", ref: "emi" },
  { id: "eps",      title: "Últimos Episodios", builder: "catalog", ref: "eps" },
  { id: "latest",   title: "Últimos Agregados", builder: "catalog", ref: "latest" },
  { id: "ord",      title: "Populares",         builder: "catalog", ref: "ord" },
];
async function buildRowFromDef(def) {
  if (def.builder === "continue") return buildContinueWatchingRow();
  if (def.builder === "today") return buildTodayRow();
  if (def.builder === "top_week") return buildTopWeekRow();
  return buildCatalogRow(def.id, def.title, def.ref, def.genre);
}
async function buildHomeRows() { return await parallelLimitSettled(HOME_ROW_DEFS, 3, buildRowFromDef); }
async function buildCalendarRows() { return await parallelLimitSettled(CAL_WEEK, 3, buildCalendarDayRow); }
async function buildGenreRows() {
  const defs = Object.entries(MACRO_GENEROS).map(([name, slugs]) => ({
    id: `gen-${slugs[0]}`, title: name, builder: "catalog", ref: `gen:${slugs[0]}`, genre: "anime",
  }));
  return await parallelLimitSettled(defs, 4, buildRowFromDef);
}
async function rowsForTab(tab) {
  switch (tab) {
    case "home":     return buildHomeRows();
    case "calendar": return buildCalendarRows();
    case "tv":       return await parallelLimitSettled([{ id: "tv", title: "TV", builder: "catalog", ref: "tv" }], 1, buildRowFromDef);
    case "movies":   return await parallelLimitSettled([{ id: "movies", title: "Películas", builder: "catalog", ref: "peli" }], 1, buildRowFromDef);
    case "ovas":     return await parallelLimitSettled([{ id: "ovas", title: "OVAs", builder: "catalog", ref: "ova" }], 1, buildRowFromDef);
    case "onas":     return await parallelLimitSettled([{ id: "onas", title: "ONAs", builder: "catalog", ref: "ona" }], 1, buildRowFromDef);
    case "specials": return await parallelLimitSettled([{ id: "specials", title: "Especiales", builder: "catalog", ref: "especial" }], 1, buildRowFromDef);
    case "genres":   return buildGenreRows();
    default:         return [];
  }
}
async function buildHeroes(rows, max = 5) {
  const heroes = [], seen = new Set();
  const heroRows = rows.filter((r) => r.id !== "continue").slice(0, 5);
  for (const row of heroRows) {
    for (const it of row.items) {
      if (heroes.length >= max) break;
      const img = it.poster || it.backdrop;
      if (!img || seen.has(it.id) || !/^https?:/.test(img)) continue;
      seen.add(it.id);
      const h = { ref: it.ref || it.id, title: it.title, image: img, kind: it.kind };
      if (it.overview) h.text = String(it.overview).slice(0, 280);
      if (it.year) h.year = it.year;
      if (it.badges) h.badges = it.badges;
      heroes.push(h);
    }
    if (heroes.length >= max) break;
  }
  return heroes;
}
async function buildScreenRows(tab) {
  const rows = await rowsForTab(tab);
  return withVerifiedBackdrops(rows);
}

// ============================================================
// RENDER TREE (UI)
// ============================================================
const SIZES = [16, 24, 32, 40, 48, 64, 80, 96, 120, 160, 200, 240, 320, 400, 480, 560, 640];
const snap = (n) => SIZES.find((x) => x >= n) || SIZES[SIZES.length - 1];

function wordmark() {
  if (!LOGO_BASE64 || LOGO_BASE64.length < 50 || LOGO_BASE64.includes("aqui")) {
    return { type: "Icon", name: "movie", color: "primary", size: 32 };
  }
  return {
    type: "Image", key: "logoIcon", url: LOGO_BASE64, aspect: "1:1", fit: "contain",
    h: 32, w: 32, alt: "AniPM", altEn: "AniPM",
    fallback: { type: "Icon", name: "movie" },
  };
}
function iconButton(key, icon, es, en, onPressed) {
  return { type: "IconButton", key, icon, labelText: es, labelTextEn: en, tooltip: es, tooltipEn: en, onPressed };
}
function appBar(tab, isSettings) {
  let backPress;
  if (isSettings) backPress = { route: { pop: true } };
  else if (tab === "home") backPress = { go: { close: true } };
  else backPress = "tab.home";
  return {
    type: "AppBar", mergeWithKinoBar: true, dense: true, divider: false,
    leading: {
      type: "IconButton", key: "backBtn", icon: "arrow_back",
      labelText: (tab === "home" && !isSettings) ? "Cerrar" : "Atrás",
      labelTextEn: (tab === "home" && !isSettings) ? "Close" : "Back",
      onPressed: backPress,
    },
    title: { type: "Row", crossAxisAlignment: "center", children: [wordmark()] },
    actions: [
      iconButton("searchBtn", "search", "Buscar", "Search", { go: { search: { q: "" } } }),
      iconButton("refreshBtn", "refresh", "Recargar", "Reload", "refreshCatalog"),
      iconButton("settingsBtn", "settings", "Ajustes", "Settings", "openSettings"),
    ],
  };
}
function tabsNode(tab) {
  return {
    type: "TabBar", key: "mainTabs", onChanged: "tab", value: tab, divider: false,
    tabs: TABS.map((t) => ({ value: t.id, label: t.label, labelEn: t.labelEn })),
  };
}
function headerNode(tab) {
  return {
    type: "Row", key: "customHeader", gap: 16, crossAxisAlignment: "center",
    padding: { start: 16, end: 16, top: 8, bottom: 8 },
    children: [{ type: "Row", flex: 1, children: [tabsNode(tab)] }],
  };
}
function heroSlide(h, i) {
  const titleGo = { go: { title: { ref: h.ref, kind: h.kind, title: h.title } } };
  const playGo  = { go: { play:  { ref: h.ref, kind: h.kind, title: h.title } } };
  return {
    type: "heroCard", key: `slide-${i}`, h: 380, title: h.title, text: h.text, image: h.image,
    buttons: [
      { type: "ElevatedButton", key: `splay-${i}`, icon: "play", labelText: "Ver ahora", labelTextEn: "Watch now", onPressed: playGo },
      { type: "ElevatedButton", key: `sinfo-${i}`, icon: "info", labelText: "Más info", labelTextEn: "More info", onPressed: titleGo },
    ],
  };
}
function heroCarousel(heroes) {
  if (heroes.length === 0) return { type: "Spacer", key: "heroGap", h: 56 };
  const slides = heroes.map((h, i) => heroSlide(h, i));
  if (slides.length === 1) return slides[0];
  return { type: "PageView", key: "hero", autoPlayMs: 6000, children: slides };
}
function top10Node(items) {
  const posterW = 110, posterH = 165;
  const cellW = snap(posterW), cellH = snap(posterH);
  const cell = (c, i) => {
    const isTop3 = i < 3;
    const colors = ["#FFD700", "#C0C0C0", "#CD7F32"];
    const bgColor = isTop3 ? colors[i] : "#1a1428CC";
    const textColor = isTop3 ? "#000000" : "#8BC34A";
    return {
      type: "Stack", key: "top-" + c.id, w: cellW, h: cellH,
      onTap: { go: { search: { q: c.title } } },
      children: [
        { type: "Image", key: "topPoster-" + c.id, url: c.poster || c.backdrop, aspect: "2:3", fit: "cover",
          w: cellW, h: cellH, radius: "medium", alt: c.title, altEn: c.title, positioned: { left: 0, top: 0 } },
        { type: "Column", key: "numBox-" + c.id, positioned: { left: 6, bottom: 6 }, background: bgColor,
          radius: "small", padding: { start: 10, end: 10, top: 0, bottom: 0 },
          children: [
            { type: "Text", key: "topN-" + c.id, style: "hero", bold: true,
              fontFamily: "Impact, Arial Black, sans-serif", color: textColor,
              text: String(i + 1), textEn: String(i + 1) }
          ] }
      ]
    };
  };
  return {
    type: "Column", key: "top10", gap: 8, children: [
      { type: "Text", key: "top10Title", style: "h5", bold: true, text: "Top 10 de la semana", textEn: "This week's Top 10" },
      { type: "SingleChildScrollView", key: "top10Row", direction: "horizontal", gap: 16, children: items.map(cell) }
    ]
  };
}
function railNode(row) {
  if (row.id === "top_week") return top10Node(row.items);
  const rail = { type: "titleRail", key: `rail-${row.id}`, title: row.title, titleEn: row.titleEn || row.title, items: row.items };
  if (row.ref) rail.ref = row.ref;
  return rail;
}
function errorTree(tab, err) {
  const msg = (err && (err.message || err.code)) || "Error de carga";
  return { type: "Scaffold", appBar: appBar(tab, false), onBack: tab !== "home" ? { state: { tab: "home" } } : { go: { close: true } },
    body: { type: "Column", key: "main", children: [
      headerNode(tab),
      { type: "MaterialBanner", key: "err", role: "error", text: `No pudimos cargar "${tab}".`, textEn: `We couldn't load "${tab}".`, action: { label: "Reintentar", labelEn: "Retry", onTap: "retry" } },
      { type: "Text", key: "errmsg", style: "caption", color: "muted", text: msg, textEn: msg, padding: 16 },
    ] } };
}
function fullTree(tab, rows, heroes) {
  return { type: "Scaffold", appBar: appBar(tab, false), onBack: tab !== "home" ? { state: { tab: "home" } } : { go: { close: true } },
    body: { type: "Column", key: "main", children: [
      headerNode(tab),
      { type: "SingleChildScrollView", key: "scroll", flex: 1, children: [
        heroCarousel(heroes),
        { type: "Column", key: "rows", gap: 24, padding: { start: 16, end: 16, bottom: 32 }, children: rows.map(railNode) },
      ] },
    ] } };
}
function settingsTree() {
  return { type: "Scaffold", appBar: appBar("home", true), onBack: { route: { pop: true } },
    body: { type: "SingleChildScrollView", key: "settings-scroll", children: [
      { type: "Column", key: "settings-col", padding: 24, gap: 16, children: [{ type: "settings", key: "form" }] },
    ] } };
}

// ============================================================
// SCREEN / SECTION / HOME
// ============================================================
function validTab(id) { return TABS.some((t) => t.id === id) ? id : "home"; }
export async function screen(ctx) {
  const c = ctx || {}; const st = c.state || {}; const route = c.route || {};
  if (route.name === "settings") return settingsTree();
  const tab = validTab(st.tab || (route.args && route.args.tab) || "home");
  try {
    const rows = await buildScreenRows(tab);
    if (!rows || rows.length === 0) return errorTree(tab, new Error("Sin resultados para " + tab));
    const heroes = await buildHeroes(rows, tab === "calendar" ? 3 : 5);
    return fullTree(tab, rows, heroes);
  } catch (e) { log("screen error:", e?.message); return errorTree(tab, e); }
}
export async function section(arg) { return screen(arg); }
export async function home() {
  const rows = await buildScreenRows("home");
  if (rows.length === 0) throw kino.error("unavailable", "home: no rows");
  return rows;
}

// ============================================================
// SCREEN EVENT
// ============================================================
export async function screenEvent(ev) {
  const e = ev || {}; const n = String(e.name || "");
  const s = e.state || {}; const current = validTab(s.tab || "home");
  if (n === "tab" || n === "nav") {
    const target = validTab(e.value || "home");
    if (target === current) return null;
    return { state: { ...s, tab: target } };
  }
  if (n.startsWith("tab.")) {
    const target = validTab(n.slice(4));
    if (target === current) return null;
    return { state: { ...s, tab: target } };
  }
  if (n === "refreshCatalog" || n === "retry") {
    clearInMemoryCaches();
    return { state: { ...s, _r: Date.now() } };
  }
  if (n === "openSettings") return { route: { push: "settings" } };
  return null;
}

// ============================================================
// BROWSE
// ============================================================
async function calendarBrowse(ref) {
  const slug = ref.replace("cal_", "");
  let media;
  if (slug === "mi_lista") {
    const rawIds = await getCalFollows();
    const ids = rawIds.map((x) => parseInt(x, 10)).filter(Number.isInteger);
    if (ids.length === 0) return { items: [] };
    const query = `query ($ids: [Int]) { Page(page: 1, perPage: 50) { media(id_in: $ids, type: ANIME) { ${ANILIST_FRAGMENT} } } }`;
    const data = await anilistQuery(query, { ids });
    media = data.Page?.media || [];
  } else if (slug === "hoy") {
    media = filterByDay(await fetchCalWeek(), new Date().getDay());
  } else {
    const day = CAL_WEEK.find((d) => d.slug === slug);
    if (!day) throw kino.error("not_found", "Día inválido: " + slug);
    media = filterByDay(await fetchCalWeek(), day.dayIdx);
  }
  return { items: (await Promise.all(media.map(toCalendarItem))).slice(0, PAGE_LIMIT) };
}
async function browseWithFallback(r, page) {
  const p = await paramsFor(r);
  if (p) {
    const res = await loadCatalog(p, page);
    return { items: await enrichWithAniList(res.items), next: page < res.totalPages ? String(page + 1) : undefined };
  }
  if (r === "emi" || r === "ord" || r === "latest") {
    try {
      const d = await loadHome();
      const items = dedupe((d.latestEpisodes || []).map(mediaFromEpisode).filter(Boolean)).slice(0, PAGE_LIMIT);
      if (items.length > 0) return { items: await enrichWithAniList(items) };
    } catch (e) { log("browse fallback", r, "failed:", e?.message); }
    const res = await loadCatalog({}, page);
    const nonMovie = res.raw.filter((m) => !isMovieAV1(m)).map(toItem).slice(0, PAGE_LIMIT);
    return { items: await enrichWithAniList(dedupe(nonMovie)), next: page < res.totalPages ? String(page + 1) : undefined };
  }
  throw kino.error("unavailable", "browse: filter not supported " + r);
}
export async function browse(ref, cursor) {
  const r = String(ref);
  if (r.startsWith("cal_")) return calendarBrowse(r);
  if (r === "top_week") return { items: (await fetchTopWeek()).slice(0, PAGE_LIMIT) };
  if (r === "continue") return { items: await getContinueWatchingItems() };
  const page = Math.max(1, parseInt(cursor, 10) || 1);
  let res;
  if (r === "eps") {
    const d = await loadHome();
    const items = dedupe((d.latestEpisodes || []).map(mediaFromEpisode).filter(Boolean)).slice(0, PAGE_LIMIT);
    return { items };
  }
  if (r === "serie") {
    res = await loadCatalog({}, page);
    res.items = res.raw.filter((m) => !isMovieAV1(m)).map(toItem);
    const items = dedupe(res.items).slice(0, PAGE_LIMIT);
    return { items: await enrichWithAniList(items), next: page < res.totalPages ? String(page + 1) : undefined };
  }
  return await browseWithFallback(r, page);
}