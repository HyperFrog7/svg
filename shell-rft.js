// Shell worker for the `dist/svg` mirror (scope: the app directory).
//
// The shape follows breezeontop/svg and cherriunblocked/svg: root documents are
// loader shells, the app and every asset live under `p/`, and `mirror.json` is a
// signed manifest listing what the mirror should boot, warm and leave alone.
// This worker is the only piece that reads the manifest.
//
// It still does the two jobs the mirror needs from a worker:
//
//   * A GitHub-backed CDN cannot send the headers Drift needs, and isolation is
//     decided by the top-level document's own response, so the app document is
//     re-emitted with the COOP/COEP pair. The first visit is unisolated (no
//     worker is controlling it yet), so the document registers this worker and
//     reloads itself once.
//   * jsDelivr types `.html` as `text/plain; charset=utf-8` with `nosniff`, so
//     `/webblox/player.html` is served here as HTML; the player's own worker (a
//     more specific scope) takes over with the same headers once active.
//
// The manifest adds mirror discovery and an update path: on `prepare` this
// worker fetches `mirror.json` from the mirror heads, verifies its signature,
// and precaches the boot/warm lists into `ld-1`. Requests for payload files are
// answered from that cache first, then from `p/` beside the document.
//
// A navigation to a shell document is answered with the payload document once a
// manifest is held, under the same address, so the reader keeps the URL they
// opened and the app gets the COOP/COEP pair a file CDN will not send.

const CONFIG = {"dir":"p/","ref":"main","entry":"index.svg","docs":["index.svg","index.html"],"keys":["MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEgQA9LnCB+3ADSlt5IuOJTg+25LYo8k8VJsbG+dcxWsZLyu7ajLh1PPIqa+sgw0gqQdK1i+/kSWLU1QUegHsjFA=="],"heads":{"https":["L31mZXJ7QGd2cy83Z29yRnJlcHlIL2hnL3Rlbi5ydmlsZWRzai5uZGMvLzpzcHR0aA==","L31mZXJ7L2d2cy83Z29yRnJlcHlIL21vYy5rY2FodGlnLndhci8vOnNwdHRo","L31mZXJ7L2d2cy83Z29yRnJlcHlIL21vYy50bmV0bm9jcmVzdWJ1aHRpZy53YXIvLzpzcHR0aA==","L31mZXJ7QGd2cy83Z29yRnJlcHlIL2hnL3Rlbi5ydmlsZWRzai55bHRzYWYvLzpzcHR0aA==","L31mZXJ7QGd2cy83Z29yRnJlcHlIL2hnL3Rlbi5ydmlsZWRzai5lcm9jZy8vOnNwdHRo","L31mZXJ7QGd2cy83Z29yRnJlcHlIL2hnL3Rlbi5ydmlsZWRzai5mY2duaXRzZXQvLzpzcHR0aA==","L31mZXJ7QGd2cy83Z29yRnJlcHlIL2hnL3Rlbi5ydmlsZWRzai5saXRuYXVxLy86c3B0dGg="],"http":[],"fresh":["L31mZXJ7L2d2cy83Z29yRnJlcHlIL21vYy50bmV0bm9jcmVzdWJ1aHRpZy53YXIvLzpzcHR0aA==","L31mZXJ7L2d2cy83Z29yRnJlcHlIL21vYy5rY2FodGlnLndhci8vOnNwdHRo"]},"homes":["L31mZXJ7QGd2cy83Z29yRnJlcHlIL2hnL3Rlbi5ydmlsZWRzai5uZGMvLzpzcHR0aA==","L31mZXJ7L2d2cy83Z29yRnJlcHlIL21vYy5rY2FodGlnLndhci8vOnNwdHRo","L31mZXJ7QGd2cy83Z29yRnJlcHlIL2hnL3Rlbi5ydmlsZWRzai55bHRzYWYvLzpzcHR0aA==","L31mZXJ7QGd2cy83Z29yRnJlcHlIL2hnL3Rlbi5ydmlsZWRzai5lcm9jZy8vOnNwdHRo","L31mZXJ7QGd2cy83Z29yRnJlcHlIL2hnL3Rlbi5ydmlsZWRzai5mY2duaXRzZXQvLzpzcHR0aA==","L31mZXJ7QGd2cy83Z29yRnJlcHlIL2hnL3Rlbi5ydmlsZWRzai5saXRuYXVxLy86c3B0dGg="],"away":["webblox/","linux/"]};

