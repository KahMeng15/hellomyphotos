/**
 * The base path Vite/SvelteKit actually configured (derived from
 * PUBLIC_APP_URL in vite.config.ts). This is the authoritative source: Vite
 * does NOT inline PUBLIC_APP_URL into app code (only VITE_* vars are
 * exposed), so deriving the base here from that var silently yields '' and
 * links like /manifest.webmanifest 502 behind a reverse proxy that only
 * routes the sub-path to the app. BASE_URL is always set by SvelteKit from
 * paths.base, in dev and in builds alike. '' when hosted at domain root.
 */
export const base: string = import.meta.env.BASE_URL.replace(/\/+$/, '');

/**
 * Build an in-app path that respects the base path, e.g. appPath('/folder').
 */
export function appPath(path: string): string {
	const clean = path.startsWith('/') ? path : `/${path}`;
	return `${base}${clean}`;
}

/**
 * Remove the base path from a full pathname, yielding the bare route path
 * SvelteKit route matching works with. page.url.pathname INCLUDES the base
 * (e.g. '/test/hellomyphotos/login'), so comparisons against '/login' etc.
 * must go through this.
 */
export function routePath(pathname: string): string {
	if (base && (pathname === base || pathname.startsWith(`${base}/`))) {
		return pathname.slice(base.length) || '/';
	}
	return pathname;
}
