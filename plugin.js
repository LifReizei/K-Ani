// AniPM Revamp — v1.0.0
// Estructura basada en animeav1-revamp v4.6.1 + exportaciones screen / screenEvent / section

const DOMAIN_LIST = [
  "anipm.pk",
  "ani.nz",
  "ani.vg",
  "ani.pm",
  "anipm.net",
  "anipm.org",
  "anipm.xyz",
  "anipm.live",
  "anipm.online",
];
const SETTLAR_EMBED_HOST = "https://embed.settlar.io";
const ANILIST_URL = "https://graphql.anilist.co";
const ANISKIP_API = "https://api.aniskip.com/v2/skip-times";
const BROWSER_UA =
  "Mozilla/5.0 (Linux; Android 11) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const HOME_ROW_LIMIT = 8;
const TOP_LIMIT = 10;
const CONTINUE_LIMIT = 15;
const CACHE_TTL_MS = 30 * 60 * 1000;
const TOP_CACHE_TTL_MS = 30 * 60 * 1000;
const BASE_PROBE_TTL_MS = 10 * 60 * 1000;
const DEBUG = false;

// ---- Optimización ----
const FETCH_DEFAULT_TIMEOUT_MS = 10000;
const FETCH_CRITICAL_TIMEOUT_MS = 15000;
const MAX_CONCURRENT_FETCHES = 8;
const ANILIST_TIMEOUT_MS = 7000;
const ANILIST_BLOCK_MS = 30000;
const ANILIST_FAIL_THRESHOLD = 2;
const ANISKIP_TIMEOUT_MS = 6000;

function log(...args) {
  if (!DEBUG) return;
  try {
    kino.log("[anipm]", ...args);
  } catch (_) {}
}

// ---------- Request limiter ----------
let _activeFetches = 0;
const _fetchQueue = [];
async function _acquireFetchSlot() {
  if (_activeFetches < MAX_CONCURRENT_FETCHES) {
    _activeFetches++;
    return;
  }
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
  try {
    return await kino.fetch(url, options);
  } finally {
    _releaseFetchSlot();
  }
}

// ---------- Circuit breaker AniList ----------
let _anilistBlockedUntil = 0;
let _anilistFailStreak = 0;
function _anilistIsBlocked() {
  return Date.now() < _anilistBlockedUntil;
}
function _anilistRecordFailure() {
  _anilistFailStreak++;
  if (_anilistFailStreak >= ANILIST_FAIL_THRESHOLD) {
    _anilistBlockedUntil = Date.now() + ANILIST_BLOCK_MS;
    _anilistFailStreak = 0;
    log("AniList circuit breaker ABIERTO por", ANILIST_BLOCK_MS, "ms");
  }
}
function _anilistRecordSuccess() {
  _anilistFailStreak = 0;
}

// ---------- Config ----------
function getConfig(key) {
  if (typeof kino !== "undefined" && kino.config?.get)
    return kino.config.get(key);
  if (typeof kino !== "undefined" && typeof kino.getSetting === "function")
    return kino.getSetting(key);
  return undefined;
}
function getEffectiveConfig() {
  const profile = getConfig("device_profile") || "auto";
  const manifest =
    typeof kino !== "undefined" && kino.manifest ? kino.manifest : null;
  if (
    profile !== "auto" &&
    profile !== "custom" &&
    manifest?.profiles?.[profile]
  ) {
    return {
      ...manifest.profiles[profile],
      domain: getConfig("domain") || "auto",
      cache_enabled: true,
      locked: true,
    };
  }
  return {
    audio: getConfig("audio") || "sub",
    domain: getConfig("domain") || "auto",
    cache_enabled: true,
    locked: false,
    anilist_enrich: getConfig("anilist_enrich") !== false,
    enable_aniskip: getConfig("enable_aniskip") !== false,
  };
}
function anilistEnrichEnabled() {
  try {
    const v = getConfig("anilist_enrich");
    return v === undefined ? true : !!v;
  } catch (_) {
    return true;
  }
}
function aniskipEnabled() {
  try {
    const v = getConfig("enable_aniskip");
    return v === undefined ? true : !!v;
  } catch (_) {
    return true;
  }
}

// ---------- Dynamic base domain ----------
let _baseCache = null;
let _baseCacheTs = 0;

async function _probeDomain(domain) {
  try {
    const r = await kino.fetch(
      `https://${domain}/api/anime/home-feed?content=3`,
      {
        headers: { "User-Agent": BROWSER_UA, Accept: "application/json" },
        timeoutMs: 5000,
      }
    );
    if (!r.ok) return false;
    const body = await r.json();
    return body && typeof body === "object";
  } catch (_) {
    return false;
  }
}

async function getBase() {
  const pref = getConfig("domain") || "auto";
  if (pref !== "auto") return `https://${pref}`;
  if (_baseCache && Date.now() - _baseCacheTs < BASE_PROBE_TTL_MS) {
    return _baseCache;
  }
  for (const d of DOMAIN_LIST) {
    if (await _probeDomain(d)) {
      _baseCache = `https://${d}`;
      _baseCacheTs = Date.now();
      return _baseCache;
    }
  }
  _baseCache = `https://${DOMAIN_LIST[0]}`;
  _baseCacheTs = Date.now();
  return _baseCache;
}

// ---------- API fetch ----------
async function apiFetch(path, options = {}) {
  await _acquireFetchSlot();
  try {
    const base = await getBase();
    const url = path.startsWith("http") ? path : `${base}/api/anime${path}`;
    const r = await kino.fetch(url, {
      headers: {
        "User-Agent": BROWSER_UA,
        Accept: "application/json",
        Referer: base + "/",
        ...(options.headers || {}),
      },
      timeoutMs: options.timeoutMs || FETCH_DEFAULT_TIMEOUT_MS,
      ...options,
    });
    if (r.status === 429)
      throw kino.error("rate_limited", `API 429: ${path}`);
    if (r.status === 403)
      throw kino.error(
        "unavailable",
        `API 403 (Cloudflare/IP bloqueada): ${path}`
      );
    if (r.status === 404)
      throw kino.error("not_found", `API 404: ${path}`);
    if (!r.ok)
      throw kino.error("unavailable", `API ${r.status}: ${path}`);
    return await r.json();
  } finally {
    _releaseFetchSlot();
  }
}

// ---------- Cachés ----------
const paramCache = new Map();
let homeCache = null;
let homeCacheTs = 0;
let topWeekCache = null;
let topWeekTs = 0;
let calWeekPromise = null;
let calWeekTs = 0;
const anilistMediaCache = new Map();
const anilistImageCache = new Map();
const rowsMemoryCache = new Map();

function cacheFresh(ts, ttl = CACHE_TTL_MS) {
  return ts && Date.now() - ts < ttl;
}
function clearInMemoryCaches() {
  homeCache = null;
  homeCacheTs = 0;
  topWeekCache = null;
  topWeekTs = 0;
  calWeekPromise = null;
  calWeekTs = 0;
  paramCache.clear();
  anilistMediaCache.clear();
  anilistImageCache.clear();
  rowsMemoryCache.clear();
  _anilistFailStreak = 0;
  _anilistBlockedUntil = 0;
  _baseCache = null;
  _baseCacheTs = 0;
}

