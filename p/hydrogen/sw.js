/**
 * The hybrid router.
 *
 * A service worker has no DOM, so it cannot parse or rewrite a page: that work
 * belongs to the shell, which already owns the parser, the relay and the
 * extension host. What a worker can do is give the rewritten document an address
 * of its own, and that is the whole difference between the two modes.
 *
 * So this file routes and nothing else. It claims one path prefix, asks the page
 * for the document over a port the page opened, and answers with what comes back.
 *
 * The page opens the port rather than the worker finding the page, because a
 * worker can only message the clients it controls and a message to a client it
 * does not have is dropped instead of queued. One port also means one place where
 * a dead page is noticed.
 */
const VERSION = "hydrogen-hybrid-1";
const TEXT_ENCODER = new TextEncoder();
const CACHE_MAX_AGE = /max-age\s*=\s*(\d+)/;
const CACHE_MEDIA_TYPE = /^(?:video|audio)\//;
/** How long one streamed subresource waits for the page before giving up. */
const ASSET_WAIT_MS = 20000;
/**
 * Where a document lives, derived from this script's own address.
 *
 * Not from the registration scope: the worker is served from `h/` and scoped to
 * the app root, so `./p/` against the scope would be `/p/` while the page asks for
 * `/h/p/`, and the two would disagree without either of them being wrong.
 */
const DOCUMENT_PREFIX = new URL("./p/", self.location.href).pathname;
/**
 * The directory this worker owns, with its trailing slash.
 *
 * Read from the registration scope rather than from this script's own address:
 * at the root of an origin the worker is served from `h/` and scoped to `/`, so
 * the two are different on purpose, and the scope is the one that says which part
 * of the origin is a document's address. On a host that gives a project a path the
 * worker is served beside the page and the two agree.
 */
const MOUNT_PATH = new URL(self.registration.scope).pathname;
// The two names a document address carries. They are appended after the site's
// own query, so the path a page reads back is the site's path and its query comes
// first; these two are the only part of the address the site did not write.
const TOKEN_PARAM = "__hydrogen_frame";
/**
 * The last few things the page said it was doing, in order.
 *
 * A tab whose main thread stops answers no question, including "where did you
 * stop". This log lives in the worker, which is another thread, so it survives a
 * page that does not. A probe reads it from node, not from the page.
 */
const phases = [];
const PHASE_CAP = 60;
const PHASES_URL = new URL("./phases", self.location.href).href;
const PHASES_PATH = new URL(PHASES_URL).pathname;
let pendingPhases = [];
let phaseFlush = 0;
function notePhase(name, at) {
  const one = { name: String(name).slice(0, 40), at: Number(at) || Date.now() };
  phases.push(one);
  while (phases.length > PHASE_CAP) {
    phases.shift();
  }
  pendingPhases.push(one);
  if (pendingPhases.length > PHASE_CAP) {
    pendingPhases.splice(0, pendingPhases.length - PHASE_CAP);
  }
  if (phaseFlush !== 0) {
    return;
  }
  // One post a second, because a heartbeat is two a second and a request per beat
  // is traffic a page in trouble does not need. A worker's own fetch does not come
  // back through this handler, so this cannot feed itself.
  phaseFlush = setTimeout(() => {
    const batch = pendingPhases;
    pendingPhases = [];
    phaseFlush = 0;
    if (batch.length === 0) {
      return;
    }
    fetch(PHASES_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(batch)
    }).catch(() => undefined);
  }, 1000);
}
const ORIGIN_PARAM = "__hydrogen_site";

/**
 * The shell's own files beside this worker.
 *
 * A frame isolated with require-corp can start a worker only from a script
 * that carries the isolation pair itself, and a file CDN sends neither on a
 * plain asset. This worker owns the mount, so it re-emits those files with the
 * headers instead of passing them through.
 */
const SHELL_ASSETS = new Set([
  "sw.js",
  "engine.js",
  "engine-worker.js",
  "libcurl.wasm",
  "warp-core.wasm"
]);

async function isolatedShellAsset(request) {
  const response = await fetch(request);
  if (!response.ok) return response;
  const headers = new Headers(response.headers);
  for (const name of ["content-encoding", "content-length", "transfer-encoding"]) {
    headers.delete(name);
  }
  headers.set("cross-origin-embedder-policy", "require-corp");
  headers.set("cross-origin-resource-policy", "same-origin");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers
  });
}

/** The site's own query, with this profile's parameters cut off the end. */
function siteSearchOf(url) {
  const search = url.search;
  const at = search.indexOf(`&${TOKEN_PARAM}=`);
  if (at === -1) {
    return search.startsWith(`?${TOKEN_PARAM}=`) ? "" : search;
  }
  return search.slice(0, at);
}
/**
 * Where a subresource the page has not fetched yet lives.
 *
 * A document can be delivered before its pictures are: every address that would
 * have been fetched up front points here instead, the frame paints, and each
 * request arrives one at a time and goes to the page, which owns the relay. The
 * document is no longer a gate for its assets.
 */
const ASSET_PREFIX = new URL("./a/", self.location.href).pathname;

/** The port the page opened, and the questions waiting on it. */
let channel = null;
let serial = 0;
const waiting = new Map();
/**
 * Pages asked to reconnect their port after this worker restarted.
 *
 * An idle worker is killed and later restarted with empty memory: no channel,
 * no owners. Until a page re-hellos, every asset it is asked for fails 503
 * and every document ask fails outright — which is how a long Discord
 * session used to lose all its images at once until the shell reloaded.
 * waitForHello asks every client to reconnect (the page side listens for
 * "rehello" and re-hellos with its existing token, in hybrid.js) and waits
 * a short grace for one of them to land.
 */
const helloWaiters = [];
function waitForHello(timeoutMs = 3000) {
  if (channel !== null) {
    return Promise.resolve(true);
  }
  return new Promise((resolve) => {
    const waiter = { resolve: null };
    const timer = setTimeout(() => {
      const at = helloWaiters.indexOf(waiter);
      if (at !== -1) {
        helloWaiters.splice(at, 1);
      }
      resolve(false);
    }, timeoutMs);
    waiter.resolve = (value) => {
      clearTimeout(timer);
      resolve(value);
    };
    helloWaiters.push(waiter);
    self.clients
      .matchAll({ includeUncontrolled: true })
      .then((clients) => {
        for (const client of clients) {
          try {
            client.postMessage({ hydrogen: "hybrid", type: "rehello" });
          } catch (error) {}
        }
      })
      .catch(() => {});
  });
}
/**
 * Documents the page handed over before it navigated.
 *
 * The page can rewrite a document before the frame asks for it, so the ordinary
 * navigation does not have to wait for a question and an answer: it finds the
 * document already here. Keyed by token and address, and consumed once, so a
 * document prepared for one navigation cannot answer another.
 */
const ready = new Map();

/**
 * Documents the page is still writing.
 *
 * A prepared document is a string the page finished before it navigated. A
 * streamed one is the same document with the walk still running: the response
 * goes out the moment the frame asks for it, the page feeds it a chunk at a
 * time, and the browser parses the head while the walk is still on the body.
 * That is the difference between the reader waiting for the walk and the reader
 * racing it.
 *
 * Keyed by token and address like `ready`, and it stays here until the page
 * says it is finished, because the chunks are still coming.
 */
const writing = new Map();

/** How long a page may stay silent in the middle of a document. */
const WRITE_MS = 30000;

/**
 * What the worker was asked to do.
 *
 * A frame served by this worker is controlled, so every subresource it requests
 * reaches the fetch handler even when the answer is "not mine". That cost is
 * invisible in a page's own timings and is the thing to watch when a document
 * looks slower for no reason, so it is counted rather than guessed.
 */
const stats = { fetches: 0, documents: 0, prepared: 0, asked: 0, passed: 0, assetMs: 0, assetMax: 0, assetBytes: 0 };
const assetLog = [];
/** Subresources being read as they arrive, by the id the page answers. */
const assetStreams = new Map();
/** Whether the page says it can hold a subresource open. */
let streamAssets = false;
/** Which page owns which token. Two shells on one origin share this worker. */
const owners = new Map();

/**
 * Routes for document addresses that carry no profile parameters.
 *
 * The page sends the site address before it navigates (a stream opened, a
 * prepared document, a handed-over frame), so the worker knows which origin a
 * plain path and query belong to. The maps are bounded and consumed in order; a
 * reload or a history entry is tied to the frame's own client id.
 */
const pendingRoutes = new Map();
let pendingRouteCount = 0;
const clientRoutes = new Map();
const pathRoutes = new Map();

/** The path and query a document address is shown at. */
function displayOfSite(siteUrl) {
  try {
    const parsed = new URL(siteUrl);
    return parsed.pathname + parsed.search;
  } catch {
    return "";
  }
}

