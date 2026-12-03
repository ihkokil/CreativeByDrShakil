import { getCloudflareContext } from '@opennextjs/cloudflare';

/**
 * Runs a promise in the background without blocking the response.
 *
 * On Cloudflare Workers, a "fire and forget" promise is cancelled as soon as the
 * response is returned, so the work must be registered with `ctx.waitUntil()`.
 * Falls back to a plain detached promise outside Workers (e.g. `next dev`).
 */
export function runInBackground(task: Promise<unknown>, label = 'background'): void {
  const guarded = task.catch((err) => console.error(`[${label}] background task failed:`, err));

  try {
    getCloudflareContext().ctx.waitUntil(guarded);
  } catch {
    // Not inside a Cloudflare Worker request context; the promise already runs detached.
  }
}