// ---------- Persistencia ----------
async function saveProgress(slug, epId, time, media) {
  if (!slug || epId === undefined || epId === null) return;
  const t = Number(time);
  if (!Number.isFinite(t) || t < 0) return;

  const storage = (await kino.storage.get("history")) || {};
  storage[`${slug}_${epId}`] = { time: t, ts: Date.now() };
  await kino.storage.set("history", storage);

  try {
    if (
      typeof kino !== "undefined" &&
      kino.progress &&
      typeof kino.progress.set === "function"
    ) {
      const parts = String(epId).split("-");
      const season = parts[0] || "1";
      const episode = parts[1] || "1";
      const id = `${slug}:${epId}`;
      const ref = `${slug}/${season}/${episode}`;
      const title = (media && media.title) || slug;
      const label = `T${season} E${episode}`;
      const poster = (media && media.poster) || undefined;

      let alreadyRegistered = false;
      try {
        const raw = await kino.progress.list();
        const existing = Array.isArray(raw)
          ? raw
          : raw && Array.isArray(raw.items)
          ? raw.items
          : [];
        alreadyRegistered = existing.some(
          (e) =>
            e &&
            (e.id === id || (e.resume && e.resume.ref === ref))
        );
      } catch (_) {}

      if (!alreadyRegistered) {
        const payload = {
          id,
          fraction: 0.05,
          title,
          label,
          resume: {
            ref,
            slug,
            season: parseInt(season, 10) || 1,
            episode: parseInt(episode, 10) || 1,
          },
        };
        if (poster) payload.poster = poster;
        await kino.progress.set(payload);
        log("Registrado en kino.progress:", id);
      }
    }
  } catch (e) {
    log("kino.progress.set failed:", e?.message);
  }
}

async function getHistory(slug) {
  const storage = (await kino.storage.get("history")) || {};
  if (!slug) return storage;
  const prefix = `${slug}_`;
  const out = {};
  for (const k of Object.keys(storage))
    if (k.startsWith(prefix)) out[k] = storage[k];
  return out;
}

async function clearCache() {
  try {
    clearInMemoryCaches();
    if (kino.storage?.remove) {
      await kino.storage.remove("catalog_cache");
      await kino.storage.remove("embeds_cache");
      await kino.storage.remove("anipm_rows_cache");
    }
  } catch (e) {
    log("clearCache error:", e?.message);
  }
}

function resetHosts() {
  try {
    if (typeof kino.resetHostApprovals === "function")
      kino.resetHostApprovals();
  } catch (e) {
    log("resetHosts error:", e?.message);
  }
}

export { clearCache, resetHosts, getHistory, saveProgress };

// ---------- Items ----------
function isMovie(anime) {
  return (
    anime.format?.toLowerCase() === "movie" ||
    anime.type?.toLowerCase() === "movie"
  );
}

function toItem(anime, base) {
  const id = String(anime.id);
  const movie = isMovie(anime);
  const item = {
    id,
    ref: anime.slug || anime.routeId || id,
    title: anime.title || anime.native || "Sin título",
    kind: movie ? "movie" : "series",
    poster: anime.poster
      ? anime.poster.startsWith("http")
        ? anime.poster
        : `${base}${anime.poster}`
      : undefined,
    backdrop: anime.banner
      ? anime.banner.startsWith("http")
        ? anime.banner
        : `${base}${anime.banner}`
      : undefined,
    genres: anime.genres || (anime.genre ? [anime.genre] : ["Anime"]),
  };
  if (anime.synopsis || anime.description) {
    item.overview = String(anime.synopsis || anime.description).trim();
  }
  if (anime.year) item.year = String(anime.year);
  const extIds = {};
  if (anime.malId && /^\d+$/.test(String(anime.malId)))
    extIds.mal = String(anime.malId);
  if (anime.anilistId && /^\d+$/.test(String(anime.anilistId)))
    extIds.anilist = String(anime.anilistId);
  if (Object.keys(extIds).length > 0) item.ids = extIds;
  return item;
}

// ---------- AniList helpers ----------
async function anilistQuery(query, variables) {
  if (_anilistIsBlocked())
    throw new Error("AniList temporarily blocked by circuit breaker");
  let r;
  try {
    r = await limitedFetch(ANILIST_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": BROWSER_UA,
      },
      body: JSON.stringify({ query, variables }),
      timeoutMs: ANILIST_TIMEOUT_MS,
    });
  } catch (e) {
    _anilistRecordFailure();
    throw new Error("AniList fetch: " + (e?.message || "error"));
  }
  if (r.status === 429) {
    _anilistRecordFailure();
    throw new Error("AniList HTTP 429");
  }
  if (!r.ok) throw new Error("AniList HTTP " + r.status);
  _anilistRecordSuccess();
  return (await r.json()).data;
}

async function resolveAniListImagesBatch(items) {
  if (!anilistEnrichEnabled()) return new Map();
  if (_anilistIsBlocked()) return new Map();

  const result = new Map();
  const toFetch = [];
  for (const it of items) {
    if (!it?.ref || !it?.title) continue;
    const cached = anilistImageCache.get(it.ref);
    if (cached && cacheFresh(cached.ts)) {
      if (cached.poster) result.set(it.ref, cached);
    } else {
      toFetch.push(it);
    }
  }
  if (toFetch.length === 0) return result;

  const CHUNK = 15;
  for (let i = 0; i < toFetch.length; i += CHUNK) {
    if (_anilistIsBlocked()) break;
    const chunk = toFetch.slice(i, i + CHUNK);
    const aliases = chunk
      .map(
        (it, idx) =>
          `m${idx}: Media(search: ${JSON.stringify(
            String(it.title).trim()
          )}, type: ANIME) { id coverImage { extraLarge large } bannerImage }`
      )
      .join("\n  ");
    const query = `query {\n  ${aliases}\n}`;

    try {
      const data = await anilistQuery(query, {});
      if (!data) continue;
      for (let idx = 0; idx < chunk.length; idx++) {
        const m = data[`m${idx}`];
        const it = chunk[idx];
        if (
          m &&
          (m.coverImage?.extraLarge ||
            m.coverImage?.large ||
            m.bannerImage)
        ) {
          const entry = {
            poster:
              m.coverImage?.extraLarge ||
              m.coverImage?.large ||
              null,
            backdrop:
              m.bannerImage ||
              m.coverImage?.extraLarge ||
              m.coverImage?.large ||
              null,
            anilistId: m.id,
            ts: Date.now(),
          };
          anilistImageCache.set(it.ref, entry);
          if (entry.poster) result.set(it.ref, entry);
        } else {
          anilistImageCache.set(it.ref, {
            poster: null,
            backdrop: null,
            ts: Date.now(),
          });
        }
      }
    } catch (e) {
      log("resolveAniListImagesBatch chunk error:", e?.message);
    }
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
      if (imgs && imgs.poster)
        return {
          ...it,
          poster: imgs.poster,
          backdrop: imgs.backdrop || imgs.poster,
        };
      return it;
    });
  } catch (e) {
    log("enrichWithAniList error:", e?.message);
    return items;
  }
}