function registerPendingRoute(siteUrl, token) {
  if (typeof siteUrl !== "string" || typeof token !== "string" || token === "") {
    return;
  }
  const display = displayOfSite(siteUrl);
  if (display === "") {
    return;
  }
  let list = pendingRoutes.get(display);
  if (list === undefined) {
    list = [];
    pendingRoutes.set(display, list);
  }
  // The walk registers a frame before its document is ready, and the ready
  // message registers it again with the bytes. One route is one navigation, so
  // the second announcement updates the first rather than queueing a second.
  const known = list.findIndex((entry) => entry.token === token && entry.target === siteUrl);
  if (known !== -1) {
    return;
  }
  list.push({ token, target: siteUrl });
  pendingRouteCount += 1;
  while (pendingRouteCount > 128) {
    const oldest = pendingRoutes.keys().next().value;
    const entries = pendingRoutes.get(oldest);
    entries.shift();
    pendingRouteCount -= 1;
    if (entries.length === 0) {
      pendingRoutes.delete(oldest);
    }
  }
}

function takePendingRoute(display) {
  const list = pendingRoutes.get(display);
  if (list === undefined || list.length === 0) {
    return null;
  }
  const route = list.shift();
  pendingRouteCount -= 1;
  if (list.length === 0) {
    pendingRoutes.delete(display);
  }
  return route;
}

function rememberClientRoute(id, route) {
  if (typeof id !== "string" || id === "") {
    return;
  }
  clientRoutes.delete(id);
  clientRoutes.set(id, route);
  while (clientRoutes.size > 128) {
    clientRoutes.delete(clientRoutes.keys().next().value);
  }
}

function rememberPathRoute(display, route) {
  pathRoutes.delete(display);
  pathRoutes.set(display, route);
  while (pathRoutes.size > 64) {
    pathRoutes.delete(pathRoutes.keys().next().value);
  }
}

/** The kind a subresource address names, by its one letter mark. */
const ASSET_KINDS = { m: "module", j: "script", s: "style" };

function readyKey(token, url) {
  return `${token}\u0000${url}`;
}

/*
 * The worker's own last failure.
 *
 * A service worker's exceptions go to the browser's console and nowhere the page
 * can see them, so a document that fails to build reads as a frame that shows
 * nothing. Keeping the last one here is what makes it a string a probe can ask
 * for.
 */
self.addEventListener("error", (event) => {
  globalThis.__swError = `${String(event.message ?? "")} @ ${String(event.filename ?? "")}:${String(event.lineno ?? "")}`;
});
self.addEventListener("unhandledrejection", (event) => {
  const reason = event.reason;
  globalThis.__swError = reason instanceof Error ? `${reason.name}: ${reason.message}` : String(reason);
});

// A probe can ask the worker what it is holding. Off the protocol on purpose:
// nothing here is read by the page.
globalThis.__swDebug = () => ({
  stats: { ...stats },
  phases: phases.map((one) => `${one.at % 100000} ${one.name}`),
  streams: [...assetStreams.entries()].map(([id, entry]) => ({
    id,
    target: String(entry.target ?? "").slice(-40),
    chunks: entry.chunks.length,
    ended: entry.ended === true,
    live: entry.controller !== null,
    error: entry.error
  })),
  assets: [...assetLog].sort((left, right) => right.bytes - left.bytes).slice(0, 12),
  writing: [...writing.entries()].map(([key, entry]) => ({
    key: key.slice(-46),
    chunks: entry.chunks.length,
    taken: entry.taken === true,
    ended: entry.ended === true,
    flushing: typeof entry.flush === "function"
  }))
});

self.addEventListener("install", (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      await self.clients.claim();
      // Every other build's cache is dead weight now: its entries were rewritten
      // by code that no longer exists.
      try {
        const names = await caches.keys();
        await Promise.all(
          names
            .filter((name) => name.startsWith("hydrogen-subresources-") && name !== CACHE_NAME)
            .map((name) => caches.delete(name))
        );
      } catch {
        // A browser with no Cache API is a browser that fetches every time.
      }
    })()
  );
});

/**
 * Every message the page sends rides the port it opened, so there is one place
 * that reads them: a prepared document, or the answer to a question.
 */
function onPageMessage(data) {
  if (data === null || typeof data !== "object" || data.hydrogen !== "hybrid") {
    return;
  }
  if (data.type === "ping") {
    channel?.postMessage({ hydrogen: "hybrid", type: "ping-pong", nonce: data.nonce });
    return;
  }
  if (data.type === "phase") {
    notePhase(data.name, data.at);
    return;
  }
  if (data.type === "stats") {
    channel?.postMessage({ hydrogen: "hybrid", type: "stats-reply", stats: { ...stats } });
    return;
  }
  if (data.type === "ready") {
    if (typeof data.html !== "string" || typeof data.url !== "string") {
      channel?.postMessage({ hydrogen: "hybrid", type: "ready-reply", ok: false, nonce: data.nonce });
      return;
    }
    ready.set(readyKey(data.token, data.url), { html: data.html, finalUrl: data.finalUrl ?? data.url });
    // Frames prepared in the same breath as the document that owns them: they
    // are documents too, and the walk that wrote them already fetched them, so
    // the worker answers instead of asking.
    const frameList = Array.isArray(data.frames) ? data.frames : [];
    if (!frameList.some((frame) => frame?.url === data.url)) {
      registerPendingRoute(data.url, data.token);
    }
    for (const frame of frameList) {
      if (typeof frame?.html !== "string" || typeof frame?.url !== "string") {
        continue;
      }
      ready.set(readyKey(data.token, frame.url), {
        html: frame.html,
        finalUrl: frame.finalUrl ?? frame.url
      });
      registerPendingRoute(frame.url, data.token);
    }
    // The cap is a page's own frames being prepared at once, with room for the
    // navigation that is about to consume one. A page with twenty frames is
    // ordinary, so the ceiling is a page's worth rather than a handful.
    while (ready.size > 64) {
      ready.delete(ready.keys().next().value);
    }
    // The reply is the barrier: the page waits for it so the navigation cannot
    // overtake the document it prepared.
    channel?.postMessage({ hydrogen: "hybrid", type: "ready-reply", ok: true, nonce: data.nonce });
    return;
  }
  if (data.type === "frame-route") {
    // A frame address carries no token now, so the site it belongs to arrives
    // ahead of the navigation as its own message. Registering it here is what
    // lets the worker route a frame whose document is still being built.
    registerPendingRoute(data.url, data.token);
    return;
  }
  if (data.type === "document-open") {
    if (typeof data.url !== "string") {
      channel?.postMessage({ hydrogen: "hybrid", type: "open-reply", ok: false, nonce: data.nonce });
      return;
    }
    // A stream is opened before the frame navigates, so the navigation finds it
    // here instead of asking the page for a document it is still writing.
    registerPendingRoute(data.url, data.token);
    writing.set(readyKey(data.token, data.url), {
      token: data.token,
      url: data.url,
      finalUrl: data.finalUrl ?? data.url,
      openedAt: Date.now(),
      chunks: [],
      ended: false,
      reason: "",
      controller: null,
      flush: null,
      timer: 0
    });
    channel?.postMessage({ hydrogen: "hybrid", type: "open-reply", ok: true, nonce: data.nonce });
    return;
  }
  if (data.type === "document-chunk") {
    const entry = writing.get(readyKey(data.token, data.url));
    if (entry === undefined || entry.ended === true) {
      return;
    }
    const text = typeof data.text === "string" ? data.text : "";
    if (text === "") {
      return;
    }
    // Chunks that arrive before the frame asks are held in order; after the
    // response exists they go straight through, because a document that is
    // already being parsed is a document that can use the bytes now.
    if (entry.flush === null) {
      entry.chunks.push(text);
    } else {
      entry.flush(text);
    }
    return;
  }
  if (data.type === "document-end") {
    const key = readyKey(data.token, data.url);
    const entry = writing.get(key);
    if (entry === undefined) {
      return;
    }
    /*
     * A document that was finished before the frame asked for it is still a
     * document, so it stays here until a navigation takes it.
     *
     * A small page's whole walk is faster than the navigation that follows it,
     * and deleting the entry on the end made the frame miss a document that was
     * entirely written: it fell back to asking the page for it, on the far side
     * of a round trip that the stream exists to avoid. A page that is still
     * being read keeps its entry either way, because its chunks are still
     * arriving.
     */
    entry.ended = true;
    entry.reason = typeof data.reason === "string" ? data.reason : "";
    if (entry.taken === true) {
      writing.delete(key);
    } else if (writing.size > 8) {
      writing.delete(writing.keys().next().value);
    }
    if (entry.timer !== 0) {
      clearTimeout(entry.timer);
    }
    if (entry.controller !== null) {
      // A walk that gave up half way leaves a document that ends where it got
      // to. The browser then shows what arrived, which is a truncated page
      // rather than a tab that parses forever.
      try {
        entry.controller.close();
      } catch {}
      entry.controller = null;
    }
    return;
  }
  if (data.type === "asset-head") {
    const entry = assetStreams.get(data.id);
    if (entry === undefined) {
      return;
    }
    if (entry.timer !== 0) {
      clearTimeout(entry.timer);
      entry.timer = 0;
    }
    entry.status = typeof data.status === "number" ? data.status : 200;
    entry.headers = Array.isArray(data.headers) ? data.headers : [];

    entry.resolveHead?.(true);
    entry.resolveHead = null;
    return;
  }
  if (data.type === "asset-chunk") {
    const entry = assetStreams.get(data.id);
    if (entry === undefined) {
      return;
    }
    const body = data.body;
    if (body === undefined || body === null) {
      return;
    }
    // Held in order until the response exists, then written straight through:
    // the first chunk can arrive before the frame has been handed the response
    // that reads it.
    if (entry.controller === null) {
      entry.chunks.push(body);
    } else {
      try {
        entry.controller.enqueue(asChunk(body));
        entry.sent = (entry.sent ?? 0) + 1;
      } catch (error) {
        stats.streamEnqueueFails = (stats.streamEnqueueFails ?? 0) + 1;
        notePhase(`enqueue failed ${String(entry.target ?? "").slice(-30)} ${String(error?.message ?? error)}`.slice(0, 120), Date.now());
        entry.controller = null;
        assetStreams.delete(data.id);
      }
    }
    return;
  }
  if (data.type === "asset-end" || data.type === "asset-fail") {
    const entry = assetStreams.get(data.id);
    if (entry === undefined) {
      return;
    }
    entry.ended = true;
    if (data.type === "asset-fail") {
      entry.error = typeof data.reason === "string" && data.reason !== "" ? data.reason : "the relay could not fetch this";
      stats.streamFails = (stats.streamFails ?? 0) + 1;
    }
    if (entry.resolveHead !== null && entry.resolveHead !== undefined) {
      // A refused stream is answered before it starts: the worker falls back to
      // asking for the whole body, which is the path that still works.
      const resolve = entry.resolveHead;
      entry.resolveHead = null;
      if (entry.timer !== 0) {
        clearTimeout(entry.timer);
        entry.timer = 0;
      }
      resolve("refused");
      return;
    }
    if (entry.controller !== null) {
      finishAssetStream(data.id, entry);
    } else {
      stats.streamStranded = (stats.streamStranded ?? 0) + 1;
    }
    return;
  }
  const held = waiting.get(data.id);
  if (held === undefined) {
    return;
  }
  waiting.delete(data.id);
  clearTimeout(held.timer);
  held.resolve(data.body === undefined ? { ...data, body: new ArrayBuffer(0) } : data);
}

