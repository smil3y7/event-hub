// api/public.js — ALL public, read-only data in one serverless function
// (replaces api/events.js; /api/events is rewritten to this in vercel.json).
// Routed by ?view= — same merge pattern as api/auth.js and api/subscribe.js,
// kept in ONE file to save function slots on Vercel's Hobby plan.
//
//   (default) / ?view=events   events + settings + tags (+ compact library index)
//   ?view=library              published library entries (no article bodies)
//   ?view=article&slug=…       one published entry, with its Markdown body
//   ?view=share&slug=…         tiny HTML page with Open Graph tags, for
//                              sharing on social networks / messengers
//                              (reached as /l/{slug}, see vercel.json)
import { kv } from './_kv.js';
import {
  cors, ok, err, normalizeRecord, safeParseJsonArray, pipelineHgetall,
  DEFAULT_EVENT_TYPES, DEFAULT_EVENT_THEMES,
  shapeResource, getOrigin, excerpt, escapeHtml
} from './_lib.js';

// JSON array fields that Upstash deserializes — re-stringify them.
// Kept in one place (this array) and reused for both events and settings so
// this list can never drift out of sync with api/admin/events.js again.
const EVENT_JSON_FIELDS = ['speakers', 'tagThemes'];
const SETTINGS_JSON_FIELDS = ['teamMembers', 'eventTypes', 'eventThemes'];

export default async function handler(req, res) {
  cors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'GET') return err(res, 'Method not allowed', 405);

  switch (req.query?.view || 'events') {
    case 'events': return handleEvents(req, res);
    case 'library': return handleLibrary(req, res);
    case 'article': return handleArticle(req, res);
    case 'share': return handleShare(req, res);
    default: return err(res, 'Unknown view', 400);
  }
}

// ── EVENTS (unchanged behaviour, plus `library` index) ────────────────────
async function handleEvents(req, res) {
  // Smart cache: referer tells us which page is asking.
  // index.html wants fresh content (30s), archive/team pages can cache longer (120s).
  const referer = req.headers['referer'] || '';
  const isArchive = referer.includes('events.html') || referer.includes('team.html');
  const maxAge = isArchive ? 120 : 30;
  res.setHeader('Cache-Control', `s-maxage=${maxAge}, stale-while-revalidate=60`);

  // Three independent reads → one round trip instead of three in a row.
  // (library_index = which published library entries belong to which event; see rebuildLibraryIndex.)
  const [ids, { settings, teamMembers, eventTypes, eventThemes }, libraryIndex] = await Promise.all([
    kv.smembers('events'),
    loadSettingsBundle(),
    kv.get('library_index')
  ]);
  const library = Array.isArray(libraryIndex) ? libraryIndex : [];

  if (!ids || ids.length === 0) return ok(res, { events: [], settings, teamMembers, eventTypes, eventThemes, library });

  const events = (await pipelineHgetall(ids.map(id => `event:${id}`)))
    .filter(Boolean).map(r => normalizeRecord(r, EVENT_JSON_FIELDS)).sort((a, b) => {
      const da = a.date || a.createdAt || '';
      const db = b.date || b.createdAt || '';
      return da.localeCompare(db);
    });

  return ok(res, { events, settings, teamMembers, eventTypes, eventThemes, library });
}

// ── LIBRARY LIST ──────────────────────────────────────────────────────────
async function handleLibrary(req, res) {
  res.setHeader('Cache-Control', 's-maxage=60, stale-while-revalidate=60');

  const [ids, { settings, eventTypes, eventThemes }] = await Promise.all([kv.smembers('resources'), loadSettingsBundle()]);
  const all = ids?.length
    ? (await pipelineHgetall(ids.map(id => `resource:${id}`))).filter(Boolean).map(shapeResource)
    : [];
  const resources = all.filter(r => r.published).sort(byPinnedThenNewest);

  const events = await linkedEvents(resources);
  return ok(res, { resources, events, settings, eventTypes, eventThemes });
}

// ── ONE ENTRY (+ body) ────────────────────────────────────────────────────
async function handleArticle(req, res) {
  res.setHeader('Cache-Control', 's-maxage=60, stale-while-revalidate=60');

  const slug = String(req.query?.slug || '');
  if (!slug) return err(res, 'Missing slug');
  const [resource, { settings, eventTypes, eventThemes }] = await Promise.all([findPublishedBySlug(slug), loadSettingsBundle()]);
  if (!resource) return err(res, 'Not found', 404);

  let body = '';
  if (resource.source === 'internal') {
    const stored = await kv.get(`resource_body:${resource.id}`);
    body = typeof stored === 'string' ? stored : String(stored?.md ?? '');
  }
  const events = await linkedEvents([resource]);
  return ok(res, { resource, body, events, settings, eventTypes, eventThemes });
}