// ---------- Search ----------
export async function search(query) {
  const tries = [
    query.q,
    query.originalTitle,
    ...(query.altTitles || []),
  ]
    .map((s) => (s || "").trim())
    .filter((s, i, all) => s && all.indexOf(s) === i);

  const base = await getBase();
  for (const q of tries) {
    const data = await apiFetch(`/search?q=${encodeURIComponent(q)}`);
    const items = (data.items || data.results || []).map((a) =>
      toItem(a, base)
    );
    if (items.length === 0) continue;
    const seen = new Set();
    const unique = items.filter(
      (it) => !seen.has(it.id) && seen.add(it.id)
    );
    if (query.type === "movie" || query.type === "series") {
      unique.sort(
        (a, b) =>
          (a.kind === query.type ? 0 : 1) -
          (b.kind === query.type ? 0 : 1)
      );
    }
    return await enrichWithAniList(unique.slice(0, 100));
  }
  return [];
}

// ---------- Browse ----------
export async function browse(params = {}) {
  const base = await getBase();
  const sort = params.sort || "trending";
  const page = params.page || 1;
  const qs = new URLSearchParams({ sort, page: String(page) });
  ["genre", "year", "status", "format", "avail"].forEach((k) => {
    if (params[k]) qs.set(k, params[k]);
  });

  const cacheKey = `browse:${qs.toString()}`;
  if (paramCache.has(cacheKey)) {
    const entry = paramCache.get(cacheKey);
    if (entry && cacheFresh(entry.ts)) return entry.data;
  }

  const data = await apiFetch(`/browse?${qs.toString()}`);
  const items = (data.items || data.results || []).map((a) =>
    toItem(a, base)
  );
  paramCache.set(cacheKey, { ts: Date.now(), data: items });
  return items;
}

// ---------- Home (API simple) ----------
export async function home() {
  if (cacheFresh(homeCacheTs) && homeCache) return homeCache;
  const base = await getBase();
  const sections = [];

  try {
    const data = await apiFetch("/home");
    const spotlight =
      data.spotlight || data.featured || data.spot || data.banner || null;
    if (Array.isArray(spotlight) && spotlight.length > 0) {
      sections.push({
        title: "Destacados",
        items: spotlight.slice(0, 10).map((a) => toItem(a, base)),
      });
    }
  } catch (_) {}

  try {
    const data = await apiFetch("/browse?sort=popular&page=1");
    const items = (data.items || data.results || []).map((a) =>
      toItem(a, base)
    );
    if (items.length > 0) {
      sections.push({ title: "Populares", items: items.slice(0, 20) });
    }
  } catch (_) {}

  try {
    const data = await apiFetch("/latest-episodes?page=1");
    const items = (data.items || data.results || []).map((a) =>
      toItem(a, base)
    );
    if (items.length > 0) {
      sections.push({
        title: "Últimos episodios",
        items: items.slice(0, 20),
      });
    }
  } catch (_) {}

  homeCache = sections;
  homeCacheTs = Date.now();
  return sections;
}

// ---------- Episodes ----------
export async function episodes(ref) {
  const base = await getBase();
  const r = String(ref);
  if (r.startsWith("cal:")) return calendarEpisodes(r.slice(4));

  const slug = r.split("/")[0];
  let seriesData;
  const numericTail = slug.split("-").pop();

  if (/^\d+$/.test(numericTail)) {
    try {
      seriesData = await apiFetch(`/series/${numericTail}`);
    } catch (_) {}
  }

  if (!seriesData) {
    const s = await apiFetch(`/search?q=${encodeURIComponent(slug)}`);
    const found = (s.items || s.results || []).find(
      (a) =>
        a.slug === slug ||
        a.routeId === slug ||
        String(a.id) === numericTail
    );
    if (!found)
      throw kino.error("not_found", `Episodios: no se encontró ${ref}`);
    seriesData = await apiFetch(`/series/${found.id}`);
  }

  const anime = seriesData.anime || seriesData;
  const rawEps = seriesData.episodes || [];
  if (rawEps.length === 0)
    throw kino.error("not_found", "episodes: none for " + slug);

  const extIds = {};
  if (anime.malId) extIds.mal = String(anime.malId);
  if (anime.anilistId) extIds.anilist = String(anime.anilistId);

  const series = {
    title: anime.title,
    poster: anime.poster
      ? anime.poster.startsWith("http")
        ? anime.poster
        : `${base}${anime.poster}`
      : undefined,
    backdrop: anime.banner
      ? anime.banner.startsWith("http")
        ? anime.banner
        : `${base}${anime.banner}`
      : undefined,
  };
  if (Object.keys(extIds).length > 0) series.ids = extIds;
  if (anime.synopsis) series.overview = String(anime.synopsis).trim();
  if (anime.year) series.year = String(anime.year);

  const seasonsMap = new Map();
  for (const ep of rawEps) {
    const seasonNum = ep.season || 1;
    const epNum = ep.number || ep.epNumber || ep.ep || 1;
    if (!seasonsMap.has(seasonNum)) seasonsMap.set(seasonNum, []);
    const still = ep.still
      ? ep.still.startsWith("http")
        ? ep.still
        : `${base}${ep.still}`
      : undefined;
    const epItem = {
      season: seasonNum,
      number: epNum,
      originalNumber: epNum,
      ref: `${anime.slug || anime.id}/${seasonNum}/${epNum}`,
      title: ep.title || `Episodio ${epNum}`,
      overview: ep.description || null,
      still,
    };
    if (Object.keys(extIds).length > 0) epItem.ids = extIds;
    seasonsMap.get(seasonNum).push(epItem);
  }

  const seasons = Array.from(seasonsMap.keys())
    .sort((a, b) => a - b)
    .map((sNum) => ({
      seasonNumber: sNum,
      label: `Temporada ${sNum}`,
      episodes: seasonsMap
        .get(sNum)
        .sort((a, b) => a.number - b.number),
    }));

  const allEpisodes = [];
  seasons.forEach((s) => allEpisodes.push(...s.episodes));

  return {
    series,
    seasons,
    episodes: allEpisodes,
    totalSeasons: seasons.length,
    totalEpisodes: allEpisodes.length,
  };
}