const SCOPE = new URL(self.registration.scope);
const SCOPE_PATH = SCOPE.pathname;
const CACHE = "ld-1";
// The manifest this mirror publishes. The builder writes it beside the loader
// under the same name, so the worker never guesses another mirror's filename.
const MANIFEST = "mirror.json";
const SHELL_DOCUMENT = /\/(?:index|latest)\.(?:svg)$/;
const PLAYER_DOCUMENT = /\/webblox\/player\.html$/;
// Hydrogen's shell is a directory document (its index.html) served beside its
// own worker, so the outer mirror worker must answer both spellings as HTML
// and leave the site documents inside the mount to hydrogen's worker.
const HYDROGEN_DOCUMENT = /\/hydrogen\/(?:(?:index|served)\.html)?$/;
const ENTRY_ONLY = new URL(self.location.href).searchParams.has("entry");

const SHELL_HEADERS = {
  "cross-origin-opener-policy": "same-origin",
  // `credentialless` keeps Games/Music artwork loading from third parties
  // without CORP, which is the same pair `public/_headers` uses for the app.
  "cross-origin-embedder-policy": "credentialless",
  "cross-origin-resource-policy": "cross-origin",
  "cache-control": "no-store"
};

const PLAYER_HEADERS = {
  "cross-origin-opener-policy": "same-origin",
  // The engine runs pthreads over shared WebAssembly memory, so the player
  // folder opts into require-corp, exactly like `public/_headers`.
  "cross-origin-embedder-policy": "require-corp",
  "cross-origin-resource-policy": "same-origin",
  "cache-control": "no-store"
};

const HYDROGEN_HEADERS = {
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-embedder-policy": "require-corp",
  "cross-origin-resource-policy": "same-origin",
  "cache-control": "no-store"
};

const MIME = {
  js: "text/javascript",
  mjs: "text/javascript",
  css: "text/css",
  html: "text/html; charset=utf-8",
  svg: "image/svg+xml",
  json: "application/json",
  wasm: "application/wasm",
  woff2: "font/woff2",
  woff: "font/woff",
  otf: "font/otf",
  ttf: "font/ttf",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  avif: "image/avif",
  ico: "image/x-icon",
  txt: "text/plain; charset=utf-8"
};

const bytesOf = (base64) => Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
const decode64 = (value) => {
  try {
    return [...atob(value)].reverse().join("");
  } catch {
    return "";
  }
};
const normalizeHead = (head) => decode64(head) || head;
const mimeOf = (path) => MIME[path.slice(path.lastIndexOf(".") + 1).toLowerCase()] ?? "application/octet-stream";

function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), ms))
  ]);
}

async function verify(text, signature) {
  const encoded = new TextEncoder().encode(text);
  for (const key of CONFIG.keys) {
    try {
      const imported = await crypto.subtle.importKey(
        "spki",
        bytesOf(key),
        { name: "ECDSA", namedCurve: "P-256" },
        false,
        ["verify"]
      );
      if (await crypto.subtle.verify(
        { name: "ECDSA", hash: "SHA-256" },
        imported,
        bytesOf(signature),
        encoded
      )) {
        return true;
      }
    } catch {
      // A key that cannot be imported is one unusable key, not a failed check.
    }
  }
  return false;
}

let state = { manifest: null, home: null };
/** The background warm pass, held so it is not dropped between events. */
let warming = Promise.resolve();

function heads() {
  const ref = state.manifest?.ref ?? CONFIG.ref;
  return [...(CONFIG.heads.https ?? []), ...(CONFIG.heads.http ?? []), ...(CONFIG.heads.fresh ?? [])]
    .map(normalizeHead)
    .filter((head) => head !== "")
    .map((head) => head.includes("{ref}") ? head.replace("{ref}", ref) : head);
}