// ── SHARE PAGE (Open Graph) ───────────────────────────────────────────────
// Social networks and messengers read <meta> tags from the raw HTML and do
// NOT run JavaScript, so a static page that fills them in client-side can
// never get a proper preview card. This returns just the tags + a JS redirect
// to the real page; humans never see it, crawlers get a full preview.
async function handleShare(req, res) {
  const slug = String(req.query?.slug || '');
  const origin = getOrigin(req);
  const [resource, { settings }] = await Promise.all([slug ? findPublishedBySlug(slug) : null, loadSettingsBundle()]);
  const siteTitle = settings?.siteTitle || 'Events';

  res.setHeader('Content-Type', 'text/html; charset=utf-8');

  if (!resource) {
    res.setHeader('Cache-Control', 's-maxage=60');
    return res.status(404).send(`<!DOCTYPE html><html lang="sl"><head><meta charset="utf-8"><meta name="robots" content="noindex"><title>Ni najdeno — ${escapeHtml(siteTitle)}</title></head><body style="font-family:system-ui;background:#0a0a12;color:#e8e4ff;padding:3rem;text-align:center"><p>Tega vnosa ni (več).</p><p><a style="color:#7c6dfa" href="/library.html">← Knjižnica</a></p></body></html>`);
  }

  const isInternal = resource.source === 'internal';
  let description = resource.description;
  if (!description && isInternal) {
    const stored = await kv.get(`resource_body:${resource.id}`);
    description = excerpt(typeof stored === 'string' ? stored : stored?.md, 200);
  }
  description = excerpt(description, 300) || siteTitle; // social cards show ~200-300 chars anyway

  let image = resource.imageUrl;
  if (!image && resource.videoProvider === 'youtube' && resource.videoId) {
    image = `https://i.ytimg.com/vi/${resource.videoId}/hqdefault.jpg`;
  }
  if (!image) image = `${origin}/og-image.png`;

  const slugEnc = encodeURIComponent(resource.slug);
  const shareUrl = `${origin}/l/${slugEnc}`;
  const dest = isInternal ? `/article.html?s=${slugEnc}` : `/library.html?item=${slugEnc}`;
  const t = escapeHtml(resource.title);
  const d = escapeHtml(description);
  const img = escapeHtml(image);
  const u = escapeHtml(shareUrl);

  res.setHeader('Cache-Control', 's-maxage=300, stale-while-revalidate=600');
  return res.status(200).send(`<!DOCTYPE html>
<html lang="${resource.lang === 'en' ? 'en' : 'sl'}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${t} — ${escapeHtml(siteTitle)}</title>
<meta name="description" content="${d}">
<link rel="canonical" href="${u}">
<link rel="icon" type="image/svg+xml" href="/favicon.svg">
<meta property="og:type" content="${isInternal ? 'article' : 'website'}">
<meta property="og:site_name" content="${escapeHtml(siteTitle)}">
<meta property="og:title" content="${t}">
<meta property="og:description" content="${d}">
<meta property="og:image" content="${img}">
<meta property="og:url" content="${u}">
<meta property="og:locale" content="${resource.lang === 'en' ? 'en_US' : 'sl_SI'}">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${t}">
<meta name="twitter:description" content="${d}">
<meta name="twitter:image" content="${img}">
<script>location.replace(${JSON.stringify(dest).replace(/</g, '\\u003c')});</script>
</head>
<body style="font-family:system-ui,sans-serif;background:#0a0a12;color:#e8e4ff;padding:3rem 1.5rem;text-align:center">
<h1 style="font-weight:500;font-size:1.3rem">${t}</h1>
<p style="color:#9d97c8">${d}</p>
<p><a style="color:#7c6dfa" href="${escapeHtml(dest)}">Odpri →</a></p>
</body>
</html>`);
}

// ── helpers ───────────────────────────────────────────────────────────────
async function findPublishedBySlug(slug) {
  if (!/^[a-z0-9-]{1,80}$/.test(slug)) return null;
  const id = await kv.get(`resource_slug:${slug}`);
  if (!id) return null;
  const raw = await kv.hgetall(`resource:${id}`);
  if (!raw) return null;
  const resource = shapeResource(raw);
  return resource.published ? resource : null;
}

const byPinnedThenNewest = (a, b) => {
  if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
  const da = a.publishedAt || a.createdAt || '';
  const db = b.publishedAt || b.createdAt || '';
  return db.localeCompare(da);
};

// Minimal info (id/title/date) about the published events the given
// resources are linked to — enough for "Iz dogodka: …" chips.
async function linkedEvents(resources) {
  const wanted = [...new Set(resources.flatMap(r => r.eventIds))];
  if (!wanted.length) return [];
  const recs = await pipelineHgetall(wanted.map(id => `event:${id}`));
  return recs.filter(Boolean)
    .map(r => normalizeRecord(r))
    .filter(e => e.published === 'true')
    .map(e => ({ id: e.id, title: e.title, date: e.date }));
}

async function loadSettingsBundle() {
  const raw = await kv.hgetall('settings');
  const settings = raw ? normalizeRecord(raw, SETTINGS_JSON_FIELDS) : {
    displayMode: 'single',
    siteTitle: 'Events',
    siteSubtitle: '',
    collectName: 'true',
    heroText: '',
    teamMembers: '[]',
    eventTypes: '[]',
    eventThemes: '[]'
  };
  const eventTypesList = safeParseJsonArray(settings.eventTypes);
  const eventThemesList = safeParseJsonArray(settings.eventThemes);
  return {
    settings,
    teamMembers: safeParseJsonArray(settings.teamMembers),
    eventTypes: eventTypesList.length ? eventTypesList : DEFAULT_EVENT_TYPES,
    eventThemes: eventThemesList.length ? eventThemesList : DEFAULT_EVENT_THEMES
  };
}