// ---------- Settlar Resolve ----------
export async function resolve(a, b, c) {
  const first = String(a || "");
  if (first.startsWith("cal:")) return calendarResolve(first.slice(4));

  let slug, season, episode;
  if (b === undefined && c === undefined && first.includes("/")) {
    const parts = first.split("/").filter(Boolean);
    slug = parts[0];
    if (parts.length >= 3) {
      season = parts[1];
      episode = parts[2];
    } else if (parts.length === 2) {
      season = "1";
      episode = parts[1];
    } else {
      season = "1";
      episode = "1";
    }
  } else {
    slug = first;
    season = b;
    episode = c;
  }

  const cfg = getEffectiveConfig();
  const base = await getBase();
  const numericId = slug.split("-").pop();
  if (!/^\d+$/.test(numericId)) {
    throw kino.error(
      "not_found",
      `Resolve: no se pudo extraer ID de ${slug}`
    );
  }
  const epNum = String(episode || "1");
  const lang = cfg.audio === "dub" ? "dub" : "sub";

  // 1) Bootstrap
  const boot = await apiFetch(
    `/playback-bootstrap/settlar/${numericId}?ep=${epNum}&lang=${lang}`
  );
  const selection = boot.settlarSelection;
  if (!selection) {
    throw kino.error(
      "unavailable",
      "Settlar: bootstrap no devolvió settlarSelection"
    );
  }

  // 2) Session
  const session = await apiFetch(
    `/settlar/session?selection=${encodeURIComponent(
      selection
    )}&provider=anipm&ep=${epNum}&channel=${lang}&telemetry=0`
  );
  const embedUrl = session.embedUrl;
  if (!embedUrl) {
    throw kino.error("unavailable", "Settlar: session no devolvió embedUrl");
  }

  // 3) Embed session
  const u = new URL(embedUrl);
  const token = u.searchParams.get("t");
  if (!token) {
    throw kino.error("unavailable", "Settlar: embedUrl sin token 't'");
  }

  const sessionData = await apiFetch(
    `${SETTLAR_EMBED_HOST}/api/embed/session?t=${encodeURIComponent(
      token
    )}`,
    {
      headers: {
        "User-Agent": BROWSER_UA,
        Referer: base + "/",
        Origin: base,
      },
    }
  );
  const source = sessionData.source || sessionData.file;
  if (!source) {
    throw kino.error(
      "unavailable",
      "Settlar: sesión sin fuente de video"
    );
  }

  const mime = source.includes(".m3u8")
    ? "application/vnd.apple.mpegurl"
    : "video/mp4";
  const headers = {
    "User-Agent": BROWSER_UA,
    Referer: SETTLAR_EMBED_HOST + "/",
    Origin: base,
  };
  if (sessionData.keyProof) {
    headers["X-Settlar-Key-Proof"] = sessionData.keyProof;
  }

  try {
    await saveProgress(
      slug,
      `${season || 1}-${epNum}`,
      0,
      { title: slug }
    );
  } catch (_) {}

  return {
    url: source,
    mime,
    headers,
    captions: sessionData.captions || sessionData.tracks || undefined,
    expiresInSeconds: 3600,
  };
}

// ---------- AniList Calendar ----------
const ANILIST_FRAGMENT = `id title { romaji english native } description coverImage { extraLarge } bannerImage episodes nextAiringEpisode { episode airingAt } seasonYear format`;
const CAL_WEEK = [
  { slug: "lunes", name: "Lunes", dayIdx: 1 },
  { slug: "martes", name: "Martes", dayIdx: 2 },
  { slug: "miercoles", name: "Miércoles", dayIdx: 3 },
  { slug: "jueves", name: "Jueves", dayIdx: 4 },
  { slug: "viernes", name: "Viernes", dayIdx: 5 },
  { slug: "sabado", name: "Sábado", dayIdx: 6 },
  { slug: "domingo", name: "Domingo", dayIdx: 0 },
];
const CAL_DAY_NAMES_SHORT = ["Dom", "Lun", "Mar", "Mié", "Jue", "Vie", "Sáb"];

async function fetchCalWeek() {
  if (calWeekPromise && cacheFresh(calWeekTs)) return calWeekPromise;
  calWeekPromise = (async () => {
    const q = `query { Page(page: 1, perPage: 50) { media(type: ANIME, status: RELEASING, sort: POPULARITY_DESC) { ${ANILIST_FRAGMENT} } } }`;
    const data = await anilistQuery(q, {});
    return data.Page?.media || [];
  })().catch((e) => {
    calWeekPromise = null;
    calWeekTs = 0;
    throw e;
  });
  calWeekTs = Date.now();
  return calWeekPromise;
}

function filterByDay(media, dayIdx) {
  return media.filter(
    (m) =>
      m.nextAiringEpisode &&
      new Date(m.nextAiringEpisode.airingAt * 1000).getDay() ===
        dayIdx
  );
}

async function toCalendarItem(media) {
  const title =
    media.title.romaji || media.title.english || media.title.native;
  const item = {
    id: String(media.id),
    ref: `cal:${media.id}`,
    title,
    kind: "series",
    poster: media.coverImage?.extraLarge,
    backdrop: media.bannerImage || media.coverImage?.extraLarge,
  };
  if (media.description)
    item.overview = media.description
      .replace(/<[^>]*>?/gm, "")
      .trim()
      .slice(0, 300);
  if (media.seasonYear) item.year = String(media.seasonYear);
  if (media.nextAiringEpisode) {
    const d = new Date(media.nextAiringEpisode.airingAt * 1000);
    const hh = String(d.getHours()).padStart(2, "0");
    const mm = String(d.getMinutes()).padStart(2, "0");
    item.badges = [
      `Ep ${media.nextAiringEpisode.episode} · ${
        CAL_DAY_NAMES_SHORT[d.getDay()]
      } ${hh}:${mm}`,
    ];
  }
  return item;
}

async function calendarEpisodes(anilistId) {
  const idNum = parseInt(anilistId, 10);
  if (!Number.isInteger(idNum))
    throw kino.error("not_found", "calendar: ID inválido");
  const gql = `query ($id: Int) { Media(id: $id) { ${ANILIST_FRAGMENT} } }`;
  const data = await anilistQuery(gql, { id: idNum });
  const media = data.Media;
  if (!media)
    throw kino.error("not_found", "Anime no encontrado en AniList");

  const title =
    media.title.romaji || media.title.english || media.title.native;
  const series = {
    title,
    poster: media.coverImage?.extraLarge,
    backdrop: media.bannerImage || media.coverImage?.extraLarge,
    overview: media.description
      ? media.description.replace(/<[^>]*>?/gm, "").trim()
      : "",
  };
  if (media.seasonYear) series.year = String(media.seasonYear);

  const totalEps = Math.max(1, parseInt(media.episodes, 10) || 12);
  const latestAired = media.nextAiringEpisode
    ? media.nextAiringEpisode.episode - 1
    : totalEps;
  const titleEnc = encodeURIComponent(title);

  const eps = [];
  for (let i = 1; i <= totalEps; i++) {
    const notAired = i > latestAired ? " (No emitido)" : "";
    eps.push({
      season: 1,
      number: i,
      ref: `cal:${anilistId}:${i}:${titleEnc}`,
      title: `Episodio ${i}${notAired}`,
    });
  }

  return {
    series,
    seasons: [{ seasonNumber: 1, label: "Episodios", episodes: eps }],
    episodes: eps,
    totalSeasons: 1,
    totalEpisodes: totalEps,
  };
}