async function readManifest() {
  /*
   * The document's own directory comes first. A plain host (a static server, a
   * Pages deploy, a fork) publishes mirror.json beside the loader, and asking it
   * before the CDN is both faster and the only source that exists there. The
   * configured heads remain the fallback for a host that serves the loader but
   * lost its manifest.
   */
  const local = await readManifestFrom([SCOPE.href]).catch(() => null);
  if (local) return local;
  try {
    return await readManifestFrom(heads());
  } catch {
    // A mirror set that throws is a mirror set that is not there.
    return null;
  }
}

async function readManifestFrom(sources) {
  const candidates = await Promise.all(
    sources.map((head) => withTimeout(
      fetch(`${head}${MANIFEST}`, { cache: "no-store", credentials: "omit", mode: "cors" })
        .then((response) => (response.ok ? response.text() : null)),
      6000
    ).catch(() => null))
  );
  for (let index = 0; index < candidates.length; index += 1) {
    const text = candidates[index];
    if (text === null) continue;
    let envelope;
    try {
      envelope = JSON.parse(text);
    } catch {
      continue;
    }
    if (!envelope || typeof envelope.m !== "string" || typeof envelope.s !== "string") continue;
    if (!(await verify(envelope.m, envelope.s))) continue;
    let manifest;
    try {
      manifest = JSON.parse(envelope.m);
    } catch {
      continue;
    }
    if (!manifest || manifest.v !== 1 || typeof manifest.dir !== "string") continue;
    if (!Array.isArray(manifest.boot) || !manifest.files) continue;
    return { manifest, text, home: sources[index] };
  }
  return null;
}

async function putState() {
  const cache = await caches.open(CACHE);
  await cache.put(
    new URL("~ld/state", SCOPE),
    new Response(JSON.stringify({
      seq: state.manifest?.seq ?? 0,
      home: state.home ?? "",
      text: state.text ?? ""
    }), { headers: { "content-type": "application/json" } })
  );
}

async function loadState() {
  try {
    const cache = await caches.open(CACHE);
    const saved = await cache.match(new URL("~ld/state", SCOPE));
    if (!saved) return;
    const parsed = await saved.json();
    if (!parsed?.text) return;
    const envelope = JSON.parse(parsed.text);
    if (!(await verify(envelope.m, envelope.s))) return;
    const manifest = JSON.parse(envelope.m);
    if (manifest.v === 1) state = { manifest, home: parsed.home || null, text: parsed.text };
  } catch {
    // A corrupt cache entry is repaired by the next prepare, not by failing.
  }
}
const booted = loadState();

function reply(event, payload) {
  if (event.source) event.source.postMessage(payload);
  else if (event.ports?.[0]) event.ports[0].postMessage(payload);
}

async function prepare(event) {
  await booted;
  /*
   * The manifest read is bounded from here and not only from inside: a
   * cross-origin fetch made from a worker can sit unsettled for as long as the
   * browser likes, and a message that never answers is a page stuck on
   * "Loading". Nine seconds is a slow mirror, not an absent one.
   */
  const found = await withTimeout(readManifest(), 9000).catch(() => null);
  if (!found) {
    reply(event, { ld: "failed", why: "unreachable" });
    return;
  }
  const { manifest, text, home } = found;
  // A mirror can serve an older manifest than the one already installed. The
  // sequence number is what makes that safe to ignore.
  if (state.manifest && state.manifest.seq > manifest.seq) {
    reply(event, { ld: "ready", manifest: state.manifest });
    return;
  }
  state = { manifest, home, text };
  await putState();
  const cache = await caches.open(CACHE);
  /*
   * Boot files decide whether the app can start, so they are fetched before the
   * page is told to reload; the warm list is everything else the app will ask
   * for and can arrive after it is running. Waiting for all of it made a cold
   * jsDelivr visit a twelve-second splash for files the reader was not looking
   * at yet.
   */
  const boot = manifest.boot ?? [];
  const warm = manifest.warm ?? [];
  let done = 0;
  for (const file of boot) {
    const logical = new URL(manifest.dir + file, SCOPE);
    if (await cache.match(logical)) {
      done += 1;
      reply(event, { ld: "progress", done, total: boot.length });
      continue;
    }
    try {
      const response = await fetch(new URL(manifest.dir + file, home), {
        cache: "no-store",
        credentials: "omit",
        mode: "cors"
      });
      if (!response.ok) continue;
      const bytes = await response.arrayBuffer();
      const listed = manifest.files[file];
      if (Array.isArray(listed) && Number.isInteger(listed[1]) && listed[1] !== bytes.byteLength) {
        continue;
      }
      if (Array.isArray(listed) && typeof listed[0] === "string") {
        const digest = await crypto.subtle.digest("SHA-256", bytes);
        const encoded = btoa(String.fromCharCode(...new Uint8Array(digest)));
        if (encoded !== listed[0]) continue;
      }
      await cache.put(
        logical,
        new Response(bytes, { headers: { "content-type": mimeOf(file) } })
      );
      done += 1;
      reply(event, { ld: "progress", done, total: boot.length });
    } catch {
      // One file a mirror lacks is not a failed build; the request falls
      // through to the network path.
    }
  }
  reply(event, { ld: "ready", manifest });
  // Kept in a variable so the worker is not free to drop the loop between
  // events; the answer to a warm fetch is the cache entry it leaves behind.
  warming = warmCache(manifest, home, warm).catch(() => undefined);
}

