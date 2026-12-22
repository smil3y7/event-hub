// api/admin/library.js — admin CRUD for the library (knjižnica)
//
// One endpoint for BOTH kinds of library entries, because they share one
// record shape (see shapeResource in _lib.js):
//   source 'external' → a link (YouTube video, article, document, …)
//   source 'internal' → an article written by the team (Markdown body)
//
// Redis layout:
//   resource:{id}        hash   — metadata (never the article body)
//   resource_body:{id}   value  — { md: "…" } for internal articles only, kept
//                                 out of the hash so list calls stay small
//   resource_slug:{slug} value  — id (stable share URLs: /l/{slug})
//   resources            set    — all ids
//
// Roles: admin, master and editor may create/edit; deleting is admin/master only.
import { kv } from '../_kv.js';
import {
  cors, verifyJWT, ok, err, pipelineHgetall, slugify, logAudit,
  safeHttpUrl, detectKind, parseVideoUrl, shapeResource, rebuildLibraryIndex,
  RESOURCE_KINDS
} from '../_lib.js';
import { randomUUID } from 'crypto';

const MAX_BODY = 100000;
const MAX_DESC = 3000; // summary shown in full in the detail view; cards/previews/e-mails shorten it themselves

async function uniqueSlug(title) {
  const base = (slugify(title).substring(0, 60).replace(/-$/, '')) || 'vnos';
  let slug = base;
  for (let i = 2; await kv.exists(`resource_slug:${slug}`); i++) slug = `${base}-${i}`;
  return slug;
}

export default async function handler(req, res) {
  cors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();

  let caller;
  try { caller = verifyJWT(req); } catch { return err(res, 'Unauthorized', 401); }
  const isAdmin = caller.role === 'admin' || caller.role === 'master';

  // ── GET — list everything incl. drafts (no bodies), or one entry with body ─
  if (req.method === 'GET') {
    const { id } = req.query || {};
    if (id) {
      const raw = await kv.hgetall(`resource:${id}`);
      if (!raw) return err(res, 'Not found', 404);
      const resource = shapeResource(raw);
      let body = '';
      if (resource.source === 'internal') {
        const stored = await kv.get(`resource_body:${id}`);
        body = typeof stored === 'string' ? stored : String(stored?.md ?? '');
      }
      return ok(res, { resource, body });
    }
    const ids = await kv.smembers('resources');
    const resources = ids?.length
      ? (await pipelineHgetall(ids.map(i => `resource:${i}`))).filter(Boolean).map(shapeResource)
      : [];
    resources.sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
    return ok(res, { resources });
  }

  // ── POST — create (no id) or update (id) ──────────────────────────────────
  if (req.method === 'POST') {
    const b = req.body || {};
    const title = String(b.title || '').trim().substring(0, 140);
    if (!title) return err(res, 'Naslov je obvezen.');

    const isUpdate = !!b.id;
    let existing = null;
    if (isUpdate) {
      existing = await kv.hgetall(`resource:${b.id}`);
      if (!existing) return err(res, 'Vnos ne obstaja.', 404);
    }
    // The kind of entry (link vs. own article) is fixed at creation.
    const source = isUpdate ? (existing.source === 'internal' ? 'internal' : 'external')
                            : (b.source === 'internal' ? 'internal' : 'external');
    const published = b.published === true || b.published === 'true';

    let url = '', kind = 'article', videoProvider = '', videoId = '', body = '';
    if (source === 'external') {
      url = safeHttpUrl(b.url);
      if (!url) return err(res, 'Neveljaven URL — dovoljeni so samo naslovi, ki se začnejo s http:// ali https://.');
      kind = RESOURCE_KINDS.includes(b.kind) ? b.kind : detectKind(url);
      const video = parseVideoUrl(url);
      if (video) { videoProvider = video.provider; videoId = video.id; }
    } else {
      body = String(b.body || '');
      if (body.length > MAX_BODY) return err(res, `Članek je predolg (največ ${MAX_BODY} znakov).`);
      if (published && !body.trim()) return err(res, 'Članek brez besedila ne more biti objavljen.');
    }

    let imageUrl = '';
    if (b.imageUrl) {
      imageUrl = safeHttpUrl(b.imageUrl);
      if (!imageUrl) return err(res, 'Neveljaven URL slike.');
    }

    // Only keep links to events that still exist.
    const knownEvents = new Set((await kv.smembers('events')) || []);
    const eventIds = (Array.isArray(b.eventIds) ? b.eventIds : [])
      .filter(x => typeof x === 'string' && knownEvents.has(x)).slice(0, 30);

    const tagThemes = (Array.isArray(b.tagThemes) ? b.tagThemes : [])
      .filter(t => typeof t === 'string').map(t => t.trim().substring(0, 40)).filter(Boolean).slice(0, 12);

    const now = new Date().toISOString();
    const id = isUpdate ? b.id : randomUUID();
    const slug = isUpdate ? String(existing.slug || '') || await uniqueSlug(title) : await uniqueSlug(title);

    // publishedAt: set on first publish; the editor may back-date it (YYYY-MM-DD).
    let publishedAt = String(existing?.publishedAt || '');
    if (typeof b.publishedAt === 'string' && /^\d{4}-\d{2}-\d{2}/.test(b.publishedAt)) publishedAt = b.publishedAt.substring(0, 10);
    if (published && !publishedAt) publishedAt = now.substring(0, 10);

    const fields = {
      id, slug, title,
      description: String(b.description || '').trim().substring(0, MAX_DESC),
      source, kind, url, imageUrl, videoProvider, videoId,
      tagType: typeof b.tagType === 'string' ? b.tagType.trim().substring(0, 40) : '',
      tagThemes: JSON.stringify(tagThemes),
      eventIds: JSON.stringify(eventIds),
      lang: ['sl', 'en'].includes(b.lang) ? b.lang : '',
      authorName: String(b.authorName || '').trim().substring(0, 60),
      published: published ? 'true' : 'false',
      pinned: b.pinned === true || b.pinned === 'true' ? 'true' : 'false',
      publishedAt,
      updatedAt: now
    };
    if (!isUpdate) { fields.createdAt = now; fields.addedBy = caller.username; }

    await kv.hset(`resource:${id}`, fields);
    if (source === 'internal') await kv.set(`resource_body:${id}`, { md: body });
    if (!isUpdate) {
      await kv.sadd('resources', id);
      await kv.set(`resource_slug:${slug}`, id);
    } else if (!existing.slug) {
      await kv.set(`resource_slug:${slug}`, id); // repair a record that somehow lacks its slug key
    }
    await rebuildLibraryIndex();
    await logAudit(caller.username, isUpdate ? 'library.update' : 'library.create', title);
    return ok(res, { id, slug }, isUpdate ? 200 : 201);
  }

  // ── DELETE — admin/master only ────────────────────────────────────────────
  if (req.method === 'DELETE') {
    if (!isAdmin) return err(res, 'Forbidden', 403);
    const { id } = req.query || {};
    if (!id) return err(res, 'Missing id');
    const existing = await kv.hgetall(`resource:${id}`);
    await kv.del(`resource:${id}`, `resource_body:${id}`);
    if (existing?.slug) await kv.del(`resource_slug:${existing.slug}`);
    await kv.srem('resources', id);
    await rebuildLibraryIndex();
    await logAudit(caller.username, 'library.delete', existing?.title || id);
    return ok(res, { deleted: id });
  }

  return err(res, 'Method not allowed', 405);
}
