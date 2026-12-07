import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import {
  brotliCompress,
  constants as zlibConstants,
} from "node:zlib";

const root = resolve(fileURLToPath(new URL(".", import.meta.url)));
const port = Number(process.argv.at(-1)) || 8899;
const credentialRef = "DS_BROWSER_HARNESS_API_KEY";
const brotliCompressAsync = promisify(brotliCompress);
const brotliCache = new Map();
const brotliExtensions = new Set([
  ".css",
  ".html",
  ".js",
  ".json",
  ".map",
  ".svg",
  ".webmanifest",
]);

const mimeTypes = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ttf": "font/ttf",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

function withinRoot(path) {
  return path === root || path.startsWith(`${root}${sep}`);
}

function sendJson(response, status, value, headers = {}) {
  response.writeHead(status, {
    "cache-control": "no-store",
    "content-type": "application/json; charset=utf-8",
    ...headers,
  });
  response.end(JSON.stringify(value));
}

const credentialOriginAllowed = (origin) =>
  origin === undefined ||
  origin === "null" ||
  /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?$/.test(origin);

const sameOriginAllowed = (origin, requestHost) => {
  if (!origin || !requestHost) return false;
  try {
    const parsed = new URL(origin);
    return (
      ["http:", "https:"].includes(parsed.protocol) &&
      parsed.host === requestHost
    );
  } catch {
    return false;
  }
};

const webToolOriginAllowed = (origin, requestHost) =>
  credentialOriginAllowed(origin) ||
  sameOriginAllowed(origin, requestHost);

function corsHeaders(origin) {
  return {
    "access-control-allow-origin": origin || "*",
    "access-control-allow-headers":
      "content-type, x-browser-harness-web-tool",
    "access-control-allow-methods": "POST, OPTIONS",
    vary: "Origin",
  };
}

async function readRequestBody(request, limit = 32 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of request) {
    total += chunk.length;
    if (total > limit) throw new Error("request-too-large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function decodeEntities(value) {
  return String(value || "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, code) =>
      String.fromCodePoint(Number(code))
    )
    .replace(/&#x([0-9a-f]+);/gi, (_, code) =>
      String.fromCodePoint(Number.parseInt(code, 16))
    );
}

function htmlToText(html) {
  return decodeEntities(
    String(html || "")
      .replace(/<script\b[\s\S]*?<\/script>/gi, " ")
      .replace(/<style\b[\s\S]*?<\/style>/gi, " ")
      .replace(/<nav\b[\s\S]*?<\/nav>/gi, " ")
      .replace(/<footer\b[\s\S]*?<\/footer>/gi, " ")
      .replace(/<(?:br|hr)\s*\/?>/gi, "\n")
      .replace(/<\/(?:p|div|section|article|li|h[1-6]|tr)>/gi, "\n")
      .replace(/<[^>]+>/g, " ")
  )
    .replace(/\r/g, "")
    .replace(/[ \t]+/g, " ")
    .replace(/\n[ \t]+/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function isPrivateWebHost(hostname) {
  const host = String(hostname || "").toLowerCase();
  if (
    host === "localhost" ||
    host === "::1" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local")
  ) {
    return true;
  }
  if (host.includes(":")) {
    return (
      host.startsWith("fc") ||
      host.startsWith("fd") ||
      host.startsWith("fe80:")
    );
  }
  const match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!match) return false;
  const [a, b] = match.slice(1).map(Number);
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  );
}

async function readLimitedResponse(response, limit = 1_500_000) {
  if (!response.body) return { text: "", truncated: false };
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const chunks = [];
  let total = 0;
  let truncated = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (total + value.length > limit) {
        chunks.push(value.slice(0, Math.max(0, limit - total)));
        truncated = true;
        await reader.cancel();
        break;
      }
      chunks.push(value);
      total += value.length;
    }
  } finally {
    reader.releaseLock();
  }
  return {
    text: chunks.map((chunk) => decoder.decode(chunk, { stream: true })).join(""),
    truncated,
  };
}