/** Fetch the rest of the manifest into the cache, best effort, in order. */
async function warmCache(manifest, home, files) {
  const cache = await caches.open(CACHE);
  for (const file of files) {
    const logical = new URL(manifest.dir + file, SCOPE);
    if (await cache.match(logical)) continue;
    try {
      const response = await fetch(new URL(manifest.dir + file, home), {
        cache: "no-store",
        credentials: "omit",
        mode: "cors"
      });
      if (!response.ok) continue;
      const bytes = await response.arrayBuffer();
      const listed = manifest.files[file];
      if (Array.isArray(listed) && Number.isInteger(listed[1]) && listed[1] !== bytes.byteLength) {
        continue;
      }
      if (Array.isArray(listed) && typeof listed[0] === "string") {
        const digest = await crypto.subtle.digest("SHA-256", bytes);
        const encoded = btoa(String.fromCharCode(...new Uint8Array(digest)));
        if (encoded !== listed[0]) continue;
      }
      await cache.put(
        logical,
        new Response(bytes, { headers: { "content-type": mimeOf(file) } })
      );
    } catch {
      // A warm file a mirror lacks is a request the app will make itself.
    }
  }
}

/*
 * Nothing here may leave a registration half-installed. Chromium reports a
 * rejected waitUntil as a worker error, and a version that errored during its
 * install sits in `installing` for as long as the page is open: the document
 * then never reloads into the isolated copy this worker exists to serve. So a
 * mirror that cannot be reached is a message to the page, never a rejection.
 */
self.addEventListener("install", (event) => {
  // A redeploy must take over without leaving the old worker in charge.
  event.waitUntil(self.skipWaiting().catch(() => undefined));
});

self.addEventListener("activate", (event) => {
  // The open document was loaded by whatever ran before this; claim it so the
  // reload that follows is answered here.
  event.waitUntil(self.clients.claim().catch(() => undefined));
});

self.addEventListener("message", (event) => {
  const data = event.data;
  if (data?.ld === "prepare") {
    event.waitUntil(
      withTimeout(prepare(event), 25000).catch(() => reply(event, { ld: "failed", why: "unreachable" }))
    );
    return;
  }
  if (!data || data.drift !== "shell?") return;
  const replyPort = event.ports?.[0];
  const message = { drift: "shell", build: true };
  if (replyPort) replyPort.postMessage(message);
  else if (event.source) event.source.postMessage(message);
});

/*
 * The payload document is served at the mirror root, so its relative paths have
 * to point back into the payload directory: one `<base>`, and the app resolves
 * every asset against `b/` exactly as it does in `dist/`.
 */
function withBase(bytes, root, dir) {
  const text = new TextDecoder().decode(bytes);
  const head = /<head(\s[^>]*)?>/i;
  if (!head.test(text)) return bytes;
  const base = new URL(dir, root).href;
  return new TextEncoder().encode(
    text.replace(head, (tag) => `${tag}<base href="${base}"/>`)
  );
}

