<script lang="ts">
  import '../app.css';
  import { slide, fly, fade } from 'svelte/transition';
  import { onMount, untrack } from 'svelte';
  import { page, navigating } from '$app/state';
  import { goto, afterNavigate } from '$app/navigation';
  import { logout } from '$lib/api/auth';
  import { BackendError } from '$lib/api/auth';
  import { currentUser, loadAuthUser } from '$lib/stores/auth';
  import LogOut from '@lucide/svelte/icons/log-out';
import Search from '@lucide/svelte/icons/search';
import Loader2 from '@lucide/svelte/icons/loader-2';
import { base, appPath, routePath } from '$lib/appBase';
  import { frontendLogger } from '$lib/utils/frontendLogger';
  import BackendDownPage from '$lib/components/BackendDownPage.svelte';
  import { backendDown, reportBackendDown } from '$lib/stores/backendDown';
  // @ts-ignore - Ignore virtual module type resolution
  import { pwaInfo } from 'virtual:pwa-info';
  import MandatorySetupModal from '$lib/components/MandatorySetupModal.svelte';
  import KeyboardShortcutsModal from '$lib/components/KeyboardShortcutsModal.svelte';
  import { shortcutsModalOpen } from '$lib/stores/shortcuts';

  let { children }: { children?: any } = $props();

  let prevRoute = $state('');
  afterNavigate((nav) => {
    if (nav.to?.url.pathname !== prevRoute) {
      prevRoute = nav.to?.url.pathname || '';
      frontendLogger.info(`Navigated to ${prevRoute}`, prevRoute);
    }
    if (nav.to?.url.pathname === '/search') {
      searchQuery = nav.to.url.searchParams.get('q') || '';
    }
  });
  import Toast from '$lib/components/Toast.svelte';
  import { toast } from '$lib/stores/toast';
  
  const initialSidebarState = () => {
    if (routePath(page.url.pathname).startsWith('/share/') || routePath(page.url.pathname) === '/login') return false;
    if (typeof window === 'undefined') return undefined;
    if (window.innerWidth <= 768) return false;
    try {
      const saved = localStorage.getItem('sidebarOpen');
      if (saved !== null) return saved === 'true';
    } catch {}
    return true;
  };
  
  let isSidebarOpen: boolean | undefined = $state(initialSidebarState());
  let isAuthChecking = $state(true);
  let searchQuery = $state('');
  let windowWidth = $state(typeof window !== 'undefined' ? window.innerWidth : 1024);

  $effect(() => {
    const path = routePath(page.url.pathname);
    if ($currentUser && path === '/') {
      goto(`${base}/folder`, { replaceState: true });
    }
  });

  $effect(() => {
    const path = routePath(page.url.pathname);
    if (path.startsWith('/share/') || path === '/login') {
      isSidebarOpen = false;
    } else {
      untrack(() => {
        if (windowWidth <= 768) {
          isSidebarOpen = false;
        } else {
          try {
            const saved = localStorage.getItem('sidebarOpen');
            isSidebarOpen = saved !== 'false';
          } catch {
            isSidebarOpen = true;
          }
        }
      });
    }
  });

  function toggleSidebar(open: boolean) {
    isSidebarOpen = open;
    try { localStorage.setItem('sidebarOpen', String(open)); } catch {}
  }

  let canGoForward = $state(false);
  let canGoBack = $state(true);

  onMount(() => {
    windowWidth = window.innerWidth;
    const updateWidth = () => windowWidth = window.innerWidth;
    window.addEventListener('resize', updateWidth);

    window.addEventListener('error', (e) => {
      frontendLogger.error(`Uncaught error: ${e.message}`, routePath(page.url.pathname));
    });
    window.addEventListener('unhandledrejection', (e) => {
      frontendLogger.error(`Unhandled rejection: ${e.reason}`, routePath(page.url.pathname));
    });

    const checkHistory = () => {
      if ('navigation' in window) {
        canGoForward = (window as any).navigation.canGoForward;
        canGoBack = (window as any).navigation.canGoBack;
      } else {
        canGoBack = (window as any).history.length > 1;
        canGoForward = true; // Fallback for browsers without Navigation API
      }
    };
    
    checkHistory();
    
    if ('navigation' in window) {
      (window as any).navigation.addEventListener('currententrychange', checkHistory);
    } else {
      (window as any).addEventListener('popstate', checkHistory);
    }
    
    return () => {
      if ('navigation' in window) {
        (window as any).navigation.removeEventListener('currententrychange', checkHistory);
      } else {
        (window as any).removeEventListener('popstate', checkHistory);
      }
      window.removeEventListener('resize', updateWidth);
    };
  });

  onMount(async () => {
    try {
      const user = await loadAuthUser();
      const path = routePath(page.url.pathname);
      if (user) {
        // Authenticated user on root → send straight to the folder browser
        if (path === '/') goto(`${base}/folder`);
      } else {
        // Not logged in — redirect protected routes to login
        if (!path.startsWith('/share/') && path !== '/login' && path !== '/') {
          goto(`${base}/login`);
        }
      }
    } catch (err: any) {
      const path = routePath(page.url.pathname);
      if (err instanceof BackendError) {
        // Backend is down/unreachable — show a full-screen error page (refresh to recover)
        reportBackendDown(err.statusCode ?? null);
      } else {
        // Unknown error — fall back to redirecting to login for protected routes
        if (!path.startsWith('/share/') && path !== '/login' && path !== '/') {
          goto(`${base}/login`);
        }
      }
    }
    isAuthChecking = false;
  });

  // Scroll position restoration for back/forward navigation
  const scrollPositions = new Map<string, number>();
  let isPopState = false;
  let prevScrollPath = $state('');

  onMount(() => {
    const el = document.querySelector('.main-content');
    if (el) {
      el.addEventListener('scroll', () => {
        const key = routePath(page.url.pathname);
        scrollPositions.set(key, el.scrollTop);
        try { sessionStorage.setItem(`scroll:${key}`, String(el.scrollTop)); } catch {}
      }, { passive: true });
    }
    window.addEventListener('popstate', () => {
      isPopState = true;
    });
    prevScrollPath = routePath(page.url.pathname);
  });

  $effect.pre(() => {
    const path = routePath(page.url.pathname);
    
    if (prevScrollPath && path !== prevScrollPath) {
      const el = document.querySelector('.main-content');
      if (el) {
        scrollPositions.set(prevScrollPath, el.scrollTop);
        try { sessionStorage.setItem(`scroll:${prevScrollPath}`, String(el.scrollTop)); } catch {}
      }
    }
  });

  $effect(() => {
    const path = routePath(page.url.pathname);
    if (prevScrollPath && path !== prevScrollPath) {
      if (isPopState) {
        let saved = scrollPositions.get(path);
        if (saved === undefined) {
          try { const v = sessionStorage.getItem(`scroll:${path}`); saved = v !== null ? Number(v) : undefined; } catch {}
        }
        if (saved !== undefined) {
          requestAnimationFrame(() => {
            const el = document.querySelector('.main-content');
            if (el) el.scrollTop = saved;
          });
        }
      } else {
        requestAnimationFrame(() => {
          const el = document.querySelector('.main-content');
          if (el) el.scrollTop = 0;
        });
      }
      isPopState = false;
    }
    prevScrollPath = path;
  });

  async function handleLogout() {
    currentUser.set(null);
    await logout();
    goto(`${base}/login`);
  }

  function goBack() {
    window.history.back();
  }

  function goForward() {
    window.history.forward();
  }

  function isTyping(e: Event): boolean {
    const target = e.target as HTMLElement | null;
    if (!target) return false;
    const tag = target.tagName.toLowerCase();
    return tag === 'input' || tag === 'textarea' || tag === 'select' || target.isContentEditable;
  }

  function handleGlobalKeydown(e: KeyboardEvent) {
    if (isTyping(e)) {
      if (e.key === 'Escape') {
        (e.target as HTMLElement).blur();
      }
      return;
    }

    // Toggle Keyboard Shortcuts guide: '?'
    if (e.key === '?' || (e.shiftKey && e.key === '/')) {
      e.preventDefault();
      shortcutsModalOpen.update(v => !v);
      return;
    }

    // Toggle Sidebar: '[' or Cmd+B / Ctrl+B
    if (e.key === '[' || ((e.metaKey || e.ctrlKey) && (e.key === 'b' || e.key === 'B'))) {
      e.preventDefault();
      toggleSidebar(!isSidebarOpen);
      return;
    }

    // Focus Search: '/' or Cmd+K / Ctrl+K
    if (e.key === '/' || ((e.metaKey || e.ctrlKey) && (e.key === 'k' || e.key === 'K'))) {
      const folderSearch = document.querySelector('.folder-search-input') as HTMLInputElement | null;
      if (folderSearch) {
        e.preventDefault();
        folderSearch.focus();
        return;
      }
      const sidebarSearch = document.querySelector('.search-input') as HTMLInputElement | null;
      if (sidebarSearch) {
        e.preventDefault();
        if (!isSidebarOpen) toggleSidebar(true);
        sidebarSearch.focus();
        return;
      }
    }
  }

  onMount(() => {
    window.addEventListener('keydown', handleGlobalKeydown);
    return () => {
      window.removeEventListener('keydown', handleGlobalKeydown);
    };
  });

  function handleSearch(e: KeyboardEvent) {
    if (e.key === 'Enter' && searchQuery.trim()) {
      goto(`${base}/search?q=${encodeURIComponent(searchQuery.trim())}`);
    }
  }