self.addEventListener("message", (event) => {
  const data = event.data;
  if (data === null || typeof data !== "object" || data.hydrogen !== "hybrid" || data.type !== "hello") {
    return;
  }
  const port = event.ports[0];
  if (port === undefined) {
    return;
  }
  // A worker can have more than one page: two embeds on one host page share this
  // origin, and closing the port of the first when the second said hello made the
  // first one's frames wait for an answer that went to the other page. Each page
  // keeps its port and is found by the token it puts in its own frame addresses.
  channel = port;
  const owner = typeof data.token === "string" ? data.token : "";
  if (owner !== "") {
    owners.delete(owner);
    owners.set(owner, port);
    // A reloaded page arrives with a new token and leaves its old one here, so the
    // map is bounded: the oldest entry goes first, and a token nobody asks for
    // again costs nothing.
    while (owners.size > 8) {
      const oldest = owners.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      owners.delete(oldest);
    }
  }
  streamAssets = data.assetStream === true;
  channel.onmessage = (event) => onPageMessage(event.data);
  channel.postMessage({
    hydrogen: "hybrid",
    type: "hello",
    ok: true,
    version: VERSION,
    prefix: DOCUMENT_PREFIX
  });
  for (const waiter of helloWaiters.splice(0)) {
    waiter.resolve(true);
  }
});

/**
 * Ask the page for one document.
 *
 * The reply is matched by id rather than by order, because a page answering a
 * document can take seconds and the reader may have asked for another one in the
 * meantime. The timeout is generous: a cold relay plus a large page is seconds,
 * and a worker that gives up early turns a slow page into a broken one.
 */
async function ask(payload) {
  if (channel === null && !owners.has(payload.token)) {
    await waitForHello();
  }
  return new Promise((resolve, reject) => {
    const page = owners.get(payload.token) ?? channel;
    if (page === null || page === undefined) {
      reject(new Error("the page that owns this worker is not connected"));
      return;
    }
    const timer = setTimeout(() => {
      waiting.delete(payload.id);
      reject(new Error("the page did not answer in time"));
    }, 25000);
    waiting.set(payload.id, { resolve, reject, timer });
    try {
      page.postMessage({ hydrogen: "hybrid", type: "document", ...payload });
    } catch (error) {
      clearTimeout(timer);
      waiting.delete(payload.id);
      reject(error);
    }
  });
}

/**
 * The shell document itself, fetched from its directory.
 *
 * A host that gives this profile only a path may type index.html as text/plain
 * or answer a directory request with a listing, so once the worker owns the
 * mount it answers the shell's own reloads from the real bytes. Without this a
 * CDN-served copy reloads out of worker mode on the first registration.
 */
const SHELL_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-embedder-policy": "require-corp",
  "cross-origin-resource-policy": "cross-origin",
  "cache-control": "no-store"
};

async function shellDocumentResponse() {
  const root = new URL(MOUNT_PATH, self.location.origin);
  for (const name of ["served.html", "index.html"]) {
    try {
      const response = await fetch(new URL(name, root).href, {
        cache: "no-store",
        credentials: "same-origin",
        mode: "same-origin"
      });
      if (!response.ok) continue;
      const bytes = await response.arrayBuffer();
      if (bytes.byteLength === 0) continue;
      return new Response(bytes, { status: 200, headers: SHELL_HEADERS });
    } catch {
      // Try the other spelling, then let the host answer.
    }
  }
  const fallback = await fetch(new URL(MOUNT_PATH, self.location.origin).href, {
    cache: "no-store",
    credentials: "same-origin",
    mode: "same-origin"
  });
  return fallback;
}

/**
 * The site a plain document address belongs to, from the route the page sent.
 *
 * The page registers the address before it navigates, so a fresh navigation
 * consumes the oldest pending route for that path and query. A reload or a
 * history move has no pending route and belongs to the frame's own client id;
 * the last route for that path is the final fallback.
 */
function plainRoute(url, request, event) {
  // A top-level navigation is the shell's own document, never a site document:
  // every site document lives inside the frame.
  if (request.destination === "document") {
    return null;
  }
  const display = withoutMount(url.pathname) + url.search;
  const pending = takePendingRoute(display);
  if (pending !== null) {
    let origin = "";
    try {
      origin = new URL(pending.target).origin;
    } catch {
      origin = "";
    }
    if (origin !== "") {
      const known = { token: pending.token, origin };
      rememberPathRoute(display, known);
      rememberClientRoute(event?.resultingClientId, known);
      stats.routed = (stats.routed ?? 0) + 1;
      return { token: pending.token, origin, target: pending.target };
    }
  }
  const clientId = typeof event?.clientId === "string" ? event.clientId : "";
  const byClient = clientId === "" ? undefined : clientRoutes.get(clientId);
  const known = byClient ?? pathRoutes.get(display);
  if (known === undefined) {
    return null;
  }
  rememberPathRoute(display, known);
  rememberClientRoute(event?.resultingClientId, known);
  stats.routed = (stats.routed ?? 0) + 1;
  return { token: known.token, origin: known.origin, target: known.origin + display };
}

