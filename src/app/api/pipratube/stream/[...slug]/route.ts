import { NextRequest, NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';

const DEFAULT_CDN_HOST = 'vz-817815b8-518.b-cdn.net';

const MIME_TYPES: Record<string, string> = {
  '.m3u8': 'application/vnd.apple.mpegurl',
  '.ts': 'video/mp2t',
  '.mp4': 'video/mp4',
  '.m4s': 'video/iso.segment',
  '.vtt': 'text/vtt',
};

async function handleStreamProxy(
  request: NextRequest,
  paramsPromise: Promise<{ slug: string[] }>,
  isHead: boolean = false
) {
  const { slug } = await paramsPromise;

  if (!slug || slug.length === 0) {
    return new NextResponse('Stream path missing', { status: 400 });
  }

  // Determine target CDN host safely (must end with .b-cdn.net)
  const hostParam = request.nextUrl.searchParams.get('host');
  const targetHost =
    hostParam && (hostParam.endsWith('.b-cdn.net') || hostParam.endsWith('.pipratube.com'))
      ? hostParam
      : DEFAULT_CDN_HOST;

  const relativePath = slug.join('/');
  const targetUrl = `https://${targetHost}/${relativePath}`;

  // Forward Range header if present
  const forwardHeaders: Record<string, string> = {
    'Referer': 'https://pipratube.com/',
    'Origin': 'https://pipratube.com',
    'User-Agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
  };

  const range = request.headers.get('range');
  if (range) {
    forwardHeaders['Range'] = range;
  }

  try {
    const cleanPath = relativePath.split('?')[0].toLowerCase();
    const ext = '.' + (cleanPath.split('.').pop() || '');
    const isM3u8 = ext === '.m3u8';

    const upstreamRes = await fetch(targetUrl, {
      method: isHead ? 'HEAD' : 'GET',
      headers: forwardHeaders,
      ...(isM3u8
        ? {}
        : ({
            cf: {
              cacheEverything: true,
              cacheTtlByStatus: { '200-299': 604800, '404': 10, '500-599': 0 },
            },
          } as RequestInit)),
    });

    if (!upstreamRes.ok && upstreamRes.status !== 206) {
      return new NextResponse(`Upstream stream error: ${upstreamRes.statusText}`, {
        status: upstreamRes.status,
      });
    }

    let detectedContentType =
      MIME_TYPES[ext] || upstreamRes.headers.get('content-type') || 'application/octet-stream';

    // If it's the original video or an mp4, guarantee video/mp4 MIME type
    if (cleanPath.endsWith('/original') || cleanPath.endsWith('original') || cleanPath.endsWith('.mp4')) {
      detectedContentType = 'video/mp4';
    }

    const responseHeaders = new Headers();
    responseHeaders.set('Content-Type', detectedContentType);
    responseHeaders.set('Access-Control-Allow-Origin', '*');
    responseHeaders.set('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
    responseHeaders.set('Access-Control-Allow-Headers', '*');
    responseHeaders.set('Accept-Ranges', 'bytes');

    // CRITICAL FIX: For HLS playlists (.m3u8), fetch() in Node/V8 automatically decompresses
    // compressed responses (brotli/gzip). The upstream 'content-length' header reflects the
    // COMPRESSED byte count (e.g. 1.4 KB instead of 41 KB), which caused browsers to truncate
    // 1-2 hour playlists down to only ~40 seconds! We must read the full text for .m3u8,
    // delete the mismatched Content-Length header, and forward the complete playlist.
    if (ext === '.m3u8') {
      let text = await upstreamRes.text();
      // If a non-default CDN host was specified, preserve ?host= on relative m3u8 and ts lines
      if (hostParam) {
        const encodedHost = encodeURIComponent(targetHost);
        text = text.replace(/^(?!#)(\S+\.(?:m3u8|ts|mp4|m4s))(\s*)$/gm, `$1?host=${encodedHost}$2`);
      }

      responseHeaders.set('Content-Type', 'application/vnd.apple.mpegurl');
      responseHeaders.set('Cache-Control', 'no-cache, no-store, must-revalidate');
      responseHeaders.delete('Content-Length');

      if (isHead) {
        return new NextResponse(null, {
          status: upstreamRes.status,
          headers: responseHeaders,
        });
      }

      return new NextResponse(text, {
        status: upstreamRes.status,
        headers: responseHeaders,
      });
    }

    // For media segments (.ts / .mp4), only forward Content-Length if the stream was NOT decompressed
    const contentEncoding = upstreamRes.headers.get('content-encoding');
    const contentLength = upstreamRes.headers.get('content-length');
    if (contentLength && (!contentEncoding || contentEncoding === 'identity')) {
      responseHeaders.set('Content-Length', contentLength);
    }

    const contentRange = upstreamRes.headers.get('content-range');
    if (contentRange) {
      responseHeaders.set('Content-Range', contentRange);
    }

    if (ext === '.ts' || ext === '.m4s') {
      responseHeaders.set('Cache-Control', 'public, max-age=31536000, s-maxage=31536000, immutable');
      responseHeaders.set('CDN-Cache-Control', 'public, max-age=31536000, immutable');
    } else {
      responseHeaders.set('Cache-Control', 'public, max-age=86400, s-maxage=86400');
      responseHeaders.set('CDN-Cache-Control', 'public, max-age=86400');
    }

    if (isHead) {
      return new NextResponse(null, {
        status: upstreamRes.status,
        headers: responseHeaders,
      });
    }

    return new NextResponse(upstreamRes.body, {
      status: upstreamRes.status,
      headers: responseHeaders,
    });
  } catch (err: unknown) {
    const error = err as Error;
    return new NextResponse(`Stream proxy failed: ${error.message}`, { status: 502 });
  }
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ slug: string[] }> }
) {
  return handleStreamProxy(request, params, false);
}

export async function HEAD(
  request: NextRequest,
  { params }: { params: Promise<{ slug: string[] }> }
) {
  return handleStreamProxy(request, params, true);
}

export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
      'Access-Control-Allow-Headers': '*',
    },
  });
}