</script>

<svelte:head>
  <title>hellomyphotos</title>
  <meta name="theme-color" content="#000000" />
  <link rel="manifest" href="{base}/manifest.webmanifest" />
</svelte:head>

<div class="app-layout">
  {#if $backendDown}
    <BackendDownPage />
  {:else}
  {#if routePath(page.url.pathname) !== '/login' && ($currentUser || routePath(page.url.pathname) !== '/')}
    {#if isSidebarOpen && windowWidth <= 768}
      <button class="sidebar-backdrop" aria-label="Close sidebar" onclick={() => toggleSidebar(false)} transition:fade={{duration: 200}}></button>
    {/if}

    <aside class="sidebar {isSidebarOpen === true ? 'force-open' : (isSidebarOpen === false ? 'force-close' : '')}">
      <div class="sidebar-header">
        <a href={$currentUser ? appPath('/folder') : base || '/'} class="sidebar-logo-link">
          <h1 class="sidebar-logo">
            <span>hello</span>
            <span>myphotos</span>
          </h1>
        </a>
      </div>
      
      {#if $currentUser}
        <div class="search-container">
          <div class="search-input-wrapper">
            {#if Boolean(navigating.to) && navigating.to?.url.pathname === '/search'}
              <Loader2 size={16} class="search-icon search-loading-spinner" />
            {:else}
              <Search size={16} class="search-icon" />
            {/if}
            <input
              type="text"
              placeholder="Smart Search..."
              aria-label="Smart Search"
              bind:value={searchQuery}
              onkeydown={handleSearch}
              class="search-input"
            />
          </div>
        </div>
      {/if}

      <nav class="sidebar-nav">
        {#if $currentUser}
          <a href="{base}/folder">Photos</a>
          <a href="{base}/people">People</a>
          <a href="{base}/timeline">Timeline</a>
          <a href="{base}/settings">Settings</a>
          {#if $currentUser?.role === 'admin' || $currentUser?.role === 'super_admin'}
            <a href="{base}/fastup">FastUp</a>
            <a href="{base}/admin">Admin</a>
          {/if}
        {:else}
          <a href="{base}/login">Login</a>
        {/if}
      </nav>

      <div class="sidebar-footer">
        <button class="icon-btn hide-sidebar-btn" onclick={() => toggleSidebar(false)} title="Hide sidebar ([)" style="margin-bottom: 1rem; width: 100%; display: flex; justify-content: flex-end; border: none; background: transparent; cursor: pointer;">
          <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="color: #a1a1aa;"><path d="m11 17-5-5 5-5"/><path d="m18 17-5-5 5-5"/></svg>
        </button>

        {#if $currentUser}
          <div class="user-info">
            <span class="user-name" title={$currentUser.name}>{$currentUser.name || 'Unknown'}</span>
            <button class="icon-btn logout-btn" onclick={handleLogout} title="Logout">
              <LogOut size={16} />
            </button>
          </div>
        {/if}
      </div>
    </aside>
  {/if}

  <main class="main-content {(routePath(page.url.pathname) === '/login' || (!$currentUser && routePath(page.url.pathname) === '/')) ? 'no-padding' : ''} {Boolean(navigating.to) ? 'is-navigating' : ''}">
    {#if Boolean(navigating.to)}
      <div class="nav-loading-bar"></div>
    {/if}

    {#if isAuthChecking && !routePath(page.url.pathname).startsWith('/share/') && routePath(page.url.pathname) !== '/login'}
      <div class="loading-overlay">
        <div class="spinner"></div>
      </div>
    {:else}
      <div class="slot-wrapper">
        {@render children()}
      </div>
    {/if}
    
    {#if $currentUser?.mustChangeCredentials}
      <MandatorySetupModal />
    {/if}

    {#if routePath(page.url.pathname) !== '/' && routePath(page.url.pathname) !== '/login' && !routePath(page.url.pathname).startsWith('/admin') && !routePath(page.url.pathname).startsWith('/fastup') && !routePath(page.url.pathname).startsWith('/settings')}
      {#key routePath(page.url.pathname)}
        <footer class="app-footer {routePath(page.url.pathname).startsWith('/folder') || routePath(page.url.pathname).startsWith('/share') ? 'animate-footer' : ''}">
          <p>
            {#if routePath(page.url.pathname).startsWith('/share/')}
              Shared with hellomyphotos, a webapp by <a href="https://kahmeng15.github.io" target="_blank" rel="noopener noreferrer">kahmeng</a>
            {:else}
              Hosted with hellomyphotos, a webapp by <a href="https://kahmeng15.github.io" target="_blank" rel="noopener noreferrer">kahmeng</a>
            {/if}
          </p>
          <p>Learn more about this app at <a href="https://kahmeng15.github.io/hellomyphotos" target="_blank" rel="noopener noreferrer">kahmeng15.github.io/hellomyphotos</a></p>
          <p>Got any feedback? Please submit <a href="https://kahmeng15.github.io/feedback" target="_blank" rel="noopener noreferrer">here</a>.</p>
        </footer>
      {/key}
    {/if}
  </main>

  {#if isSidebarOpen === false && routePath(page.url.pathname) !== '/login' && ($currentUser || routePath(page.url.pathname) !== '/')}
    <button class="floating-reopen-btn" transition:fly={{ x: -20, duration: 300, delay: 150 }} onclick={() => toggleSidebar(true)} title="Open sidebar ([)">
      <svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m13 17 5-5-5-5"/><path d="m6 17 5-5-5-5"/></svg>
    </button>
  {/if}

  <KeyboardShortcutsModal bind:show={$shortcutsModalOpen} />

  <Toast />
  {/if}
</div>

<style>
  .app-layout {
    display: flex;
    min-height: 100dvh;
    width: 100vw;
    overflow: hidden;
    position: relative;
  }
  
  .main-content {
    flex: 1;
    overflow-y: auto;
    padding: 24px;
    height: 100dvh;
    display: flex;
    flex-direction: column;
    box-sizing: border-box;
    position: relative;
  }

  .main-content.no-padding {
    padding: 0;
  }

  .slot-wrapper {
    flex: 1 0 auto;
    width: 100%;
    display: flex;
    flex-direction: column;
  }
  
  .sidebar {
    width: 250px;
    height: 100dvh;
    border-right: 1px solid var(--glass-border);
    background: var(--bg-color);
    display: flex;
    flex-direction: column;
    padding: 24px;
    flex-shrink: 0;
    transition: transform 0.3s ease, width 0.3s ease, padding 0.3s ease;
    transform: translateX(0);
    overflow: hidden;
  }

  .sidebar.force-close {
    width: 0;
    padding: 0;
    border: none;
    transform: translateX(-100%);
  }
  
  .sidebar-header {
    margin-bottom: 20px;
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
  }

  .sidebar-logo-link {
    text-decoration: none;
    color: inherit;
  }
  
  .sidebar-header h1,
  .sidebar-logo {
    display: flex;
    flex-direction: column;
    font-size: 1.85rem;
    font-weight: 700;
    line-height: 0.95;
    letter-spacing: -0.03em;
    color: var(--text-color);
    margin: 0;
  }
  
  .search-container {
    margin-bottom: 24px;
  }

  .search-input-wrapper {
    position: relative;
    display: flex;
    align-items: center;
    width: 100%;
  }

  :global(.search-icon) {
    position: absolute;
    left: 12px;
    color: #a1a1aa;
    pointer-events: none;
  }

  :global(.search-loading-spinner) {
    animation: spin 1s linear infinite;
    color: var(--accent-color);
  }

  @keyframes spin {
    from { transform: rotate(0deg); }
    to { transform: rotate(360deg); }
  }
  
  .search-input {
    width: 100%;
    padding: 10px 12px 10px 36px;
    border-radius: 8px;
    background: rgba(15, 23, 42, 0.6);
    border: 1px solid var(--glass-border);
    color: #e4e4e7;
    font-size: 0.9rem;
    box-sizing: border-box;
    transition: border-color 0.2s;
  }
  
  .search-input:focus {
    outline: none;
    border-color: var(--accent-color);
  }

  .sidebar-nav {
    display: flex;
    flex-direction: column;
    gap: 16px;
  }
  
  .sidebar-nav a {
    color: var(--text-color);
    text-decoration: none;
    font-size: 0.95rem;
    font-weight: 500;
  }
  
  .user-info {
    display: flex;
    flex-direction: row;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
    padding-top: 1rem;
    border-top: 1px solid rgba(255,255,255,0.1);
  }

  .user-name {
    font-size: 0.85rem;
    font-weight: 500;
    color: #e4e4e7;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    flex: 1;
  }

  .logout-btn {
    color: #a1a1aa;
    padding: 0.4rem;
    cursor: pointer;
    transition: color 0.2s, background-color 0.2s;
  }

  .logout-btn:hover {
    color: #ef4444;
    background: rgba(239, 68, 68, 0.1);
  }

  .sidebar-footer {
    margin-top: auto;
    display: flex;
    flex-direction: column;
  }

  .icon-btn {
    background: transparent;
    border: none;
    color: var(--text-color);
    cursor: pointer;
    padding: 4px;
    border-radius: 4px;
    display: flex;
    align-items: center;
    justify-content: center;
    transition: background-color 0.2s, opacity 0.2s;
  }

  .icon-btn:hover:not(:disabled) {
    background-color: rgba(255, 255, 255, 0.1);
  }

  .icon-btn:disabled {
    opacity: 0.3;
    cursor: not-allowed;
  }

  .floating-reopen-btn {
    position: absolute;
    bottom: 2rem;
    left: 2rem;
    background: var(--bg-color);
    border: 1px solid var(--glass-border);
    color: var(--text-color);
    border-radius: 50%;
    width: 48px;
    height: 48px;
    display: flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    box-shadow: 0 4px 12px rgba(0, 0, 0, 0.2);
    z-index: 100;
    transition: transform 0.2s, background-color 0.2s;
  }

  .floating-reopen-btn:hover {
    transform: scale(1.05);
    background-color: rgba(255, 255, 255, 0.05);
  }

  .app-footer {
    margin-top: auto;
    padding-top: 64px;
    padding-bottom: 24px;
    text-align: center;
    color: var(--text-color);
    opacity: 0.7;
    font-size: 0.875rem;
  }

  .app-footer p {
    margin: 4px 0;
  }

  .app-footer a {
    color: var(--text-color);
    text-decoration: underline;
    font-weight: 500;
    transition: opacity 0.2s;
  }

  .app-footer a:hover {
    opacity: 0.7;
  }

  @keyframes fadeInFooter {
    from { opacity: 0; transform: translateY(8px); }
    to { opacity: 0.7; transform: translateY(0); }
  }

  .app-footer.animate-footer {
    animation: fadeInFooter 0.4s ease both;
    animation-delay: 0.2s;
  }

  .nav-loading-bar {
    position: fixed;
    top: 0;
    left: 0;
    width: 100%;
    height: 3px;
    overflow: hidden;
    z-index: 9999;
    box-shadow: 0 0 10px rgba(99, 102, 241, 0.7);
  }

  .nav-loading-bar::after {
    content: '';
    display: block;
    width: 100%;
    height: 100%;
    background: linear-gradient(90deg, transparent 0%, var(--accent-color, #6366f1) 40%, #a855f7 70%, transparent 100%);
    animation: navBarSlide 0.8s ease infinite;
  }

  .main-content.is-navigating {
    opacity: 0.82;
    pointer-events: none;
    transition: opacity 0.15s ease;
  }

  @keyframes navBarSlide {
    0% { transform: translateX(-100%); }
    100% { transform: translateX(100%); }
  }


  
  .sidebar-backdrop {
    position: fixed;
    inset: 0;
    background: rgba(0, 0, 0, 0.6);
    backdrop-filter: blur(4px);
    z-index: 998;
    border: none;
    padding: 0;
    cursor: pointer;
  }

  @media (max-width: 768px) {
    .sidebar {
      position: fixed;
      top: 0;
      left: 0;
      z-index: 999;
      box-shadow: 4px 0 24px rgba(0,0,0,0.5);
      width: 250px;
      padding: 24px;
      border-right: 1px solid var(--glass-border);
      transform: translateX(-100%);
    }

    .sidebar.force-open {
      transform: translateX(0);
    }
    
    .sidebar.force-close {
      width: 250px;
      padding: 24px;
      border-right: 1px solid var(--glass-border);
      transform: translateX(-100%);
    }
    
    .floating-reopen-btn {
      bottom: 1.5rem;
      left: 1.5rem;
    }
  }
</style>