self.addEventListener("fetch", (event) => {
  stats.fetches += 1;
  const request = event.request;
  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }
  // An intercept list, not a pass-through list: anything outside this prefix is
  // left to the network, so a mistake here cannot serve the shell from a cache.
  if (url.pathname === PHASES_PATH) {
    // Read from outside the page on purpose: the page may be the thing that is
    // blocked, and a report it has to run cannot exist then.
    // The walk's own marks ride along. They are set in whichever scope ran the
    // rewrite, which is this one, and a probe reading the page cannot see them:
    // the document's phases are the half of the boot that is entirely ours, so a
    // report without them cannot say which pass to make cheaper.
    const body = JSON.stringify({ now: Date.now(), phases, marks: globalThis.__walkMarks ?? [], timings: globalThis.__hydrogenTimings ?? null, memoryCap: MEMORY_CACHE_MAX_BYTES, stats });
    event.respondWith(
      new Response(body, {
        status: 200,
        headers: { "content-type": "application/json", "cache-control": "no-store" }
      })
    );
    return;
  }
  if (url.pathname.startsWith(ASSET_PREFIX)) {
    stats.assets = (stats.assets ?? 0) + 1;
    event.respondWith(
      serveSubresource(url, request).catch((error) =>
        plainPage(500, `this asset could not be built: ${error instanceof Error ? error.message : String(error)}`)
      )
    );
    return;
  }
  // A document of this profile is either the older address shape (parameters
  // or a path prefix) or the site's own path and query, which the worker maps
  // back to a site from the route the page registered before navigating.
  // Anything else on this origin is the shell's own file and is never served
  // from here.
  const legacy =
    url.searchParams.has(ORIGIN_PARAM) || url.pathname.startsWith(DOCUMENT_PREFIX);
  const route = legacy ? null : plainRoute(url, request, event);
  if (!legacy && route === null) {
    if (request.mode === "navigate" && url.pathname === MOUNT_PATH) {
      stats.documents += 1;
      event.respondWith(
        shellDocumentResponse().catch((error) =>
          plainPage(500, `the shell could not be read: ${error instanceof Error ? error.message : String(error)}`)
        )
      );
      return;
    }
    const asset = url.origin === self.location.origin && url.pathname.startsWith(MOUNT_PATH)
      ? url.pathname.slice(MOUNT_PATH.length)
      : "";
    if (SHELL_ASSETS.has(asset)) {
      event.respondWith(isolatedShellAsset(request));
      return;
    }
    // A navigation this worker cannot route after a restart: its route
    // registrations lived in this worker's memory, which is gone. Ask the
    // page to reconnect (it re-registers its route and held document with
    // the same token), then look once more before giving up to the network.
    if (request.mode === "navigate" && channel === null) {
      event.respondWith(
        (async () => {
          const back = await waitForHello();
          if (back) {
            const deadline = Date.now() + 1500;
            while (Date.now() < deadline) {
              const retry = plainRoute(url, request, event);
              if (retry !== null) {
                stats.documents += 1;
                return serveDocument(url, request, retry);
              }
              await new Promise((resolve) => setTimeout(resolve, 50));
            }
          }
          return fetch(request);
        })().catch(() => fetch(request))
      );
      return;
    }
    stats.passed += 1;
    return;
  }
  stats.documents += 1;
  // A document that fails to build is a frame that shows nothing and a console
  // that says nothing, so the failure is made into a page the reader can see.
  event.respondWith(
    serveDocument(url, request, route).catch((error) =>
      plainPage(500, `this document could not be built: ${error instanceof Error ? error.message : String(error)}`)
    )
  );
});

/**
 * One subresource, asked of the page and answered with what it fetches.
 *
 * The worker holds no relay, so asking is not a design choice: TLS, the jar and
 * the extensions live in the page, and a request that went out from here would be
 * the browser's own network path, which this profile does not allow.
 */
/**
 * A subresource, delivered whole or as it arrives.
 *
 * A script, a picture, a font and a media file are bytes the browser can use
 * before the last of them is here: a script starts parsing, a picture draws what
 * it has. A stylesheet and a module cannot, because the worker rewrites their
 * text and a rewrite needs the whole document first.
 */
async function serveSubresource(url, request) {
  // A subresource the browser has already been given, and the site said could be
  // kept, is not a subresource anybody should fetch again. This is the whole
  // difference between a revisit and a first visit.
  const cacheable = request.method === "GET" && request.headers.get("range") === null;
  if (cacheable) {
    const held = memoryLookup(request.url);
    if (held !== null) {
      stats.memoryHits = (stats.memoryHits ?? 0) + 1;
      return held;
    }
    const kept = await cacheLookup(request.url);
    if (kept !== null) {
      stats.cacheHits = (stats.cacheHits ?? 0) + 1;
      try {
        memoryStore(request.url, kept, kept.clone());
      } catch {}
      return kept;
    }
  }
  const answer = await fetchSubresource(url, request);
  if (cacheable) {
    keepSubresource(request.url, answer);
  }
  return answer;
}

async function fetchSubresource(url, request) {
  // A ranged request streams too when the kind is a generic asset (media
  // elements range every seek and most first loads): the range rides to the
  // page in the asset-stream message and comes back as a 206 head, instead
  // of falling to the whole-body path that waits for the last byte.
  const kind = kindOfAsset(url);
  if (streamAssets && (request.headers.get("range") === null || kind === "asset")) {
    if (kind === "script" || kind === "asset") {
      const streamed = await serveAssetStreamed(url, request, kind);
      if (streamed !== null) {
        return streamed;
      }
    }
  }
  return serveAsset(url, request);
}

/**
 * Subresources this worker is allowed to keep.
 *
 * One cache, named for its shape rather than for a version, because the only
 * thing that can go stale in it is a response the site itself said was
 * cacheable. `no-store`, `private` and a `vary` that names the cookie jar are
 * the three ways a site says "not you", and all three are read rather than
 * guessed: the profile is standing in for a browser here, and a browser does
 * exactly this.
 */
// Named for this worker's version, so a build that rewrites subresources
// differently starts with an empty cache instead of serving last build's work.
const CACHE_NAME = `hydrogen-subresources-${VERSION}`;
/** A body above this is a video or a bundle nobody opens twice from cache. */
const CACHE_MAX_BYTES = 8 * 1024 * 1024;
let assetCache = null;

/**
 * The same kept subresources, held in this worker's memory in front of the
 * storage cache.
 *
 * A CacheStorage match is storage IO, and a page of parser-blocking scripts
 * pays it one script at a time: on a warm Twitch visit each cached script
 * still cost about 2 ms of resource time, over a hundred scripts in series.
 * The worker stays alive across the shell pages of one browser context, so
 * the bodies it already handed out can be handed out again from a Map. The
 * storage cache remains the durable copy and the only one that survives the
 * worker; this one only ever holds what `storableFor` already allowed, and
 * it is bounded so a media-heavy session evicts instead of growing.
 */
const LOW_END_WORKER =
  (navigator.hardwareConcurrency || 8) <= 4 ||
  (navigator.deviceMemory !== undefined && navigator.deviceMemory <= 4);
const MEMORY_CACHE_MAX_BYTES = LOW_END_WORKER ? 16 * 1024 * 1024 : 64 * 1024 * 1024;
const memoryCache = new Map();
let memoryBytes = 0;

function memoryLookup(href) {
  const held = memoryCache.get(href);
  if (held === undefined) {
    return null;
  }
  // A hit is a use: the oldest entry is the eviction candidate.
  memoryCache.delete(href);
  memoryCache.set(href, held);
  try {
    return new Response(
      held.status === 204 || held.status === 205 || held.status === 304 ? null : held.body.slice(0),
      {
      status: held.status,
      statusText: held.statusText,
      headers: held.headers
    });
  } catch {
    memoryCache.delete(href);
    memoryBytes -= held.body.byteLength;
    return null;
  }
}

/** Buffer one kept body into the memory cache, without holding up its reply. */
function memoryStore(href, answer, copy) {
  if ([204, 205, 304].includes(answer.status)) {
    return;
  }
  void copy
    .arrayBuffer()
    .then((buffer) => {
      const body = new Uint8Array(buffer);
      if (body.byteLength > CACHE_MAX_BYTES || body.byteLength > MEMORY_CACHE_MAX_BYTES) {
        return;
      }
      const previous = memoryCache.get(href);
      if (previous !== undefined) {
        memoryCache.delete(href);
        memoryBytes -= previous.body.byteLength;
      }
      memoryCache.set(href, {
        body,
        status: answer.status ?? 200,
        statusText: answer.statusText ?? "",
        headers: [...answer.headers]
      });
      memoryBytes += body.byteLength;
      while (memoryBytes > MEMORY_CACHE_MAX_BYTES && memoryCache.size > 1) {
        const oldest = memoryCache.keys().next().value;
        if (oldest === href) {
          break;
        }
        memoryBytes -= memoryCache.get(oldest).body.byteLength;
        memoryCache.delete(oldest);
      }
      stats.memoryStores = (stats.memoryStores ?? 0) + 1;
    })
    .catch(() => undefined);
}

async function cacheOpen() {
  if (assetCache !== null || typeof caches !== "object" || caches === undefined) {
    return assetCache;
  }
  try {
    assetCache = await caches.open(CACHE_NAME);
  } catch {
    assetCache = null;
  }
  return assetCache;
}

async function cacheLookup(href) {
  const cache = await cacheOpen();
  if (cache === null) {
    return null;
  }
  try {
    const hit = await cache.match(href);
    return hit ?? null;
  } catch {
    return null;
  }
}