const contentTypeOf = (pathname) =>
  pathname.endsWith(".xml")
    ? "application/xml; charset=utf-8"
    : pathname.endsWith(".html")
      ? "text/html; charset=utf-8"
      : "image/svg+xml";

function shellResponseHeaders(type) {
  const headers = new Headers();
  for (const [name, value] of Object.entries(SHELL_HEADERS)) headers.set(name, value);
  headers.set("content-type", type);
  return headers;
}

/*
 * The payload document is the app itself: the same bytes that live under `p/`,
 * re-served at the mirror root with a `<base>` that points its relative paths
 * back into `p/`. A warm mirror answers from the manifest's cache, so a repeat
 * visit starts without asking the CDN for the app at all. This is the document
 * a prepared mirror hands the browser in place of the loader, which is why the
 * address bar keeps the URL the reader typed.
 */
async function payloadDocument(file, base, { cache = true } = {}) {
  if (cache) {
    const store = await caches.open(CACHE);
    const hit = await store.match(new URL(CONFIG.dir + file, SCOPE));
    if (hit) {
      return withBase(new Uint8Array(await hit.arrayBuffer()), base, CONFIG.dir);
    }
  }
  const upstream = await fetch(new URL(CONFIG.dir + file, base).href, {
    // A commit URL never changes, so it may be reused; the branch copy is
    // exactly what the handover exists to skip.
    cache: cache ? "no-store" : "force-cache",
    credentials: "omit",
    mode: "cors",
    redirect: "follow"
  });
  if (!upstream.ok) throw new Error("payload missing");
  return withBase(new Uint8Array(await upstream.arrayBuffer()), base, CONFIG.dir);
}

const CHECK_MS = 60_000;
let checkedAt = 0;

/*
 * The manifest is the mirror's own version marker: a newer `seq` means the app
 * on this address is out of date. The loader is what reseeds the cache, so a
 * moved manifest answers the navigation with the loader instead of the app, the
 * loader prepares the new build, and its reload lands on the new one.
 *
 * Only the copy beside this document is consulted. Comparing against a further
 * mirror would answer "newer" for as long as the CDN edge lagged that mirror,
 * and every reload would be handed the loader again: a build that is newer in a
 * place this worker cannot prepare from is not an update.
 */
async function manifestMoved() {
  if (Date.now() - checkedAt < CHECK_MS) return false;
  checkedAt = Date.now();
  const found = await readManifestFrom([SCOPE.href]).catch(() => null);
  if (!found) return false;
  return !state.manifest || found.manifest.seq > state.manifest.seq;
}

/** The hydrogen shell document as HTML, with the isolation pair it expects. */
function hydrogenDocumentHeaders() {
  const headers = new Headers();
  for (const [name, value] of Object.entries(HYDROGEN_HEADERS)) headers.set(name, value);
  headers.set("content-type", "text/html; charset=utf-8");
  return headers;
}

async function hydrogenDocument() {
  await booted;
  const names = ["hydrogen/index.html", "hydrogen/served.html"];
  const store = await caches.open(CACHE);
  for (const file of names) {
    const key = new URL(CONFIG.dir + file, SCOPE);
    const hit = await store.match(key);
    if (hit) {
      return new Response(await hit.arrayBuffer(), { headers: hydrogenDocumentHeaders() });
    }
  }
  for (const file of names) {
    const key = new URL(CONFIG.dir + file, SCOPE);
    try {
      const upstream = await fetch(key.href, {
        cache: "no-store",
        credentials: "omit",
        mode: "cors",
        redirect: "follow"
      });
      if (!upstream.ok) continue;
      const bytes = await upstream.arrayBuffer();
      await store
        .put(key, new Response(bytes.slice(0), { headers: { "content-type": "text/html; charset=utf-8" } }))
        .catch(() => undefined);
      return new Response(bytes, { headers: hydrogenDocumentHeaders() });
    } catch {
      // A missing candidate is tried under its other spelling, then reported.
    }
  }
  return new Response("hydrogen is missing from this build", {
    status: 404,
    headers: hydrogenDocumentHeaders()
  });
}