async function findAniPMSlug(title) {
  try {
    const data = await apiFetch(`/search?q=${encodeURIComponent(title)}`);
    const results = (data.items || data.results || []).filter(
      (m) => m?.slug
    );
    if (results.length === 0) return null;
    const clean = String(title).toLowerCase().trim();
    const exact = results.find(
      (m) => String(m.title || "").toLowerCase().trim() === clean
    );
    if (exact) return exact.slug;
    const partial = results.find((m) => {
      const t = String(m.title || "").toLowerCase().trim();
      return t.includes(clean) || clean.includes(t);
    });
    return (partial || results[0]).slug;
  } catch (_) {
    return null;
  }
}

async function calendarResolve(rest) {
  const parts = rest.split(":");
  const anilistId = parts[0];
  const action = parts[1];
  const episodeNum = parseInt(action, 10);
  if (!Number.isInteger(episodeNum) || episodeNum < 1)
    throw kino.error("not_found", "Episodio inválido");
  const title = decodeURIComponent(parts.slice(2).join(":") || "");
  if (!title) throw kino.error("not_found", "Título vacío");
  const slug = await findAniPMSlug(title);
  if (!slug)
    throw kino.error("not_found", `No encontrado en AniPM: ${title}`);
  return resolve(slug, 1, episodeNum);
}

// ---------- AniSkip segments ----------
async function resolveMalIdFromAniList(anilistId, showTitle) {
  if (_anilistIsBlocked()) return null;
  try {
    let query, variables;
    if (anilistId && Number.isInteger(Number(anilistId))) {
      query = "query ($id: Int) { Media(id: $id, type: ANIME) { idMal } }";
      variables = { id: Number(anilistId) };
    } else if (showTitle && showTitle.trim().length > 1) {
      query =
        "query ($search: String) { Media(search: $search, type: ANIME) { idMal } }";
      variables = { search: showTitle.trim() };
    } else {
      return null;
    }
    const data = await anilistQuery(query, variables);
    return data?.Media?.idMal || null;
  } catch (e) {
    log("resolveMalIdFromAniList failed:", e?.message);
    return null;
  }
}

