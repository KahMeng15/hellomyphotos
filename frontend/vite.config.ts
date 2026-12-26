import adapter from '@sveltejs/adapter-node';
import { defineConfig, loadEnv } from 'vite';
import { withPwa } from '@vite-pwa/sveltekit';

/**
 * Base path the app is hosted under, derived from the single PUBLIC_APP_URL
 * env var (full public URL, e.g. https://kmeng.ps.ai/photos). Empty when the
 * app is hosted at the root of its domain. Must be a root-relative path that
 * starts with '/' (SvelteKit requirement), never ends with '/'.
 *
 * loadEnv is required because Vite does not populate process.env from .env
 * files — without it, `vite dev`/`vite preview` would silently run with an
 * empty base path (docker builds get the var injected, so they worked).
 */
export default defineConfig(({ mode }) => {
	const env = loadEnv(mode, process.cwd(), '');

	const appBasePath = ((() => {
		const raw = env.PUBLIC_APP_URL || env.PUBLIC_APP_DOMAIN || env.APP_DOMAIN || process.env.PUBLIC_APP_URL || '';
		try {
			const p = new URL(raw.trim()).pathname.replace(/\/+$/, '');
			return p && p !== '/' ? p : '';
		} catch {
			return '';
		}
	})()) as '' | `/${string}`;
	const viteBase: `/${string}` = appBasePath || '/';

	/**
	 * Hosts allowed to reach the Vite dev/preview server. Derived from
	 * PUBLIC_APP_URL so the configured domain always works, plus any extras via
	 * ALLOWED_HOSTS (comma-separated). In production builds (adapter-node) this
	 * has no effect — the Node server accepts any host.
	 */
	const allowedHosts = (() => {
		const hosts = new Set<string>(['localhost', '.localhost', '127.0.0.1']);
		const appUrl = env.PUBLIC_APP_URL || env.PUBLIC_APP_DOMAIN || env.APP_DOMAIN || process.env.PUBLIC_APP_URL || '';
		try {
			const hn = new URL(appUrl.trim()).hostname;
			if (hn) hosts.add(hn);
		} catch {}
		for (const h of (process.env.ALLOWED_HOSTS || '').split(',')) {
			const t = h.trim();
			if (t) hosts.add(t);
		}
		return [...hosts];
	})();

	return {
		// Vite base drives asset URLs, the PWA scope/start_url, and the service
		// worker navigateFallback (all follow it automatically).
		base: viteBase,
		plugins: [
			withPwa(
				{
					compilerOptions: {
						// Force runes mode for the project, except for libraries. Can be removed in svelte 6.
						runes: ({ filename }) =>
							filename.split(/[/\\]/).includes('node_modules') ? undefined : true
					},
					alias: {
						'$lib': 'src/lib',
						'$lib/*': 'src/lib/*'
					},

					// adapter-auto only supports some environments, see https://svelte.dev/docs/kit/adapter-auto for a list.
					// If your environment is not supported, or you settled on a specific environment, switch out the adapter.
					// See https://svelte.dev/docs/kit/adapters for more information about adapters.
					adapter: adapter(),
					paths: {
						base: appBasePath,
						// Emit absolute asset URLs (/photos/_app/...) rather than
						// relative (./_app/...): relative URLs resolved against a
						// base-path URL without a trailing slash drop the prefix,
						// so assets 502 behind a proxy that only routes /photos.
						relative: false
					}
				},
				{
					registerType: 'autoUpdate',
					generateSW: {
						// Match API paths with or without the base-path prefix.
						navigateFallbackDenylist: [
							appBasePath ? new RegExp(`^${appBasePath}/api/`) : /^\/api\//,
							/^\/api\//
						],
						globStrict: false
					},
					manifest: {
						name: 'hellomyphotos',
						short_name: 'hellomyphotos',
						description: 'Your beautiful photo gallery',
						theme_color: '#000000',
						background_color: '#000000'
					}
				}
			)
		],
		server: {
			allowedHosts,
			proxy: {
				[appBasePath ? `${appBasePath}/api` : '/api']: {
					target: env.BACKEND_PROXY_URL || process.env.BACKEND_PROXY_URL || 'http://localhost:3000',
					changeOrigin: true,
					rewrite: (path) =>
						appBasePath && path.startsWith(appBasePath) ? path.slice(appBasePath.length) : path
				}
			}
		},
		optimizeDeps: {
			include: ['panzoom']
		}
	};
});