/** Whether a reply carries the site's permission to be kept, and how long. */
function storableFor(headers) {
  let cacheControl = "";
  let vary = "";
  let type = "";
  if (headers !== null && headers !== undefined) {
    if (typeof headers.get === "function") {
      cacheControl = (headers.get("cache-control") ?? "").toLowerCase();
      vary = (headers.get("vary") ?? "").toLowerCase();
      type = (headers.get("content-type") ?? "").toLowerCase();
    } else {
      for (const [name, value] of headers) {
        const lowered = String(name).toLowerCase();
        if (lowered === "cache-control") cacheControl = String(value).toLowerCase();
        else if (lowered === "vary") vary = String(value).toLowerCase();
        else if (lowered === "content-type") type = String(value).toLowerCase();
      }
    }
  }
  if (cacheControl === "" || vary.includes("cookie") || vary.trim() === "*") {
    return 0;
  }
  if (cacheControl.includes("no-store") || cacheControl.includes("private")) {
    return 0;
  }
  const maxAge = CACHE_MAX_AGE.exec(cacheControl);
  const age = maxAge === null ? 0 : Number(maxAge[1]);
  if (cacheControl.includes("immutable") && age === 0) {
    return 86400;
  }
  if (!(age > 0)) {
    return 0;
  }
  // A script's bytes are worth keeping; a picture's too. A media body is not: it
  // is asked for by range and by a player that does its own buffering.
  if (CACHE_MEDIA_TYPE.test(type)) {
    return 0;
  }
  return age;
}

/** Keep a subresource the site allowed to be kept, without holding up the reply. */
function keepSubresource(href, answer) {
  if (!(answer instanceof Response)) {
    return;
  }
  const permission = storableFor(answer.headers);
  if (permission === 0) {
    return;
  }
  const length = Number(answer.headers.get("content-length") ?? "0");
  if (length > CACHE_MAX_BYTES) {
    return;
  }
  // A streamed body is cloned rather than read: the frame is already eating the
  // one that was handed to it, and a clone pays for the bytes once.
  let copy = null;
  let memoryCopy = null;
  try {
    copy = answer.clone();
    memoryCopy = answer.clone();
  } catch {
    return;
  }
  stats.cacheStores = (stats.cacheStores ?? 0) + 1;
  if (memoryCopy !== null) {
    memoryStore(href, answer, memoryCopy);
  }
  void cacheOpen()
    .then((cache) => (cache === null ? undefined : cache.put(href, copy)))
    .catch(() => undefined);
}

/**
 * One asset target, decoded from its opaque form.
 *
 * The mirror of encodeTarget in hybrid.js: the bytes after the token segment
 * are base64url of (mark + URL) XORed with the token segment's own bytes.
 * Throws on anything that is not that shape, which the callers already treat
 * as an unreadable address. Old percent-encoded addresses do not decode
 * here and fail closed; a page and its worker update together on reload, so
 * no mixed generation is expected to survive one navigation.
 */
const DICT = [".googlevideo.com", ".googleapis.com", "i.ytimg.com", ".github.io/", "ytimg.com/", "google.com/", ".woff2", "assets.", "static.", ".webp", ".com/", ".org/", ".net/", ".edu/", "/api/", "/vi/", ".io/", "www.", "cdn.", ".jpg", ".png", ".css", ".js", ".svg", "ub.githubassets.com/asse", "ben.wikipedia.org/", "ben.wikipedia.org/w/load", "ben.wikipedia.org/w/", "en.wikipedia.org", "skin=vector-2022&version", "skin=vector-2022", "format=original&lang=en&", "edia.org/w", "php?modules=skins.vector", "dyoutube.com/s/", "wikipedia", "com/", "dyoutube.com/", "skins.vector.icons", "ikipedia", "y/_/js/k=boq-identity.Ac", "xcm=_b,_tp,identifiervie", "xTAgAAAAAAOOIJAQCACAAq-g", "wAAAAAAAAAAHQFAACpEoA/d=", "untsSignInUi.en.grOByYUj", "static.com/_/mss/boq-ide", "q-identity.AccountsSignI", "bgith", "vector-2022", "zr1jrb;F0p8ed:zkxOHd;Itn", "zgb;UpnZUd:nnwwYc;Uvc8o:", "zbML3c;iFQyKf:QIhFr;j9c1", "zG7b;Pjplud:EEDORb;QGR0g", "ywqXb;lGvXed:Gtn19d;lOO0", "yn5d;a56pNe:JEfCwb;cEt90", "yjXyd:qXkWrc;VlRiDf:j7ZR", "yd:K0PMbc;oXZmbc:tUnxGc;", "yc;EVNhjf:pw70Gc;EkYFhd:", "yDVVkb;qddgKe:xQtZb;sHdT", "y;vNjB7d:YTxL4;wPl4gf:eR", "y;Qi0VDf:Z8tw0d;QmdKjc:F", "y0lKGZJEXL3Mlw/ee=ASJRFf", "wtUFaf:tcbpC;yxTchf:KUM7", "wt=2/ujg=1/rs=AOaEmlEg0B", "ws9Tlc;dIoSBb:SpsfSb;dow", "wqd;JsbNhc:Xd8iUd;K5nYTd", "wR5FRb:siKnQd;wc73nd:kqe", "vd;Me32dd:MEeYgc;NJ1rfe:", "uGK:JKNPM;oGtAuc:sOXFj;o", "tNTPZc:bCwP4c;twueg:ouk7", "qTnoBf;NPKaK:PVlQOd;NSEo", "pXdRYb:L9OGUe;qQEoOc:KUM", "nUi.GfqxjoJymj0.L.B1.O/a", "nQ7e;Al0B8:kibjWe;BcQPH:", "lLKQc;SMDL4c:K0PMbc;SNUn", "if;XdiAjb:NLiXbe;YIZmRd:", "dyoutube.com/s/desktop/3", "skins.vector.", "wt=2/ujg=1/rs=AOaEml", "wikimedia.org/wikipedia/", "dyoutube.com/s/player/32", ".php?lang=en&modules=", "module", "yfTOb,cYShmd,cciGGe,eWuM", "yer_es6_tcl.vflset/en_US", "ws9Tlc,xQtZb,xiZRqc,y5vR", "wddkf,m9oV,mvkUhe,oLggrd", "wYlN,IZT63,K0PMbc,K1ZKnb", "tf,jNpgbe,kqeOEd,lkFgGf,", "mZe,NLiXbe,OVRNMb,OgOVNe", "Z,L1AAkb,L9OGUe,LDQI,LEi", ".php?modules=", "static.com/", ":ZDZcre;LBgRLc:XVMN", "3:ZwDk9d;ScI3Yc:e7H", "skins.vector.icons.js", "skins.vector.icons.js&i", "lOY4De;DaIJ8c:iAsk", "IGb:ebZ3mb;eBAeSb:", "0AIIBgDbinBbAChA", ",SCuOPb,SD8Jgb,SpsfSb,", "com", ",YHI3We,YTxL4,YYmHzb,", "yRXbo,ywOR5c,z0u0L,zbML3", "xq3x,qPYxq,qTnoBf,qmdT9,", "xm=CMcBD,DqMihc,E87wgc,E", "x,shdUjf,siKnQd,soHxf,t2", "skins.vector.icons&image", "s9Hd,WpP9Yc,YHI3We,YTxL4", "d,_b,_tp,aXwZ4c,bTi8wc,b", "c,EFQ78c,EN3i8d,Fndnac,G", "Ie,f8Gu1e,gJzDyc,hc6Ubd,", "1/exm=CMcBD,DqMihc,E87wg", ",SCuOPb,SD8Jgb,SpsfSb,Tb", "bi.ytimg.com/vi", "bupload.wikimedia.org/w", "ikipedia/commons/", "default.jpg?sqp=-oaymw", ".wiki", ",YYmHzb,YgOFye,ZSzced,"];
const DICT_BYTES = DICT.map((word) => new TextEncoder().encode(word));
function dictDecode(bytes) {
  let buf = new Uint8Array(Math.max(16, bytes.length * 2));
  let o = 0;
  const grow = (need) => {
    if (o + need <= buf.length) return;
    let cap = buf.length * 2 + 16;
    while (cap < o + need) cap *= 2;
    const next = new Uint8Array(cap);
    next.set(buf.subarray(0, o));
    buf = next;
  };
  for (let i = 0; i < bytes.length;) {
    if (bytes[i] === 1) {
      const idx = bytes[i + 1];
      if (idx === 255) {
        grow(1);
        buf[o++] = 1;
      } else {
        const word = DICT_BYTES[idx] ?? [];
        grow(word.length);
        buf.set(word, o);
        o += word.length;
      }
      i += 2;
    } else {
      grow(1);
      buf[o++] = bytes[i];
      i += 1;
    }
  }
  return buf.subarray(0, o);
}


