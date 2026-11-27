import fs from 'fs';
import path from 'path';

const basePath = path.resolve('.open-next/server-functions/default');
const handlerPath = path.join(basePath, 'handler.mjs');

if (fs.existsSync(handlerPath)) {
  let content = fs.readFileSync(handlerPath, 'utf8');
  
  const searchPattern = /default\\+node_modules/g;
  if (content.match(searchPattern) || content.includes('default\\node_modules') || content.includes('default\node_modules')) {
    console.log('Found Windows path separators in handler.mjs, replacing with forward slashes...');
    content = content.replace(/default\\+node_modules/g, 'default/node_modules');
    content = content.replace(/default\\node_modules/g, 'default/node_modules');
    content = content.replace(/default\x00ode_modules/g, 'default/node_modules'); 
    content = content.replace(/default\node_modules/g, 'default/node_modules');
    fs.writeFileSync(handlerPath, content, 'utf8');
    console.log('Successfully patched handler.mjs!');
  } else {
    console.log('No Windows path separator issues detected in handler.mjs.');
  }
} else {
  console.error('handler.mjs not found at:', handlerPath);
}

// Aggressively clean up heavy Next.js internal and client-only files that we don't need in Cloudflare Workers
const pathsToRemove = [
  'node_modules/next/dist/server/capsize-font-metrics.json',
  'node_modules/next/dist/compiled/@next/font/dist/fontkit',
  'node_modules/next/dist/compiled/next-devtools',
  'node_modules/jspdf',
  'node_modules/html2canvas',
  'node_modules/canvg',
  'node_modules/fflate'
];

pathsToRemove.forEach(relPath => {
  const fullPath = path.join(basePath, relPath);
  if (fs.existsSync(fullPath)) {
    fs.rmSync(fullPath, { recursive: true, force: true });
    console.log(`Deleted ${relPath} to drastically reduce Cloudflare bundle size.`);
  }
});

// Remove gitignored local test streams from .open-next/assets/streams (75+ MB) before upload
const assetsStreamsPath = path.resolve('.open-next/assets/streams');
if (fs.existsSync(assetsStreamsPath)) {
  fs.rmSync(assetsStreamsPath, { recursive: true, force: true });
  console.log('Removed .open-next/assets/streams to avoid uploading 75MB+ of local test stream segments.');
}