async function serveWebSearch(request, response, origin) {
  const body = JSON.parse(await readRequestBody(request));
  const query = String(body?.query || "").trim();
  const maxResults = Math.min(
    10,
    Math.max(1, Number(body?.max_results) || 6)
  );
  if (!query) {
    sendJson(response, 400, { error: "query-required" }, corsHeaders(origin));
    return;
  }
  const endpoint = new URL("https://www.bing.com/search");
  endpoint.searchParams.set("format", "rss");
  endpoint.searchParams.set("q", query);
  endpoint.searchParams.set("count", String(maxResults));
  const result = await fetch(endpoint, {
    headers: {
      "user-agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Browser-Harness/1.0",
      accept: "application/rss+xml, application/xml, text/xml",
    },
    signal: AbortSignal.timeout(15_000),
  });
  if (!result.ok) {
    sendJson(
      response,
      502,
      { error: `search-http-${result.status}` },
      corsHeaders(origin)
    );
    return;
  }
  const { text } = await readLimitedResponse(result);
  const items = [...text.matchAll(/<item>([\s\S]*?)<\/item>/gi)]
    .slice(0, maxResults)
    .map((match) => {
      const item = match[1];
      const pick = (tag) =>
        item.match(new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`, "i"))?.[1] ||
        "";
      return {
        title: htmlToText(pick("title")),
        url: decodeEntities(pick("link")).trim(),
        snippet: htmlToText(pick("description")),
        publishedAt: htmlToText(pick("pubDate")),
      };
    })
    .filter((item) => item.title || item.url);
  sendJson(
    response,
    200,
    {
      query,
      provider: "Bing RSS",
      results: items,
    },
    corsHeaders(origin)
  );
}

async function serveWebRead(request, response, origin) {
  const body = JSON.parse(await readRequestBody(request));
  const url = new URL(String(body?.url || "").trim());
  if (!["http:", "https:"].includes(url.protocol)) {
    throw new Error("unsupported-protocol");
  }
  if (isPrivateWebHost(url.hostname)) {
    sendJson(response, 403, { error: "private-host" }, corsHeaders(origin));
    return;
  }
  const result = await fetch(url, {
    redirect: "follow",
    headers: {
      "user-agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Browser-Harness/1.0",
      accept: "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5",
    },
    signal: AbortSignal.timeout(18_000),
  });
  if (!result.ok) {
    sendJson(
      response,
      502,
      { error: `read-http-${result.status}` },
      corsHeaders(origin)
    );
    return;
  }
  const contentType = String(result.headers.get("content-type") || "");
  if (
    !/text\/|html|xml|json/i.test(contentType)
  ) {
    sendJson(
      response,
      415,
      { error: "unsupported-content-type", contentType },
      corsHeaders(origin)
    );
    return;
  }
  const { text: raw, truncated } = await readLimitedResponse(result);
  const title =
    htmlToText(raw.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1] || "") ||
    result.url;
  sendJson(
    response,
    200,
    {
      url: result.url,
      title,
      text: htmlToText(raw).slice(0, 30_000),
      truncated,
    },
    corsHeaders(origin)
  );
}

async function serveCredential(request, response) {
  const origin = request.headers.origin;
  if (!credentialOriginAllowed(origin)) {
    sendJson(response, 403, { error: "forbidden" });
    return;
  }
  const value = String(process.env[credentialRef] || "").trim();
  sendJson(response, 200, {
    configured: value.length > 0,
    ref: credentialRef,
    value,
  }, {
    "access-control-allow-origin": origin || "*",
    "access-control-allow-headers": "x-browser-harness-bootstrap",
    "access-control-allow-methods": "GET, OPTIONS",
    vary: "Origin",
  });
}

async function serveFile(request, response, filePath) {
  const info = await stat(filePath);
  const contentType =
    mimeTypes[extname(filePath).toLowerCase()] ||
    "application/octet-stream";
  const headers = {
    "access-control-allow-origin": "*",
    "cache-control": "no-cache",
    "content-length": info.size,
    "content-type": contentType,
  };
  const acceptsBrotli = /\bbr\b/i.test(
    String(request.headers["accept-encoding"] || "")
  );
  if (
    acceptsBrotli &&
    info.size >= 1024 &&
    brotliExtensions.has(extname(filePath).toLowerCase())
  ) {
    const cacheKey = `${filePath}:${info.size}:${info.mtimeMs}`;
    let compressed = brotliCache.get(cacheKey);
    if (!compressed) {
      const source = await readFile(filePath);
      compressed = await brotliCompressAsync(source, {
        params: {
          [zlibConstants.BROTLI_PARAM_MODE]:
            zlibConstants.BROTLI_MODE_TEXT,
          [zlibConstants.BROTLI_PARAM_QUALITY]: 5,
          [zlibConstants.BROTLI_PARAM_SIZE_HINT]: source.length,
        },
      });
      brotliCache.set(cacheKey, compressed);
    }
    response.writeHead(200, {
      ...headers,
      "content-encoding": "br",
      "content-length": compressed.length,
      vary: "Accept-Encoding",
    });
    if (request.method === "HEAD") {
      response.end();
      return;
    }
    response.end(compressed);
    return;
  }
  response.writeHead(200, headers);
  if (request.method === "HEAD") {
    response.end();
    return;
  }
  createReadStream(filePath).pipe(response);
}

async function serveStatic(request, response, pathname) {
  let filePath = resolve(root, `.${pathname}`);
  if (!withinRoot(filePath)) {
    sendJson(response, 403, { error: "forbidden" });
    return;
  }
  let info = await stat(filePath).catch(() => null);
  if (info?.isDirectory()) {
    filePath = resolve(filePath, "index.html");
    info = await stat(filePath).catch(() => null);
  }
  if (!info?.isFile()) {
    if (pathname.includes(".")) {
      sendJson(response, 404, { error: "not-found" });
      return;
    }
    filePath = resolve(root, "app.html");
  }
  await serveFile(request, response, filePath);
}

const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url || "/", `http://${request.headers.host}`);
    if (
      url.pathname === "/__browser-harness/credential" &&
      request.method === "OPTIONS"
    ) {
      if (!credentialOriginAllowed(request.headers.origin)) {
        sendJson(response, 403, { error: "forbidden" });
        return;
      }
      response.writeHead(204, {
        "access-control-allow-origin": request.headers.origin || "*",
        "access-control-allow-headers": "x-browser-harness-bootstrap",
        "access-control-allow-methods": "GET, OPTIONS",
        "access-control-max-age": "600",
        vary: "Origin",
      });
      response.end();
      return;
    }
    if (
      url.pathname === "/__browser-harness/credential" &&
      request.method === "GET" &&
      request.headers["x-browser-harness-bootstrap"] === "1"
    ) {
      await serveCredential(request, response);
      return;
    }
    if (
      [
        "/__browser-harness/web-search",
        "/__browser-harness/web-read",
      ].includes(url.pathname)
    ) {
      const origin = request.headers.origin;
      if (!webToolOriginAllowed(origin, request.headers.host)) {
        sendJson(response, 403, { error: "forbidden" });
        return;
      }
      if (request.method === "OPTIONS") {
        response.writeHead(204, {
          ...corsHeaders(origin),
          "access-control-max-age": "600",
        });
        response.end();
        return;
      }
      if (
        request.method !== "POST" ||
        request.headers["x-browser-harness-web-tool"] !== "1"
      ) {
        sendJson(response, 403, { error: "forbidden" });
        return;
      }
      try {
        if (url.pathname === "/__browser-harness/web-search") {
          await serveWebSearch(request, response, origin);
        } else {
          await serveWebRead(request, response, origin);
        }
      } catch (error) {
        sendJson(
          response,
          400,
          {
            error:
              error instanceof Error ? error.message : "web-tool-failed",
          },
          corsHeaders(origin)
        );
      }
      return;
    }
    if (
      url.pathname.startsWith(
        "/__browser-harness/static/chat/static/"
      )
    ) {
      const relativePath = url.pathname.slice(
        "/__browser-harness/static/".length
      );
      if (
        !/^chat\/static\/opus-decoder[0-9a-z._-]*\.wasm$/i.test(
          relativePath
        )
      ) {
        sendJson(response, 404, { error: "not-found" });
        return;
      }
      const upstream = new URL(
        `${relativePath}${url.search}`,
        "https://fe-static.deepseek.com/"
      );
      const result = await fetch(upstream, {
        headers: { accept: "application/wasm,*/*" },
        signal: AbortSignal.timeout(20_000),
      });
      if (!result.ok) {
        sendJson(response, 502, { error: "asset-upstream-failed" });
        return;
      }
      const bytes = Buffer.from(await result.arrayBuffer());
      response.writeHead(200, {
        "access-control-allow-origin": "*",
        "cache-control": "public, max-age=86400",
        "content-length": bytes.length,
        "content-type": "application/wasm",
      });
      response.end(bytes);
      return;
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      sendJson(response, 405, { error: "method-not-allowed" });
      return;
    }
    if (
      url.pathname !== "/app.html" &&
      /\/app\.html$/i.test(url.pathname)
    ) {
      response.writeHead(302, {
        location: "/",
        "cache-control": "no-store",
      });
      response.end();
      return;
    }
    if (url.pathname === "/" || url.pathname === "/index.html") {
      await serveFile(request, response, resolve(root, "app.html"));
      return;
    }
    if (url.pathname === "/chat-demo-harness.html") {
      await serveFile(
        request,
        response,
        resolve(root, "..", "chat-demo-browser-harness.html")
      );
      return;
    }
    await serveStatic(request, response, decodeURIComponent(url.pathname));
  } catch (error) {
    console.error(
      "DSH Browser Harness server error:",
      error instanceof Error ? error.message : String(error)
    );
    if (!response.headersSent) {
      sendJson(response, 500, { error: "internal" });
    } else {
      response.destroy();
    }
  }
});

server.listen(port, "127.0.0.1", () => {
  console.log(`DSH Browser Harness: http://127.0.0.1:${port}/`);
});