/** Same-origin hydrogen assets keep the isolation headers its worker expects. */
function hydrogenAssetResponse(response, key) {
  if (!key.startsWith("hydrogen/")) return response;
  const headers = new Headers(response.headers);
  for (const name of ["content-encoding", "content-length", "transfer-encoding"]) {
    headers.delete(name);
  }
  headers.set("cross-origin-resource-policy", "same-origin");
  headers.set("cross-origin-embedder-policy", "require-corp");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers
  });
}

async function fetchDocument(url) {
  await booted;
  // A request for the mirror directory itself (`.../gh/owner/repo@ref/`) is the
  // app document, not the CDN's directory listing: the about:blank decoy frames
  // this address, and a GitHub-backed CDN answers it with an HTML listing its
  // own headers refuse to frame.
  const atRoot = url.pathname === SCOPE_PATH;
  const name = atRoot ? "index.html" : (/([^/]+)$/.exec(url.pathname)?.[1] ?? CONFIG.entry);
  const payloadName = name === "latest.svg" ? "index.svg" : name;
  const type = atRoot ? "text/html; charset=utf-8" : contentTypeOf(url.pathname);
  const moved = state.manifest ? await manifestMoved() : false;

  if ((state.manifest || atRoot) && url.searchParams.get("ld") !== "0" && !moved) {
    try {
      const bytes = await payloadDocument(payloadName, SCOPE, { cache: Boolean(state.manifest) });
      return new Response(bytes, { headers: shellResponseHeaders(type) });
    } catch {
      // A payload this mirror cannot produce is a loader's job, not a blank page.
    }
  }

  // The loader as the mirror published it. Its body is re-wrapped, so framing
  // headers from the CDN would make the browser decode it twice.
  const source = atRoot ? new URL("index.html", url) : url;
  const upstream = await fetch(source.href, {
    cache: "no-store",
    credentials: "same-origin",
    redirect: "follow"
  });
  const headers = new Headers(upstream.headers);
  for (const name of ["content-encoding", "content-length", "transfer-encoding"]) {
    headers.delete(name);
  }
  for (const [name, value] of Object.entries(SHELL_HEADERS)) headers.set(name, value);
  headers.set("content-type", type);
  return new Response(upstream.body, { status: upstream.status, headers });
}

/** Whole images already fetched, by URL, so many ranges cost one download. */
const imageBytes = new Map();
/** A split image's parts, by part URL, and its manifest, by manifest URL. */
const partBytes = new Map();
const imageManifests = new Map();

/** `debian-slim.erofs` sits beside `debian-slim.json`. */
function imageManifestUrl(url) {
  const name = url.pathname.slice(url.pathname.lastIndexOf("/") + 1);
  return new URL(name.replace(/\.erofs$/, ".json"), url);
}

function readImageManifest(url) {
  const key = imageManifestUrl(url).href;
  if (!imageManifests.has(key)) {
    imageManifests.set(key, (async () => {
      const response = await fetch(key, { credentials: "omit", cache: "no-store" });
      if (!response.ok) return null;
      const value = await response.json().catch(() => null);
      if (!value || !Number.isSafeInteger(value.size) || !Array.isArray(value.parts)) return null;
      return value;
    })().catch(() => null));
  }
  return imageManifests.get(key);
}

function readPart(base, file) {
  const key = new URL(file, base).href;
  if (!partBytes.has(key)) {
    partBytes.set(key, (async () => {
      const response = await fetch(key, { credentials: "omit" });
      if (!response.ok) throw new Error(`image part ${response.status}`);
      return new Uint8Array(await response.arrayBuffer());
    })().catch((error) => {
      // A failed part is a retry next time, not a permanently broken image.
      partBytes.delete(key);
      throw error;
    }));
  }
  return partBytes.get(key);
}

