import { LRUCache } from 'lru-cache';
import { NextRequest, NextResponse } from 'next/server';

type RateLimitOptions = {
  uniqueTokenPerInterval?: number;
  interval?: number;
};

export function rateLimit(options?: RateLimitOptions) {
  const tokenCache = new LRUCache<string, number>({
    max: options?.uniqueTokenPerInterval || 500,
    ttl: options?.interval || 60000,
  });

  return {
    check: (limit: number, token: string) =>
      new Promise<void>((resolve, reject) => {
        const currentUsage = (tokenCache.get(token) ?? 0) + 1;
        tokenCache.set(token, currentUsage);

        if (currentUsage >= limit) {
          reject('Rate limit exceeded');
        } else {
          resolve();
        }
      }),
  };
}

const limiter = rateLimit({
  interval: 60 * 1000, // 60 seconds
  uniqueTokenPerInterval: 500, // Bounded for Cloudflare Worker 128MB isolate memory
});

export async function checkRateLimit(request: NextRequest, limit: number = 5) {
  const ip = request.headers.get('x-forwarded-for') || 
             request.headers.get('x-real-ip') || 
             '127.0.0.1';
  
  // Partition rate limiting per IP per route path to avoid limits aggregating across different endpoints
  const path = request.nextUrl.pathname;
  const token = `${ip}:${path}`;
  
  // Relax the overall rate limits by tripling the default/passed limits (3x)
  const relaxedLimit = limit * 3;
  
  try {
    await limiter.check(relaxedLimit, token);
    return null;
  } catch {
    return NextResponse.json(
      { error: 'Too many requests, please try again later.' },
      { status: 429 }
    );
  }
}