/**
 * From-scratch arithmetic coding over the dictionary-compressed bytes.
 *
 * A Witten-Neal-Cleary coder (16-bit registers, E1/E2/E3 interval mapping)
 * with an adaptive order-0 frequency model whose initial counts are tuned
 * to URL byte classes (letters/digits/punctuation and the dictionary
 * escape byte), so even short addresses start near the entropy limit
 * instead of paying to learn the model. The dictionary layer already ate
 * the obvious repetitions; this layer eats what is left of the skew.
 * Measured against the previous format on representative URLs: about 15%
 * shorter segments in total, a win on every sample including short ones.
 * The encoder emits whichever of the two formats is shorter per address
 * ("~" dictionary-only, "^" dictionary+arithmetic); the worker decoder
 * reads both, plus the older uncompressed form.
 */
class ArithModel {
  constructor() {
    this.freq = new Uint16Array(256).fill(1);
    const set = (lo, hi, w) => { for (let b = lo; b <= hi; b++) this.freq[b] = w; };
    set(97, 122, 10); set(65, 90, 6); set(48, 57, 9);
    this.freq[47] = 16; this.freq[46] = 12; this.freq[45] = 8; this.freq[95] = 8;
    this.freq[63] = 7; this.freq[38] = 7; this.freq[61] = 7; this.freq[37] = 5;
    this.freq[58] = 4; this.freq[1] = 28;
    for (let b = 0; b < 24; b++) if (this.freq[b] < 6) this.freq[b] = 6;
    this.bit = new Int32Array(257);
    this.build();
  }
  build() {
    this.bit.fill(0);
    let total = 0;
    for (let i = 0; i < 256; i++) { this.bit[i + 1] = this.freq[i]; total += this.freq[i]; }
    for (let i = 1; i <= 256; i++) {
      const j = i + (i & -i);
      if (j <= 256) this.bit[j] += this.bit[i];
    }
    this.total = total;
  }
  prefix(count) {
    let s = 0;
    for (let i = count; i > 0; i -= i & -i) s += this.bit[i];
    return s;
  }
  cumOf(sym) { return this.prefix(sym); }
  adapt(sym) {
    this.freq[sym] += 1;
    for (let i = sym + 1; i <= 256; i += i & -i) this.bit[i] += 1;
    this.total += 1;
    if (this.total >= 16384) {
      for (let i = 0; i < 256; i++) this.freq[i] = (this.freq[i] + 1) >> 1;
      this.build();
    }
  }
  find(target) {
    let idx = 0;
    for (let step = 256; step > 0; step >>= 1) {
      const nxt = idx + step;
      if (nxt <= 256 && this.bit[nxt] <= target) {
        target -= this.bit[nxt];
        idx = nxt;
      }
    }
    return idx;
  }
}
function arithEncode(input) {
  const HALF = 1 << 15, QUARTER = 1 << 14, THREE_Q = 3 << 14, MASK = 0xffff;
  const model = new ArithModel();
  const bytes = [];
  let bitBuf = 0, bitCnt = 0, pending = 0;
  const pushBit = (x) => {
    bitBuf = (bitBuf << 1) | x;
    if (++bitCnt === 8) { bytes.push(bitBuf & 0xff); bitBuf = 0; bitCnt = 0; }
  };
  const outBit = (b) => { pushBit(b); for (let i = 0; i < pending; i++) pushBit(1 - b); pending = 0; };
  let low = 0, high = MASK;
  for (const sym of input) {
    const range = high - low + 1;
    const cumLo = model.cumOf(sym);
    high = low + Math.floor(range * (cumLo + model.freq[sym]) / model.total) - 1;
    low = low + Math.floor(range * cumLo / model.total);
    for (;;) {
      if (high < HALF) outBit(0);
      else if (low >= HALF) { outBit(1); low -= HALF; high -= HALF; }
      else if (low >= QUARTER && high < THREE_Q) { pending += 1; low -= QUARTER; high -= QUARTER; }
      else break;
      low = (low << 1) & MASK;
      high = ((high << 1) | 1) & MASK;
    }
    model.adapt(sym);
  }
  pending += 1;
  outBit(low < QUARTER ? 0 : 1);
  if (bitCnt > 0) bytes.push((bitBuf << (8 - bitCnt)) & 0xff);
  return Uint8Array.from(bytes);
}
function arithDecode(input, length) {
  const HALF = 1 << 15, QUARTER = 1 << 14, THREE_Q = 3 << 14, MASK = 0xffff;
  const model = new ArithModel();
  const out = new Uint8Array(length);
  let bitPos = 0;
  const nextBit = () => {
    const byte = bitPos >> 3 < input.length ? input[bitPos >> 3] : 0;
    const bit = (byte >> (7 - (bitPos & 7))) & 1;
    bitPos += 1;
    return bit;
  };
  let low = 0, high = MASK, value = 0;
  for (let i = 0; i < 16; i++) value = (value << 1) | nextBit();
  for (let n = 0; n < length; n++) {
    const range = high - low + 1;
    const cumValue = Math.floor(((value - low + 1) * model.total - 1) / range);
    const sym = model.find(cumValue);
    out[n] = sym;
    const cumLo = model.cumOf(sym);
    high = low + Math.floor(range * (cumLo + model.freq[sym]) / model.total) - 1;
    low = low + Math.floor(range * cumLo / model.total);
    for (;;) {
      if (high < HALF) {}
      else if (low >= HALF) { value -= HALF; low -= HALF; high -= HALF; }
      else if (low >= QUARTER && high < THREE_Q) { value -= QUARTER; low -= QUARTER; high -= QUARTER; }
      else break;
      low = (low << 1) & MASK;
      high = ((high << 1) | 1) & MASK;
      value = ((value << 1) | nextBit()) & MASK;
    }
    model.adapt(sym);
  }
  return out;
}

function decodeTarget(encoded, token) {
  // The arith format marker ^ is not path-safe and arrives percent-encoded
  // (%5E) from the browser's URL parser; decode the segment first. The
  // encoded alphabets themselves contain no %, so this is identity for
  // every other format.
  let encodedText = String(encoded);
  try {
    encodedText = decodeURIComponent(encodedText);
  } catch {}
  const first = encodedText.charAt(0);
  const dict = first === "~" || first === "^";
  const body = dict ? encodedText.slice(1) : encodedText;
  const parts = body.split(".");
  if (parts.length > 1 && ["js", "css", "mjs", "bin"].includes(parts[parts.length - 1])) {
    parts.pop();
  }
  let binary = parts.join("").replaceAll("-", "+").replaceAll("_", "/");
  while (binary.length % 4 !== 0) {
    binary += "=";
  }
  const bytes = Uint8Array.from(atob(binary), (ch) => ch.charCodeAt(0));
  const key = new TextEncoder().encode(String(token || "hydrogen"));
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] ^= key[i % key.length] ^ ((i * 31) & 0xff);
  }
  if (first === "^") {
    const len = (bytes[0] << 8) | bytes[1];
    return new TextDecoder().decode(dictDecode(arithDecode(bytes.subarray(2), len)));
  }
  return new TextDecoder().decode(dict ? dictDecode(bytes) : bytes);
}

/**
 * One decoded target, split back into scheme, kind and the rest.
 *
 * The current mint writes one scheme char (a=http, b=https) followed by
 * the kind mark and the URL without its scheme. The previous format
 * (mark, then the full URL) still parses here so an address minted by a
 * page from the previous build resolves during the rollover.
 */
function splitTarget(text) {
  const namedOf = (value) => {
    const mark = value.slice(0, 2);
    return mark.length === 2 && mark.charAt(1) === "/" ? ASSET_KINDS[mark.charAt(0)] : undefined;
  };
  const c = text[0];
  if (c === "a" || c === "b" || c === "c" || c === "d") {
    const named = namedOf(text.slice(1));
    if (named !== undefined) {
      return { scheme: c === "b" || c === "d" ? "https://" : "http://", kind: named, rest: text.slice(3) };
    }
    const www = c === "c" || c === "d";
    return {
      scheme: (c === "b" || c === "d" ? "https://" : "http://") + (www ? "www." : ""),
      kind: undefined,
      rest: text.slice(1)
    };
  }
  const named = namedOf(text);
  return named !== undefined
    ? { scheme: "", kind: named, rest: text.slice(2) }
    : { scheme: "", kind: undefined, rest: text };
}

const EXT_KINDS = { js: "script", mjs: "module", css: "style" };
function assetExtKind(encoded) {
  const parts = String(encoded).split(".");
  if (parts.length < 2) {
    return null;
  }
  return EXT_KINDS[parts[parts.length - 1]] ?? null;
}