function readImage(url) {
  const key = url.href;
  const pending = imageBytes.get(key);
  if (pending) return pending;
  const work = (async () => {
    const store = await caches.open(CACHE);
    const cached = await store.match(key);
    if (cached) return new Uint8Array(await cached.arrayBuffer());
    const response = await fetch(key, { credentials: "omit" });
    if (!response.ok) throw new Error(`image ${response.status}`);
    /*
     * A path the app does not carry falls through to the payload's own
     * index document, which is a 200 of HTML. That is not an image: the page
     * probes two spellings for every disk and has to be told this one is not
     * here, or it mounts a document.
     */
    if ((response.headers.get("content-type") ?? "").startsWith("text/html")) throw new Error("image missing");
    await store.put(key, response.clone());
    return new Uint8Array(await response.arrayBuffer());
  })().catch((error) => {
    imageBytes.delete(key);
    throw error;
  });
  imageBytes.set(key, work);
  return work;
}

/**
 * The bytes for `[from, to]` of a split image, pulled part by part.
 *
 * Only the parts the range touches are fetched, so a boot that reads the front
 * of the image downloads the first part and part of the next, not the whole
 * file. Each part stays in memory once it is here, because a boot's reads come
 * back to the same metadata blocks.
 */
async function manifestSlice(url, manifest, from, to) {
  /*
   * A manifest carries `base` when its parts are published elsewhere, which is
   * how this mirror points at the distro repository instead of carrying sixty
   * megabytes of disk image itself. Without it the parts sit beside the
   * manifest, which is what a locally split image looks like.
   */
  const base = typeof manifest.base === "string" ? new URL(manifest.base, url) : new URL("./", url);
  const pieces = [];
  let offset = 0;
  for (const part of manifest.parts) {
    const start = offset;
    const end = offset + part.size;
    offset = end;
    if (end <= from) continue;
    if (start > to) break;
    const bytes = await readPart(base, part.file);
    pieces.push(bytes.subarray(Math.max(from, start) - start, Math.min(to + 1, end) - start));
  }
  const total = pieces.reduce((sum, piece) => sum + piece.length, 0);
  if (total !== to - from + 1) throw new Error("image parts are short");
  if (pieces.length === 1) return pieces[0];
  const slice = new Uint8Array(total);
  let at = 0;
  for (const piece of pieces) {
    slice.set(piece, at);
    at += piece.length;
  }
  return slice;
}

const IMAGE_HEADERS = {
  "content-type": "application/octet-stream",
  "accept-ranges": "bytes",
  "cache-control": "no-store"
};

async function headImage(url) {
  const manifest = await readImageManifest(url);
  if (manifest) {
    return new Response(null, {
      status: 200,
      headers: { ...IMAGE_HEADERS, "content-length": String(manifest.size) }
    });
  }
  const response = await fetch(url.href, { method: "HEAD", credentials: "omit" });
  if ((response.headers.get("content-type") ?? "").startsWith("text/html")) {
    return new Response(null, { status: 404, headers: { ...IMAGE_HEADERS } });
  }
  const length = response.headers.get("content-length");
  return new Response(null, {
    status: response.status,
    headers: length === null ? { ...IMAGE_HEADERS } : { ...IMAGE_HEADERS, "content-length": length }
  });
}