async function fetchAniSkipSegments(malId, episode, durationMs) {
  if (!malId || !episode || episode <= 0) return [];
  const episodeLength =
    durationMs && durationMs > 0 ? Math.round(durationMs / 1000) : 0;
  const url =
    `${ANISKIP_API}/${encodeURIComponent(malId)}/${encodeURIComponent(
      episode
    )}` +
    `?types=op&types=ed&types=mixed-op&types=mixed-ed&types=recap&episodeLength=${episodeLength}`;

  let res;
  try {
    res = await limitedFetch(url, {
      headers: { Accept: "application/json" },
      timeoutMs: ANISKIP_TIMEOUT_MS,
    });
  } catch (e) {
    log("AniSkip fetch failed:", e?.message);
    return [];
  }
  if (!res || !res.ok) return [];

  let data;
  try {
    data = await res.json();
  } catch (_) {
    return [];
  }
  if (!data || !data.found || !Array.isArray(data.results)) return [];

  const segments = [];
  for (const item of data.results) {
    if (!item || !item.interval) continue;
    const { startTime, endTime } = item.interval;
    if (typeof startTime !== "number" || typeof endTime !== "number")
      continue;
    const startMs = Math.round(startTime * 1000);
    const endMs = Math.round(endTime * 1000);
    if (startMs < 0 || endMs - startMs < 1000) continue;

    let type = null;
    if (item.skipType === "op" || item.skipType === "mixed-op") {
      type = "intro";
    } else if (item.skipType === "ed" || item.skipType === "mixed-ed") {
      if (startMs > 180000 || (durationMs && startMs > durationMs * 0.4)) {
        type = "outro";
      }
    } else if (item.skipType === "recap") {
      type = "recap";
    }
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
    if (!Number.isInteger(seg.startMs) || !Number.isInteger(seg.endMs))
      continue;
    if (seg.startMs < 0) continue;
    let end = seg.endMs;
    if (knownDuration) {
      if (seg.startMs >= durationMs) continue;
      end = Math.min(end, durationMs);
    }
    if (end - seg.startMs < 1000) continue;
    valid.push({ type: seg.type, startMs: seg.startMs, endMs: end });
  }
  valid.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  const kept = [];
  for (const seg of valid) {
    if (
      kept.some(
        (k) =>
          k.type === seg.type &&
          seg.startMs < k.endMs &&
          k.startMs < seg.endMs
      )
    )
      continue;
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
  const durationMs =
    query.durationMs &&
    Number.isInteger(query.durationMs) &&
    query.durationMs > 0
      ? query.durationMs
      : null;

  if ((!episode || episode <= 0) && kind === "movie") episode = 1;
  if (!episode || episode <= 0) return [];

  if (!malId && (anilistId || title)) {
    malId = await resolveMalIdFromAniList(anilistId, title);
  }
  if (!malId) {
    log("segments: no se pudo resolver malId", { anilistId, title, kind });
    return [];
  }

  const rawSegments = await fetchAniSkipSegments(
    malId,
    episode,
    durationMs
  );
  return cleanSkipSegments(rawSegments, durationMs);
}

// ---------- Continue watching ----------
async function getContinueWatchingItems() {
  let items = [];

  if (
    typeof kino !== "undefined" &&
    kino.progress &&
    typeof kino.progress.list === "function"
  ) {
    try {
      let raw;
      try {
        raw = await kino.progress.list({ limit: CONTINUE_LIMIT });
      } catch (_) {
        raw = await kino.progress.list();
      }
      const progressItems = Array.isArray(raw)
        ? raw
        : raw && Array.isArray(raw.items)
        ? raw.items
        : [];
      for (const p of progressItems) {
        if (!p) continue;
        let ref = null;
        if (p.resume && typeof p.resume === "object") {
          ref = p.resume.ref || p.resume.slug || p.resume.id || null;
        }
        if (!ref) ref = p.ref || p.id;
        if (!ref) continue;
        const item = {
          id: String(p.id || ref),
          ref: String(ref),
          title: String(p.title || "Sin título"),
          kind: p.kind || "series",
          poster: p.poster || "",
          backdrop: p.backdrop || p.poster || "",
        };
        if (p.label) item.badges = [String(p.label)];
        if (
          typeof p.fraction === "number" &&
          p.fraction > 0 &&
          p.fraction <= 1
        ) {
          item.progress = p.fraction;
        }
        items.push(item);
      }
    } catch (e) {
      log("kino.progress.list failed:", e?.message);
    }
  }

  if (items.length === 0) {
    try {
      const history = await getHistory();
      const entries = Object.entries(history || {})
        .filter(([_, v]) => v && typeof v.ts === "number")
        .sort((a, b) => b[1].ts - a[1].ts)
        .slice(0, CONTINUE_LIMIT);

      const base = await getBase();
      for (const [key, val] of entries) {
        const sep = key.lastIndexOf("_");
        if (sep <= 0) continue;
        const slug = key.substring(0, sep);
        const epPart = key.substring(sep + 1);
        const dash = epPart.indexOf("-");
        let season = 1;
        let episode = 1;
        if (dash >= 0) {
          season = parseInt(epPart.substring(0, dash), 10) || 1;
          episode = parseInt(epPart.substring(dash + 1), 10) || 1;
        } else {
          episode = parseInt(epPart, 10) || 1;
        }
        try {
          const numericTail = slug.split("-").pop();
          let seriesData;
          if (/^\d+$/.test(numericTail)) {
            try {
              seriesData = await apiFetch(`/series/${numericTail}`);
            } catch (_) {}
          }
          if (!seriesData) continue;
          const anime = seriesData.anime || seriesData;
          const baseItem = toItem(anime, base);
          items.push({
            ...baseItem,
            ref: `${slug}/${season}/${episode}`,
            badges: [`T${season} E${episode}`],
          });
        } catch (_) {}
      }
    } catch (e) {
      log("history fallback failed:", e?.message);
    }
  }

  return items;
}

async function buildContinueWatchingRow() {
  try {
    const items = await getContinueWatchingItems();
    if (items.length === 0) return null;
    return {
      id: "continue",
      title: "Continuar viendo",
      titleEn: "Continue Watching",
      ref: "continue",
      items,
    };
  } catch (e) {
    log("buildContinueWatchingRow error:", e?.message);
    return null;
  }
}

// ---------- Top Semanal (AniList) ----------
async function fetchTopWeek() {
  if (cacheFresh(topWeekTs, TOP_CACHE_TTL_MS) && topWeekCache)
    return topWeekCache;
  try {
    const query = `query { Page(page: 1, perPage: ${TOP_LIMIT}) { media(type: ANIME, sort: TRENDING_DESC) { id title { romaji english native } description coverImage { extraLarge } bannerImage seasonYear } } }`;
    const data = await anilistQuery(query, {});
    const media = data.Page?.media || [];
    const items = media
      .map((m) => {
        const title =
          m.title.romaji || m.title.english || m.title.native;
        const it = {
          id: `anilist:${m.id}`,
          ref: `cal:${m.id}`,
          title,
          kind: "series",
          poster: m.coverImage?.extraLarge,
          backdrop: m.bannerImage || m.coverImage?.extraLarge,
        };
        if (m.description)
          it.overview = m.description
            .replace(/<[^>]*>?/gm, "")
            .trim()
            .slice(0, 300);
        if (m.seasonYear) it.year = String(m.seasonYear);
        return it;
      })
      .filter((it) => it.poster || it.backdrop);

    if (items.length === 0) throw new Error("empty");
    topWeekCache = items;
    topWeekTs = Date.now();
    return items;
  } catch (e) {
    log("topWeek failed:", e?.message);
    return [];
  }
}

// ---------- Row builders ----------
const MACRO_GENEROS = {
  Acción: ["action", "adventure"],
  Comedia: ["comedy"],
  Drama: ["drama"],
  Fantasía: ["fantasy"],
  Romance: ["romance"],
  "Sci-Fi": ["sci-fi", "mecha"],
  Terror: ["horror"],
  Misterio: ["mystery"],
  "Slice of Life": ["slice-of-life"],
  Deportes: ["sports"],
  Sobrenatural: ["supernatural"],
  Psicológico: ["psychological"],
};

async function buildCatalogRow(id, title, ref, opts = {}) {
  let items = [];
  try {
    if (id === "eps") {
      const data = await apiFetch("/latest-episodes?page=1");
      const base = await getBase();
      items = (data.items || data.results || []).map((e) => {
        const it = toItem(e, base);
        if (e.number != null) it.badges = ["EP " + e.number];
        return it;
      });
    } else if (id === "spotlight") {
      const data = await apiFetch("/home");
      const base = await getBase();
      const spotlight =
        data.spotlight || data.featured || data.spot || data.banner || [];
      items = spotlight.map((a) => toItem(a, base));
    } else {
      const base = await getBase();
      const qs = new URLSearchParams({
        sort: opts.sort || "trending",
        page: "1",
      });
      if (opts.genre) qs.set("genre", opts.genre);
      if (opts.format) qs.set("format", opts.format);
      if (opts.year) qs.set("year", opts.year);
      if (opts.status) qs.set("status", opts.status);
      if (opts.avail) qs.set("avail", opts.avail);
      const data = await apiFetch(`/browse?${qs.toString()}`);
      items = (data.items || data.results || []).map((a) =>
        toItem(a, base)
      );
    }
  } catch (e) {
    log("row", id, "failed:", e?.message);
  }

  if (items.length === 0) return null;
  let sliced = items.slice(0, HOME_ROW_LIMIT);
  if (id !== "eps") sliced = await enrichWithAniList(sliced);

  const row = { id, title, titleEn: title, items: sliced };
  if (ref) row.ref = ref;
  return row;
}

async function buildTopWeekRow() {
  const items = await fetchTopWeek();
  if (items.length === 0) return null;
  return {
    id: "top_week",
    title: "Top Semana",
    titleEn: "Weekly Top",
    ref: "top_week",
    numbered: true,
    items,
  };
}

async function buildTodayRow() {
  try {
    const all = await fetchCalWeek();
    const media = filterByDay(all, new Date().getDay());
    if (media.length === 0) return null;
    const items = await Promise.all(
      media.slice(0, HOME_ROW_LIMIT).map(toCalendarItem)
    );
    return { id: "today", title: "Hoy", titleEn: "Today", ref: "cal_hoy", items };
  } catch (e) {
    log("today failed:", e?.message);
    return null;
  }
}

async function buildCalendarDayRow(day) {
  try {
    const all = await fetchCalWeek();
    const media = filterByDay(all, day.dayIdx);
    if (media.length === 0) return null;
    const items = await Promise.all(
      media.slice(0, HOME_ROW_LIMIT).map(toCalendarItem)
    );
    return {
      id: `cal_${day.slug}`,
      title: day.name,
      titleEn: day.name,
      ref: `cal_${day.slug}`,
      items,
    };
  } catch (e) {
    log("cal", day.slug, "failed:", e?.message);
    return null;
  }
}

async function parallelLimit(items, limit, fn) {
  const out = [];
  for (let i = 0; i < items.length; i += limit) {
    out.push(
      ...(await Promise.all(items.slice(i, i + limit).map(fn)))
    );
  }
  return out;
}

async function parallelLimitSettled(items, limit, fn) {
  const out = [];
  for (let i = 0; i < items.length; i += limit) {
    const batch = items.slice(i, i + limit);
    const results = await Promise.allSettled(batch.map(fn));
    for (const r of results) {
      if (r.status === "fulfilled" && r.value) out.push(r.value);
      else if (r.status === "rejected")
        log("parallelLimitSettled rejected:", r.reason?.message);
    }
  }
  return out;
}

// ---------- Tabs / defs ----------
const TABS = [
  { id: "home", label: "Inicio", labelEn: "Home" },
  { id: "trending", label: "Trending", labelEn: "Trending" },
  { id: "tv", label: "TV", labelEn: "TV" },
  { id: "movies", label: "Películas", labelEn: "Movies" },
  { id: "ovas", label: "OVAs", labelEn: "OVAs" },
  { id: "onas", label: "ONAs", labelEn: "ONAs" },
  { id: "calendar", label: "Calendario", labelEn: "Calendar" },
  { id: "genres", label: "Géneros", labelEn: "Genres" },
];

const HOME_ROW_DEFS = [
  { id: "continue", builder: "continue" },
  { id: "spotlight", title: "Destacados", builder: "catalog", ref: "spotlight" },
  { id: "top_week", builder: "top_week" },
  { id: "trending", title: "Trending", builder: "catalog", ref: "trending", sort: "trending" },
  { id: "popular", title: "Populares", builder: "catalog", ref: "popular", sort: "popular" },
  { id: "eps", title: "Últimos Episodios", builder: "catalog", ref: "eps" },
  { id: "today", builder: "today" },
];

async function buildRowFromDef(def) {
  if (def.builder === "continue") return buildContinueWatchingRow();
  if (def.builder === "today") return buildTodayRow();
  if (def.builder === "top_week") return buildTopWeekRow();
  return buildCatalogRow(def.id, def.title, def.ref, {
    sort: def.sort,
    format: def.format,
    genre: def.genre,
    year: def.year,
    status: def.status,
    avail: def.avail,
  });
}

async function buildHomeRows() {
  return await parallelLimitSettled(HOME_ROW_DEFS, 3, buildRowFromDef);
}

async function buildCalendarRows() {
  return await parallelLimitSettled(CAL_WEEK, 3, buildCalendarDayRow);
}

async function buildGenreRows() {
  const defs = Object.entries(MACRO_GENEROS).map(([name, slugs]) => ({
    id: `gen-${slugs[0]}`,
    title: name,
    builder: "catalog",
    ref: `gen:${slugs[0]}`,
    genre: slugs[0],
  }));
  return await parallelLimitSettled(defs, 4, buildRowFromDef);
}

async function rowsForTab(tab) {
  switch (tab) {
    case "home":
      return buildHomeRows();
    case "trending":
      return await parallelLimitSettled(
        [
          {
            id: "trending",
            title: "Trending",
            builder: "catalog",
            ref: "trending",
            sort: "trending",
          },
        ],
        1,
        buildRowFromDef
      );
    case "tv":
      return await parallelLimitSettled(
        [
          {
            id: "tv",
            title: "TV",
            builder: "catalog",
            ref: "tv",
            format: "TV",
          },
        ],
        1,
        buildRowFromDef
      );
    case "movies":
      return await parallelLimitSettled(
        [
          {
            id: "movies",
            title: "Películas",
            builder: "catalog",
            ref: "peli",
            format: "MOVIE",
          },
        ],
        1,
        buildRowFromDef
      );
    case "ovas":
      return await parallelLimitSettled(
        [
          {
            id: "ovas",
            title: "OVAs",
            builder: "catalog",
            ref: "ova",
            format: "OVA",
          },
        ],
        1,
        buildRowFromDef
      );
    case "onas":
      return await parallelLimitSettled(
        [
          {
            id: "onas",
            title: "ONAs",
            builder: "catalog",
            ref: "ona",
            format: "ONA",
          },
        ],
        1,
        buildRowFromDef
      );
    case "calendar":
      return buildCalendarRows();
    case "genres":
      return buildGenreRows();
    default:
      return [];
  }
}

async function buildHeroes(rows, max = 5) {
  const heroes = [];
  const seen = new Set();
  const heroRows = rows.filter((r) => r.id !== "continue").slice(0, 5);
  for (const row of heroRows) {
    for (const it of row.items) {
      if (heroes.length >= max) break;
      const img = it.poster || it.backdrop;
      if (!img || seen.has(it.id) || !/^https?:/.test(img)) continue;
      seen.add(it.id);
      const h = {
        ref: it.ref || it.id,
        title: it.title,
        image: img,
        kind: it.kind,
      };
      if (it.overview) h.text = String(it.overview).slice(0, 280);
      if (it.year) h.year = it.year;
      if (it.badges) h.badges = it.badges;
      heroes.push(h);
    }
    if (heroes.length >= max) break;
  }
  return heroes;
}

// ---------- Render tree ----------
const SIZES = [16, 24, 32, 40, 48, 64, 80, 96, 120, 160, 200, 240, 320, 400, 480, 560, 640];
const snap = (n) => SIZES.find((x) => x >= n) || SIZES[SIZES.length - 1];

function wordmark() {
  return { type: "Icon", name: "movie", color: "primary", size: 32 };
}

function iconButton(key, icon, es, en, onPressed) {
  return {
    type: "IconButton",
    key,
    icon,
    labelText: es,
    labelTextEn: en,
    tooltip: es,
    tooltipEn: en,
    onPressed,
  };
}

function appBar(tab, isSettings) {
  let backPress;
  if (isSettings) backPress = { route: { pop: true } };
  else if (tab === "home") backPress = { go: { close: true } };
  else backPress = "tab.home";

  return {
    type: "AppBar",
    mergeWithKinoBar: true,
    dense: true,
    divider: false,
    leading: {
      type: "IconButton",
      key: "backBtn",
      icon: "arrow_back",
      labelText: tab === "home" && !isSettings ? "Cerrar" : "Atrás",
      labelTextEn: tab === "home" && !isSettings ? "Close" : "Back",
      onPressed: backPress,
    },
    title: {
      type: "Row",
      crossAxisAlignment: "center",
      children: [wordmark()],
    },
    actions: [
      iconButton("searchBtn", "search", "Buscar", "Search", {
        go: { search: { q: "" } },
      }),
      iconButton("refreshBtn", "refresh", "Recargar", "Reload", "refreshCatalog"),
      iconButton("settingsBtn", "settings", "Ajustes", "Settings", "openSettings"),
    ],
  };
}

function tabsNode(tab) {
  return {
    type: "TabBar",
    key: "mainTabs",
    onChanged: "tab",
    value: tab,
    divider: false,
    tabs: TABS.map((t) => ({
      value: t.id,
      label: t.label,
      labelEn: t.labelEn,
    })),
  };
}

function headerNode(tab) {
  return {
    type: "Row",
    key: "customHeader",
    gap: 16,
    crossAxisAlignment: "center",
    padding: { start: 16, end: 16, top: 8, bottom: 8 },
    children: [
      { type: "Row", flex: 1, children: [tabsNode(tab)] },
    ],
  };
}

function heroSlide(h, i) {
  const titleGo = {
    go: { title: { ref: h.ref, kind: h.kind, title: h.title } },
  };
  const playGo = {
    go: { play: { ref: h.ref, kind: h.kind, title: h.title } },
  };
  return {
    type: "heroCard",
    key: `slide-${i}`,
    h: 380,
    title: h.title,
    text: h.text,
    image: h.image,
    buttons: [
      {
        type: "ElevatedButton",
        key: `splay-${i}`,
        icon: "play",
        labelText: "Ver ahora",
        labelTextEn: "Watch now",
        onPressed: playGo,
      },
      {
        type: "ElevatedButton",
        key: `sinfo-${i}`,
        icon: "info",
        labelText: "Más info",
        labelTextEn: "More info",
        onPressed: titleGo,
      },
    ],
  };
}

function heroCarousel(heroes) {
  if (heroes.length === 0)
    return { type: "Spacer", key: "heroGap", h: 56 };
  const slides = heroes.map((h, i) => heroSlide(h, i));
  if (slides.length === 1) return slides[0];
  return {
    type: "PageView",
    key: "hero",
    autoPlayMs: 6000,
    children: slides,
  };
}

function posterCard(item, index) {
  return {
    type: "PosterCard",
    key: `p-${item.id || index}`,
    title: item.title,
    poster: item.poster,
    badge: item.badges ? item.badges[0] : undefined,
    progress: item.progress,
    onPressed: {
      go: {
        title: {
          ref: item.ref,
          kind: item.kind || "series",
          title: item.title,
        },
      },
    },
  };
}

function sectionRow(row) {
  return {
    type: "Section",
    key: `sec-${row.id}`,
    title: row.title,
    titleEn: row.titleEn || row.title,
    numbered: !!row.numbered,
    items: row.items.map((it, i) => posterCard(it, i)),
    onMore: row.ref
      ? { go: { browse: { ref: row.ref, title: row.title } } }
      : undefined,
  };
}

function rowsColumn(rows) {
  return {
    type: "Column",
    key: "rowsColumn",
    gap: 16,
    padding: { top: 8, bottom: 24 },
    children: rows.map((r) => sectionRow(r)),
  };
}

// ---------- Helpers de estado para screen / screenEvent / section ----------
async function getSavedTab() {
  try {
    const t = await kino.storage.get("anipm_tab");
    return typeof t === "string" && TABS.some((x) => x.id === t)
      ? t
      : "home";
  } catch (_) {
    return "home";
  }
}

async function getCachedRowsForTab(tab) {
  const key = `rows_${tab}`;
  if (rowsMemoryCache.has(key)) {
    const entry = rowsMemoryCache.get(key);
    if (entry && cacheFresh(entry.ts, 5 * 60 * 1000)) return entry.rows;
  }
  try {
    const persisted = await kino.storage.get("anipm_rows_cache");
    if (persisted && typeof persisted === "object" && Array.isArray(persisted[key])) {
      return persisted[key];
    }
  } catch (_) {}
  return [];
}

async function refreshCatalog(tab) {
  const rows = await rowsForTab(tab);
  const key = `rows_${tab}`;
  rowsMemoryCache.set(key, { ts: Date.now(), rows });
  try {
    const persisted = (await kino.storage.get("anipm_rows_cache")) || {};
    persisted[key] = rows;
    await kino.storage.set("anipm_rows_cache", persisted);
  } catch (_) {}
  return rows;
}

// ---------- Export: section (requerido por Kino cuando capability screen está activa) ----------
export async function section(params = {}) {
  const tab =
    (params && params.tab) ||
    (await getSavedTab());
  return {
    id: "anipm-revamp",
    label: "AniPM Revamp",
    labelEn: "AniPM Revamp",
    icon: "movie",
    tabs: TABS,
    activeTab: tab,
  };
}

// ---------- Export: screen (vista UI) ----------
export async function screen(params = {}) {
  const tab = params.tab || (await getSavedTab());
  let rows = await getCachedRowsForTab(tab);

  // Si no hay caché para la pestaña, intenta cargar en línea de forma segura
  if (!rows || rows.length === 0) {
    try {
      rows = await refreshCatalog(tab);
    } catch (e) {
      log("screen load error:", e?.message);
      rows = [];
    }
  }

  const heroes = await buildHeroes(rows);
  const children = [
    appBar(tab, false),
    headerNode(tab),
    heroCarousel(heroes),
    rows.length > 0
      ? rowsColumn(rows)
      : {
          type: "Text",
          key: "emptyMsg",
          text: "Cargando catálogo...",
          textEn: "Loading catalog...",
        },
  ];

  return {
    type: "Column",
    key: "anipmScreen",
    children,
  };
}

// ---------- Export: screenEvent (manejador de eventos UI) ----------
export async function screenEvent(eventArg, payloadArg = {}) {
  let event = "";
  let payload = payloadArg || {};

  if (typeof eventArg === "string") {
    event = eventArg;
  } else if (eventArg && typeof eventArg === "object") {
    event =
      eventArg.event ||
      eventArg.action ||
      eventArg.type ||
      eventArg.name ||
      "";
    payload = eventArg.payload || eventArg.data || eventArg;
  }

  try {
    switch (event) {
      case "init":
      case "open":
      case "onOpen": {
        const tab =
          payload.tab || (await getSavedTab()) || "home";
        await refreshCatalog(tab);
        return { refresh: true, tab };
      }

      case "tab":
      case "onTabChanged":
      case "selectTab": {
        const tab =
          payload.value || payload.tab || payload.id || "home";
        try {
          await kino.storage.set("anipm_tab", tab);
        } catch (_) {}
        await refreshCatalog(tab);
        return { refresh: true, tab };
      }

      case "refresh":
      case "refreshCatalog": {
        const tab =
          payload.tab || (await getSavedTab()) || "home";
        await refreshCatalog(tab);
        return { refresh: true, tab };
      }

      case "play": {
        const ref = payload.ref || payload.id;
        const kind = payload.kind || "series";
        const title = payload.title || "";
        if (ref) {
          return { go: { play: { ref, kind, title } } };
        }
        return {};
      }

      case "title":
      case "details":
      case "info": {
        const ref = payload.ref || payload.id;
        const kind = payload.kind || "series";
        const title = payload.title || "";
        if (ref) {
          return { go: { title: { ref, kind, title } } };
        }
        return {};
      }

      case "search":
      case "openSearch": {
        return { go: { search: { q: payload.q || "" } } };
      }

      case "settings":
      case "openSettings": {
        return { go: { settings: {} } };
      }

      case "back":
      case "close": {
        const tab = (await getSavedTab()) || "home";
        if (tab !== "home") {
          try {
            await kino.storage.set("anipm_tab", "home");
          } catch (_) {}
          await refreshCatalog("home");
          return { refresh: true, tab: "home" };
        }
        return { go: { close: true } };
      }

      default: {
        // Acción personalizada tipo "tab.tv" o "go:..."
        if (typeof event === "string" && event.startsWith("tab.")) {
          const tab = event.slice(4);
          try {
            await kino.storage.set("anipm_tab", tab);
          } catch (_) {}
          await refreshCatalog(tab);
          return { refresh: true, tab };
        }
        if (event === "refreshCatalog") {
          const tab = (await getSavedTab()) || "home";
          await refreshCatalog(tab);
          return { refresh: true, tab };
        }
        return {};
      }
    }
  } catch (e) {
    log("screenEvent error:", event, e?.message);
    return {};
  }
}