function assetTokenOf(rest, cut) {
  try {
    return decodeURIComponent(rest.slice(0, cut));
  } catch {
    return rest.slice(0, cut);
  }
}

/** What an asset address names, or `null` when it names nothing readable. */
function kindOfAsset(url) {
  const rest = url.pathname.slice(ASSET_PREFIX.length);
  const cut = rest.indexOf("/");
  if (cut === -1) {
    return null;
  }
  const seg = rest.slice(cut + 1);
  let target = "";
  try {
    target = decodeTarget(seg, assetTokenOf(rest, cut));
  } catch {
    return null;
  }
  return splitTarget(target).kind ?? assetExtKind(seg) ?? "asset";
}

/**
 * One subresource, held open while the page fetches it.
 *
 * The frame gets a response whose body is written as the relay produces it, so
 * the browser can start on the first chunk instead of the last: that is the
 * difference between a script that begins parsing at the first byte and one that
 * begins when the whole file has crossed two hops.
 *
 * `null` means "this worker cannot do that here" and the caller falls back to
 * the whole-body path, which is why the fallback is a return value rather than a
 * throw: an asset that arrives slowly is still an asset that arrives.
 */
async function serveAssetStreamed(url, request, kind) {
  if (channel === null) {
    return null;
  }
  const rest = url.pathname.slice(ASSET_PREFIX.length);
  const cut = rest.indexOf("/");
  if (cut === -1) {
    return null;
  }
  let target = "";
  try {
    target = decodeTarget(rest.slice(cut + 1), assetTokenOf(rest, cut));
  } catch {
    return null;
  }
  const parsed = splitTarget(target);
  target = parsed.scheme + parsed.rest;
  if (!/^https?:/i.test(target)) {
    return null;
  }
  const id = ++serial;
  const entry = { target, controller: null, chunks: [], ended: false, error: "", status: 200, headers: [], timer: 0 };
  const head = new Promise((resolve) => {
    entry.resolveHead = resolve;
    entry.timer = setTimeout(() => resolve(null), ASSET_WAIT_MS);
  });
  assetStreams.set(id, entry);
  const range = request.headers.get("range");
  channel.postMessage({
    hydrogen: "hybrid",
    type: "asset-stream",
    id,
    url: target,
    kind,
    ...(range ? { range } : {})
  });
  const opening = await head;
  if (opening === null) {
    // The page may still be fetching this: the whole-body path is about to ask
    // for the same address, and two fetches for one asset is the exact thing
    // this profile spends its time avoiding.
    assetStreams.delete(id);
    stats.assetTimeouts = (stats.assetTimeouts ?? 0) + 1;
    try {
      channel.postMessage({ hydrogen: "hybrid", type: "asset-cancel", id });
    } catch {}
    return null;
  }
  if (opening === "refused") {
    assetStreams.delete(id);
    return null;
  }
  const headers = new Headers();
  for (const [name, value] of entry.headers) {
    try {
      headers.append(name, value);
    } catch {
      // A header the browser refuses is not a reason to lose the body.
    }
  }
  // A null-body upstream status cannot carry even an empty stream into the
  // Response constructor (the Maps tile-probe 500s); answer it bodyless.
  if (entry.status === 204 || entry.status === 205 || entry.status === 304) {
    assetStreams.delete(id);
    return new Response(null, { status: entry.status, headers });
  }
  stats.streamedAssets = (stats.streamedAssets ?? 0) + 1;
  return new Response(
    new ReadableStream({
      start(controller) {
        entry.controller = controller;
        const held = entry.chunks;
        entry.chunks = [];
        for (const chunk of held) {
          try {
            controller.enqueue(asChunk(chunk));
          } catch {
            entry.controller = null;
          }
        }
        if (entry.controller === null) {
          return;
        }
        if (entry.ended === true) {
          finishAssetStream(id, entry);
        }
      },
      cancel() {
        // The frame stopped reading: a script that was replaced, a picture that
        // scrolled away. The page is told so it can give the slot back.
        entry.controller = null;
        assetStreams.delete(id);
        try {
          channel?.postMessage({ hydrogen: "hybrid", type: "asset-cancel", id });
        } catch {}
      }
    }),
    { status: entry.status, headers }
  );
}

/**
 * One chunk as the browser will accept it.
 *
 * A response body is a stream of bytes, and the platform takes `Uint8Array`
 * and nothing else: an `ArrayBuffer` enqueued here is a body that errors on the
 * first read, which is a script the frame never runs and a picture that never
 * paints.
 */
function asChunk(body) {
  if (body instanceof Uint8Array) {
    return body;
  }
  if (body instanceof ArrayBuffer) {
    return new Uint8Array(body);
  }
  if (ArrayBuffer.isView(body)) {
    return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  }
  return new Uint8Array(0);
}

/** Close a streamed subresource and forget it. */
function finishAssetStream(id, entry) {
  assetStreams.delete(id);
  if (entry.timer !== 0) {
    clearTimeout(entry.timer);
    entry.timer = 0;
  }
  if (entry.controller === null) {
    return;
  }
  try {
    if (entry.error !== "") {
      entry.controller.error(new Error(entry.error));
    } else {
      entry.controller.close();
    }
  } catch {}
  entry.controller = null;
}

async function serveAsset(url, request) {
  if (request.method !== "GET") {
    return plainPage(405, "this profile fetches assets with GET");
  }
  const rest = url.pathname.slice(ASSET_PREFIX.length);
  const cut = rest.indexOf("/");
  if (cut === -1) {
    return plainPage(400, "that asset address has no site");
  }
  let target = "";
  let kind = "asset";
  try {
    target = decodeTarget(rest.slice(cut + 1), assetTokenOf(rest, cut));
  } catch {
    return plainPage(400, "that asset address is not readable");
  }
  // An address carries its kind when it has one, because the worker rewrites a
  // module's and a stylesheet's text differently from a picture's bytes, and
  // because the request the page makes to fetch them differs in its headers.
  const parsed = splitTarget(target);
  if (parsed.kind !== undefined) {
    kind = parsed.kind;
  } else {
    const extKind = assetExtKind(rest.slice(cut + 1));
    if (extKind !== null) {
      kind = extKind;
    }
  }
  target = parsed.scheme + parsed.rest;
  if (!/^https?:/i.test(target)) {
    return plainPage(400, "that is not an asset address");
  }
  if (channel === null) {
    const back = await waitForHello();
    if (!back || channel === null) {
      return plainPage(503, "the page that carries this profile is not listening");
    }
  }
  const id = ++serial;
  const startedAt = Date.now();
  // The same shape `ask` uses, because one reply handler serves both: an entry
  // that is a bare function is a reply this worker cannot read.
  const answer = new Promise((resolve) => {
    const timer = setTimeout(() => {
      waiting.delete(id);
      resolve({ status: 504, headers: [], body: new ArrayBuffer(0) });
    }, ASSET_WAIT_MS);
    waiting.set(id, { resolve, timer });
  });
  channel.postMessage({ hydrogen: "hybrid", type: "asset", id, url: target, kind });
  const reply = await answer;
  // How long a subresource spent waiting for the page, which is the part of a
  // row's time that is this profile's own plumbing rather than the network.
  const spent = Date.now() - startedAt;
  stats.assetMs += spent;
  if (spent > stats.assetMax) stats.assetMax = spent;
  stats.assetBytes += reply.body?.byteLength ?? 0;
  // What this worker handed back, for a probe that cannot read a frame's console:
  // a script the browser refuses to run is a status here, not a mystery there.
  notePhase(`asset ${reply.status ?? 200} ${(reply.body?.byteLength ?? 0)} ${target.slice(-40)}`, Date.now());
  // Which addresses a row actually pays for, biggest first, so a page that
  // fetches twenty megabytes can be read as a list instead of a mystery.
  assetLog.push({ url: target.slice(0, 150), bytes: reply.body?.byteLength ?? 0, at: startedAt });
  // Where a page's bytes went, by kind. A total says a page moved nine megabytes
  // and says nothing about which nine, and the kinds are what a fix can act on.
  const tallies = (stats.bytesByKind ??= {});
  tallies[kind] = (tallies[kind] ?? 0) + (reply.body?.byteLength ?? 0);
  const counts = (stats.countByKind ??= {});
  counts[kind] = (counts[kind] ?? 0) + 1;
  if (assetLog.length > 200) assetLog.shift();
  const headers = new Headers();
  for (const [name, value] of reply.headers ?? []) {
    try {
      headers.append(name, value);
    } catch {
      // A header the browser refuses is not a reason to lose the body.
    }
  }
  // A null-body status (204/205/304) cannot carry a body object into the
  // Response constructor, not even an empty one: upstream tile probes and
  // similar endpoints answer 204 with no content, and passing the relay's
  // empty Uint8Array threw here, turning a successful fetch into a 500
  // (measured on Google Maps tile requests).
  const replyStatus = reply.status ?? 200;
  const nullBody = replyStatus === 204 || replyStatus === 205 || replyStatus === 304;
  return new Response(nullBody ? null : (reply.body ?? new ArrayBuffer(0)), { status: replyStatus, headers });
}

