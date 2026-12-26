/**
 * Central helper for the app's public URL.
 *
 * A single environment variable, PUBLIC_APP_URL, defines the full public URL
 * of the app, including any base path it is hosted under, e.g.:
 *   PUBLIC_APP_URL=https://kmeng.ps.ai/photos
 *   PUBLIC_APP_URL=https://photos.example.com        (no base path)
 *   PUBLIC_APP_URL=http://localhost:8000             (local dev)
 *
 * Everything else (cookie domain, CORS origin, share links, OAuth redirect
 * URIs, SvelteKit base path) is derived from it. Legacy variables
 * (APP_DOMAIN / PUBLIC_APP_DOMAIN) are still honored as fallbacks so existing
 * deployments keep working until they are migrated.
 */

export interface AppUrlInfo {
  /** Full public URL with no trailing slash, e.g. https://kmeng.ps.ai/photos */
  url: string;
  /** Origin only, e.g. https://kmeng.ps.ai */
  origin: string;
  /** Hostname, e.g. kmeng.ps.ai */
  hostname: string;
  /** Base path (always starts with /, or '' when hosted at the root) */
  basePath: string;
}

const FALLBACK_URL = 'http://localhost:8000';

let cached: AppUrlInfo | null = null;

export function getAppUrl(): AppUrlInfo {
  if (cached) return cached;

  const raw =
    process.env.PUBLIC_APP_URL ||
    process.env.PUBLIC_APP_DOMAIN ||
    process.env.APP_DOMAIN ||
    FALLBACK_URL;

  let url: URL;
  try {
    url = new URL(raw.trim().replace(/\/+$/, ''));
  } catch {
    url = new URL(FALLBACK_URL);
  }

  const basePath = url.pathname.replace(/\/+$/, '');

  cached = {
    url: `${url.origin}${basePath}`,
    origin: url.origin,
    hostname: url.hostname,
    basePath
  };
  return cached;
}

/** Full public URL, e.g. https://kmeng.ps.ai/photos */
export const APP_URL = () => getAppUrl().url;

/** Origin only (no base path), e.g. https://kmeng.ps.ai */
export const APP_ORIGIN = () => getAppUrl().origin;

/** Hostname of the public URL, e.g. kmeng.ps.ai */
export const APP_HOSTNAME = () => getAppUrl().hostname;

/** Base path the app is hosted under ('' when at root, e.g. /photos) */
export const APP_BASE_PATH = () => getAppUrl().basePath;

/**
 * Extra origins the app should also work from, beyond PUBLIC_APP_URL.
 * Comma-separated list of full origins, e.g.:
 *   ALLOWED_ORIGINS=https://photos.kmeng.ddnsgeek.com,http://kmeng.undo.it
 *
 * These are accepted by the backend CORS check and (via the same var name,
 * ALLOWED_HOSTS, for hostnames) by the Vite dev server. Empty/whitespace
 * entries are ignored; duplicates with PUBLIC_APP_URL's origin are harmless.
 */
export function ALLOWED_ORIGINS(): string[] {
  const raw = process.env.ALLOWED_ORIGINS || '';
  return raw
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter(Boolean);
}

/**
 * Build an absolute link within the app, e.g. appLink('/share/abc') ->
 * https://kmeng.ps.ai/photos/share/abc. When no public URL is configured
 * (empty legacy APP_DOMAIN), returns a root-relative path instead.
 */
export function appLink(path: string): string {
  const clean = path.startsWith('/') ? path : `/${path}`;
  if (!process.env.PUBLIC_APP_URL && !process.env.PUBLIC_APP_DOMAIN && !process.env.APP_DOMAIN) {
    return `${getAppUrl().basePath}${clean}`;
  }
  return `${getAppUrl().url}${clean}`;
}