// Patch .open-next/worker.js to intercept /api/pipratube/stream/* directly at the V8 Edge
// before loading Next.js middleware or the 10.7MB server handler.mjs bundle (prevents 128MB OOM & enables Cloudflare Edge Cache)
const workerPath = path.resolve('.open-next/worker.js');
if (fs.existsSync(workerPath)) {
  let workerContent = fs.readFileSync(workerPath, 'utf8');
  if (!workerContent.includes('handlePipratubeStreamEdge')) {
    const edgeStreamHelper = `
const PIPRATUBE_DEFAULT_CDN_HOST = "vz-817815b8-518.b-cdn.net";
const PIPRATUBE_MIME_TYPES = {
  ".m3u8": "application/vnd.apple.mpegurl",
  ".ts": "video/mp2t",
  ".mp4": "video/mp4",
  ".m4s": "video/iso.segment",
  ".vtt": "text/vtt",
};

async function handlePipratubeStreamEdge(request, url) {
  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
        "Access-Control-Allow-Headers": "*",
      },
    });
  }

  const isHead = request.method === "HEAD";
  const prefix = "/api/pipratube/stream/";
  const relativePath = url.pathname.slice(prefix.length).replace(/^\\/+/, "");
  if (!relativePath) {
    return new Response("Stream path missing", { status: 400 });
  }

  const hostParam = url.searchParams.get("host");
  const targetHost =
    hostParam && (hostParam.endsWith(".b-cdn.net") || hostParam.endsWith(".pipratube.com"))
      ? hostParam
      : PIPRATUBE_DEFAULT_CDN_HOST;

  const targetUrl = \`https://\${targetHost}/\${relativePath}\`;
  const cleanPath = relativePath.split("?")[0].toLowerCase();
  const ext = "." + (cleanPath.split(".").pop() || "");
  const isM3u8 = ext === ".m3u8";

  const forwardHeaders = {
    "Referer": "https://pipratube.com/",
    "Origin": "https://pipratube.com",
    "User-Agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
  };

  const range = request.headers.get("range");
  if (range) {
    forwardHeaders["Range"] = range;
  }

  try {
    const upstreamRes = await fetch(targetUrl, {
      method: isHead ? "HEAD" : "GET",
      headers: forwardHeaders,
      cf: isM3u8
        ? { cacheEverything: false }
        : {
            cacheEverything: true,
            cacheTtlByStatus: { "200-299": 604800, "404": 10, "500-599": 0 },
          },
    });

    if (!upstreamRes.ok && upstreamRes.status !== 206) {
      return new Response(\`Upstream stream error: \${upstreamRes.statusText}\`, {
        status: upstreamRes.status,
      });
    }

    let detectedContentType =
      PIPRATUBE_MIME_TYPES[ext] || upstreamRes.headers.get("content-type") || "application/octet-stream";

    if (cleanPath.endsWith("/original") || cleanPath.endsWith("original") || cleanPath.endsWith(".mp4")) {
      detectedContentType = "video/mp4";
    }

    const responseHeaders = new Headers();
    responseHeaders.set("Content-Type", detectedContentType);
    responseHeaders.set("Access-Control-Allow-Origin", "*");
    responseHeaders.set("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
    responseHeaders.set("Access-Control-Allow-Headers", "*");
    responseHeaders.set("Accept-Ranges", "bytes");

    if (isM3u8) {
      let text = await upstreamRes.text();
      if (hostParam) {
        const encodedHost = encodeURIComponent(targetHost);
        text = text.replace(/^(?!#)(\\S+\\.(?:m3u8|ts|mp4|m4s))(\\s*)$/gm, \`$1?host=\${encodedHost}$2\`);
      }
      responseHeaders.set("Content-Type", "application/vnd.apple.mpegurl");
      responseHeaders.set("Cache-Control", "no-cache, no-store, must-revalidate");
      responseHeaders.delete("Content-Length");

      return new Response(isHead ? null : text, {
        status: upstreamRes.status,
        headers: responseHeaders,
      });
    }

    const contentEncoding = upstreamRes.headers.get("content-encoding");
    const contentLength = upstreamRes.headers.get("content-length");
    if (contentLength && (!contentEncoding || contentEncoding === "identity")) {
      responseHeaders.set("Content-Length", contentLength);
    }

    const contentRange = upstreamRes.headers.get("content-range");
    if (contentRange) {
      responseHeaders.set("Content-Range", contentRange);
    }

    if (ext === ".ts" || ext === ".m4s") {
      responseHeaders.set("Cache-Control", "public, max-age=31536000, s-maxage=31536000, immutable");
      responseHeaders.set("CDN-Cache-Control", "public, max-age=31536000, immutable");
    } else {
      responseHeaders.set("Cache-Control", "public, max-age=86400, s-maxage=86400");
      responseHeaders.set("CDN-Cache-Control", "public, max-age=86400");
    }

    return new Response(isHead ? null : upstreamRes.body, {
      status: upstreamRes.status,
      headers: responseHeaders,
    });
  } catch (err) {
    return new Response(\`Stream proxy failed: \${err && err.message ? err.message : String(err)}\`, { status: 502 });
  }
}
`;

    workerContent = edgeStreamHelper + '\n' + workerContent.replace(
      'async fetch(request, env, ctx) {',
      `async fetch(request, env, ctx) {
        const _fastUrl = new URL(request.url);
        if (_fastUrl.pathname.startsWith("/api/pipratube/stream/")) {
            return handlePipratubeStreamEdge(request, _fastUrl);
        }`
    );
    fs.writeFileSync(workerPath, workerContent, 'utf8');
    console.log('Successfully patched .open-next/worker.js with native Edge PipraTube stream proxy & Cloudflare Edge Cache!');
  }
}