/**
 * A pathname with the deployment's own path taken off the front.
 *
 * At the root the mount is `/` and this returns the pathname unchanged; under a
 * mount it returns the part the site wrote, which is what the site's address is
 * built from.
 */
function withoutMount(pathname) {
  return MOUNT_PATH === "/" ? pathname : pathname.slice(MOUNT_PATH.length - 1);
}

async function serveDocument(url, request, route = null) {
  if (request.method !== "GET") {
    return plainPage(405, "this profile opens pages with GET");
  }
  let token = "";
  let target = "";
  if (route !== null) {
    token = route.token;
    target = route.target;
  } else if (url.searchParams.has(ORIGIN_PARAM)) {
    // An address from a page left open under the older build: the site's path is
    // the address's path, and the token and origin ride after its query.
    token = url.searchParams.get(TOKEN_PARAM) ?? "";
    const origin = url.searchParams.get(ORIGIN_PARAM) ?? "";
    if (token === "" || !/^https?:\/\/./i.test(origin)) {
      return plainPage(400, "that address names no site");
    }
    target = origin + withoutMount(url.pathname) + siteSearchOf(url);
  } else {
    // The oldest shape, kept for the same reason: one segment of token, one of
    // the encoded site.
    const rest = url.pathname.slice(DOCUMENT_PREFIX.length);
    const cut = rest.indexOf("/");
    if (cut === -1) {
      return plainPage(400, "that address names no site");
    }
    try {
      token = decodeURIComponent(rest.slice(0, cut));
    } catch {
      return plainPage(400, "that address is not readable");
    }
    const after = rest.slice(cut + 1);
    const edge = after.indexOf("/");
    // The current shape: one segment of token, one encoded segment naming the
    // whole site URL (scheme char + host + path + query) in the asset codec.
    let decodedSeg = null;
    try {
      decodedSeg = decodeURIComponent(edge === -1 ? after : after.slice(0, edge));
    } catch {}
    if (edge === -1 && decodedSeg !== null && (decodedSeg.startsWith("~") || decodedSeg.startsWith("^"))) {
      try {
        const parsed = splitTarget(decodeTarget(after, token));
        target = parsed.scheme + parsed.rest;
      } catch {
        return plainPage(400, "that address is not readable");
      }
    } else {
      try {
        target =
          decodeURIComponent(edge === -1 ? after : after.slice(0, edge)) +
          (edge === -1 ? "/" : after.slice(edge)) +
          url.search;
      } catch {
        return plainPage(400, "that address is not readable");
      }
    }
  }
  if (!/^https?:/i.test(target)) {
    return plainPage(400, "that is not a page address");
  }

  // A document the page prepared before navigating is the whole fast path: no
  // question, no round trip, and the frame parses as soon as the bytes are here.
  const key = readyKey(token, target);
  const held = ready.get(key);
  if (held !== undefined) {
    ready.delete(key);
    stats.prepared += 1;
    return documentResponse(held.html, target, held.finalUrl, token);
  }
  // A stream opened before the navigation: the page is writing this document
  // now, and the frame gets the bytes as they are finished instead of waiting
  // for the last one.
  //
  // The address is a hint rather than an identity here. A page opens one stream
  // and navigates once, so the newest stream under a token is the one this
  // navigation was opened for, and an address that normalises differently (a
  // query the site wrote twice, a redirect the page followed) still finds it.
  // Requiring an exact match turned a written document into a question, which is
  // the slow path and a thirty second wait when the page has moved on.
  const streaming = streamFor(key, token, target);
  if (streaming !== null) {
    stats.prepared += 1;
    stats.streamed = (stats.streamed ?? 0) + 1;
    return documentStream(streaming, target, token);
  }
  stats.asked += 1;

  let answer;
  try {
    answer = await ask({ id: `d${++serial}`, token, url: target, method: request.method });
  } catch (error) {
    return plainPage(502, `the page did not answer: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (answer.ok !== true || typeof answer.html !== "string") {
    return plainPage(502, answer.error ?? "the page could not build that document");
  }
  return documentResponse(answer.html, target, answer.finalUrl, token);
}

function documentHeaders(finalUrl, token) {
  return {
    "content-type": "text/html; charset=utf-8",
    // A document that came from a rewrite is not cacheable as a response: the
    // shell's own document cache is the one that decides.
    "cache-control": "no-store",
    // The frame's own document needs the isolation headers as well: a document
    // inherits nothing from the page that hosts it, and without these every
    // SharedArrayBuffer in a page served here is a copy.
    "cross-origin-opener-policy": "same-origin",
    "cross-origin-embedder-policy": "require-corp"
  };
}

/**
 * Which open stream a navigation belongs to.
 *
 * Exact address first, then the newest stream under the same token: a page opens
 * one stream for one navigation, so falling back to its own newest is the same
 * answer as the address would have given.
 */
function samePath(one, two) {
  try {
    const left = new URL(one);
    const right = new URL(two);
    return left.origin === right.origin && left.pathname === right.pathname;
  } catch {
    return false;
  }
}

function streamFor(key, token, target) {
  /*
   * The entry stays in `writing` after it is taken.
   *
   * The chunks that follow the response being opened are the rest of the
   * document, and the handler that receives them looks them up by the same key.
   * Removing the entry here made every chunk after the first few vanish: the
   * head arrived, the body did not, and a small page that had already been
   * written before the navigation looked perfect while a large one was a head
   * and nothing else.
   */
  const exact = writing.get(key);
  if (exact !== undefined && exact.taken !== true) {
    exact.taken = true;
    if (exact.ended === true) {
      writing.delete(key);
    }
    return exact;
  }
  let found = null;
  for (const entry of writing.values()) {
    if (entry.taken === true || entry.token !== token || !samePath(entry.url, target)) {
      continue;
    }
    if (found === null || (entry.openedAt ?? 0) > (found.openedAt ?? 0)) {
      found = entry;
    }
  }
  if (found !== null) {
    found.taken = true;
    if (found.ended === true) {
      for (const [entryKey, entry] of writing) {
        if (entry === found) {
          writing.delete(entryKey);
        }
      }
    }
  }
  return found;
}

function documentResponse(html, target, finalUrl, token) {
  return new Response(html, {
    status: 200,
    headers: documentHeaders(finalUrl ?? target, token)
  });
}

/**
 * A document whose walk is still running, as the response the frame parses.
 *
 * The stream is the response body itself, so the browser starts on the head as
 * soon as the first chunk is here and the rest of the walk happens while it
 * parses. A page that stops writing is a stream that has to end: the response is
 * closed with what arrived rather than left open, because a body that never ends
 * is a tab that never fires its load event.
 */
function documentStream(entry, target, token) {
  return new Response(
    new ReadableStream({
      start(controller) {
        entry.controller = controller;
        entry.flush = (text) => {
          try {
            controller.enqueue(TEXT_ENCODER.encode(text));
          } catch {
            entry.controller = null;
            entry.flush = null;
          }
        };
        for (const text of entry.chunks) {
          entry.flush(text);
        }
        entry.chunks.length = 0;
        if (entry.flush === null) {
          return;
        }
        if (entry.ended === true) {
          try {
            controller.close();
          } catch {}
          entry.controller = null;
          return;
        }
        entry.timer = setTimeout(() => {
          entry.timer = 0;
          try {
            controller.close();
          } catch {}
          entry.controller = null;
          entry.flush = null;
        }, WRITE_MS);
      },
      cancel() {
        // The frame went somewhere else. The chunks that follow belong to a
        // document nobody is reading, and the page is told by the closed entry.
        entry.controller = null;
        entry.flush = null;
        entry.ended = true;
        if (entry.timer !== 0) {
          clearTimeout(entry.timer);
          entry.timer = 0;
        }
      }
    }),
    { status: 200, headers: documentHeaders(entry.finalUrl ?? target, token) }
  );
}

/** A failure the reader can see, in the same voice as the shell's status line. */
function plainPage(status, message) {
  const body =
    `<!doctype html><meta charset="utf-8"><title>hydrogen</title>` +
    `<body style="font:15px/1.5 system-ui,sans-serif;padding:2rem;color:#e7e7ee;background:#08080a">` +
    `${escape(message)}</body>`;
  return new Response(body, {
    status,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }
  });
}

function escape(text) {
  return String(text).replace(/[&<>"]/g, (character) => {
    return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[character];
  });
}
