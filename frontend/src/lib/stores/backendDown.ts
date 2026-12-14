import { writable } from 'svelte/store';
import { API_BASE } from '$lib/api/media';

// True while the frontend cannot reach the backend at all (network failure)
// or it answered with an unexpected server error (5xx).
// A full-screen error page is shown instead of a toast. No automatic retry —
// the user refreshes manually from the error page to avoid hammering the server.

export const backendDown = writable(false);
// Timestamp (ms) of when the outage was first observed in this browser session
export const backendDownSince = writable<number | null>(null);
// HTTP status code when the backend/proxy responded with an error, or null
// for a pure network-level failure (backend truly unreachable)
export const backendDownStatus = writable<number | null>(null);

function markDown(statusCode: number | null) {
  backendDown.update((wasDown) => {
    if (!wasDown) backendDownSince.set(Date.now());
    return true;
  });
  backendDownStatus.set(statusCode);
}

/**
 * Report a failure to reach the backend.
 * @param statusCode HTTP status code if the backend (or a proxy) responded with
 *   an error, or null when fetch threw before receiving any response.
 */
export function reportBackendDown(statusCode: number | null = null) {
  markDown(statusCode);
}

/** Check backend reachability (triggered by the Refresh button on the error page). */
export async function checkBackendReachability(): Promise<boolean> {
  try {
    const res = await fetch(`${API_BASE}/api/auth/me`, {
      credentials: 'include',
      cache: 'no-store'
    });
    if (res.ok || res.status === 401) {
      // Backend is back (reachable, and either fine or just not logged in)
      backendDown.set(false);
      backendDownSince.set(null);
      backendDownStatus.set(null);
      // Reload so the app re-authenticates and renders fresh state
      if (typeof window !== 'undefined') window.location.reload();
      return true;
    }
    // Still erroring — update the code shown on the error page
    markDown(res.status);
    return false;
  } catch {
    markDown(null);
    return false;
  }
}
