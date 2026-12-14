import { API_BASE } from '$lib/api/media';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ fetch }) => {
  // Inline the Turnstile sitekey into the SSR payload to avoid a client round trip.
  let turnstileSitekey = '';
  try {
    const res = await fetch(`${API_BASE}/api/turnstile/sitekey`);
    if (res.ok) turnstileSitekey = (await res.json()).sitekey || '';
  } catch {}
  return { turnstileSitekey };
};