async function rangeImage(url, request) {
  if (request.method === "HEAD") return headImage(url);

  const manifest = await readImageManifest(url);
  let total = manifest?.size ?? 0;
  let whole = null;
  if (!manifest) {
    try {
      whole = await readImage(url);
    } catch {
      return new Response("image missing", { status: 404, headers: { "cache-control": "no-store" } });
    }
    total = whole.length;
  }

  const match = /^bytes=(\d*)-(\d*)$/.exec((request.headers.get("range") ?? "").trim());
  if (!match || (match[1] === "" && match[2] === "")) {
    if (whole !== null) {
      return new Response(whole, {
        status: 200,
        headers: { ...IMAGE_HEADERS, "content-length": String(whole.length) }
      });
    }
    const all = await manifestSlice(url, manifest, 0, total - 1);
    return new Response(all, {
      status: 200,
      headers: { ...IMAGE_HEADERS, "content-length": String(all.length) }
    });
  }

  const from = match[1] === "" ? total - Number(match[2]) : Number(match[1]);
  const to = match[1] === "" || match[2] === "" ? total - 1 : Math.min(Number(match[2]), total - 1);
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || from >= total || to < from) {
    return new Response(null, {
      status: 416,
      headers: { "content-range": `bytes */${total}`, ...IMAGE_HEADERS }
    });
  }

  let slice;
  try {
    slice = whole !== null ? whole.subarray(from, to + 1) : await manifestSlice(url, manifest, from, to);
  } catch {
    return new Response("image part missing", { status: 404, headers: { "cache-control": "no-store" } });
  }
  return new Response(slice, {
    status: 206,
    headers: {
      ...IMAGE_HEADERS,
      "content-length": String(slice.length),
      "content-range": `bytes ${from}-${to}/${total}`
    }
  });
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }

  /*
   * A disk image is read with `Range` requests, and a file CDN answers a Range
   * header with a 200 and the whole body, which a kernel cannot mount: the
   * engine demands a 206 with an exact `Content-Range`. The image is fetched
   * here instead, whole when it fits or part by part when it was published
   * split, and sliced into the partial responses the guest asks for. `HEAD`
   * answers the size, which is how the page decides the image is there.
   */
  if (url.origin === SCOPE.origin && url.pathname.startsWith(SCOPE_PATH) && url.pathname.endsWith(".erofs")) {
    if (request.method === "GET" || request.method === "HEAD") {
      event.respondWith(rangeImage(url, request));
    }
    return;
  }

  if (request.method !== "GET") return;

  if (request.mode === "navigate") {
    const hydrogen = HYDROGEN_DOCUMENT.test(url.pathname);
    const svg =
      url.pathname === SCOPE_PATH ||
      SHELL_DOCUMENT.test(url.pathname) ||
      /\/index\.html$/.test(url.pathname);
    const player = !hydrogen && !svg && PLAYER_DOCUMENT.test(url.pathname);
    if (hydrogen) {
      event.respondWith(hydrogenDocument());
      return;
    }
    if (player) {
      event.respondWith((async () => {
        const upstream = await fetch(url.href, { cache: "no-store", credentials: "same-origin" });
        const headers = new Headers(upstream.headers);
        for (const name of ["content-encoding", "content-length", "transfer-encoding"]) {
          headers.delete(name);
        }
        for (const [name, value] of Object.entries(PLAYER_HEADERS)) headers.set(name, value);
        headers.set("content-type", "text/html; charset=utf-8");
        return new Response(upstream.body, { status: upstream.status, headers });
      })());
      return;
    }
    if (svg) {
      // One address, two answers: the loader until a manifest is in hand, the
      // app after it. Nothing in the URL says which.
      event.respondWith(fetchDocument(url));
      return;
    }
    return;
  }

  // The payload is already under `p/`; answer it from the manifest's cache
  // before the network, so a warm mirror starts without re-downloading the
  // bundle. Anything else falls through to the proxy runtime below.
  if (url.origin !== SCOPE.origin || !url.pathname.startsWith(SCOPE_PATH)) return;
  const relative = url.pathname.slice(SCOPE_PATH.length);
  const inPayload = relative.startsWith(CONFIG.dir);
  const key = inPayload ? relative.slice(CONFIG.dir.length) : relative;
  if (!state.manifest?.files || state.manifest.files[key] === undefined) return;
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const cached = await cache.match(url.href);
    if (cached) return hydrogenAssetResponse(cached, key);
    const response = await fetch(request);
    if (response.ok) await cache.put(url.href, response.clone());
    return hydrogenAssetResponse(response, key);
  })());
});

/*
 * The vendored proxy worker installs its own listeners from here. Ours was
 * registered first, so it sees each request before that one and only claims the
 * payload and these documents; everything else falls through untouched.
 *
 * That worker finds its runtime files beside itself, and beside itself is only
 * true when it is the script the browser registered. Here it is an import, so
 * `self.location` is this file: the directory is published for it to read, and
 * without that its imports resolve above `b/` and the whole script fails to
 * evaluate, which is a worker that never registers at all.
 */
if (!ENTRY_ONLY) {
  self.__driftAppRoot = new URL(CONFIG.dir, self.location.href).href;
  importScripts(new URL(`${CONFIG.dir}worker.js`, self.location.href).href);
}
