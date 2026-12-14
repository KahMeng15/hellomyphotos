<script lang="ts">
  import { fade } from 'svelte/transition';
  import { backendDownSince, backendDownStatus, checkBackendReachability } from '$lib/stores/backendDown';
  import RefreshCw from '@lucide/svelte/icons/refresh-cw';

  const NOTIFY_AFTER_MS = 60_000;

  const adminEmail = 'kmeng.work@gmail.com';

  let downForMs = $state(0);

  $effect(() => {
    const since = $backendDownSince;
    if (!since) return;
    const tick = () => {
      downForMs = Date.now() - since;
      timer = setTimeout(tick, 1000);
    };
    let timer = setTimeout(tick, 1000);
    downForMs = Date.now() - since;
    return () => clearTimeout(timer);
  });

  const showNotify = $derived(downForMs >= NOTIFY_AFTER_MS);
  const minutesDown = $derived(Math.floor(downForMs / 60_000));

  const statusCode = $derived($backendDownStatus);
  // Pure network failure vs. an HTTP error response from the backend/proxy
  const isNetworkFailure = $derived(statusCode === null);

  // Meme image matches the failure type — httpmemes.com serves one per status code
  const memeSrc = $derived(
    isNetworkFailure ? 'https://httpmemes.com/502.jpg' : `https://httpmemes.com/${statusCode}.jpg`
  );
  const memeAlt = $derived(isNetworkFailure ? '502 Bad Gateway meme' : `${statusCode} error meme`);

  const jargon = $derived(
    isNetworkFailure
      ? 'For the technical jargon: the backend server is unreachable — requests are not getting any response at all (502 Bad Gateway). Once the dev has fixed it, hit refresh below to get back in.'
      : `For the technical jargon: the backend server responded with an HTTP ${statusCode} error. Once the dev has fixed it, hit refresh below to get back in.`
  );

  const mailtoHref = $derived(
    adminEmail
      ? `mailto:${adminEmail}?subject=${encodeURIComponent('hellomyphotos backend is down')}&body=${encodeURIComponent(`The backend has been failing since ${new Date($backendDownSince ?? Date.now()).toLocaleString()} (about ${minutesDown} minute${minutesDown === 1 ? '' : 's'} now). ${isNetworkFailure ? 'The server is completely unreachable.' : `It responds with HTTP ${statusCode}.`}`)}`
      : null
  );

  let checking = $state(false);

  async function handleRefresh() {
    checking = true;
    await checkBackendReachability();
    // If it's still down we stay on this page and re-enable the button
    checking = false;
  }
</script>

<div class="backend-down-page" transition:fade={{ duration: 200 }}>
  <div class="card">
    <img
      src={memeSrc}
      alt={memeAlt}
      class="meme"
      loading="eager"
      onerror={(e) => { (e.currentTarget as HTMLImageElement).style.display = 'none'; }}
    />
    <h1>This is bad. Very bad.</h1>
    <p class="lead">
      The app dev is probably trying to fix it right now.
      Please give them some time to rectify this issue.
    </p>
    <p class="jargon">{jargon}</p>

    <button class="btn refresh-btn" onclick={handleRefresh} disabled={checking}>
      <RefreshCw size={16} class={checking ? 'spin' : ''} />
      {checking ? 'Checking…' : 'Refresh'}
    </button>

    {#if showNotify}
      <div class="notify" transition:fade={{ duration: 300 }}>
        <p>The server has been down for {minutesDown} minute{minutesDown === 1 ? '' : 's'} now. If it has been like this for quite some time, please notify the app admin about the outage.</p>
        {#if mailtoHref}
          <a class="btn notify-btn" href={mailtoHref}>Notify the admin by email</a>
        {/if}
      </div>
    {/if}

  </div>
</div>

<style>
  .backend-down-page {
    position: fixed;
    inset: 0;
    z-index: 9999;
    background: var(--bg-color, #0b0b12);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 24px;
    overflow-y: auto;
  }

  .card {
    max-width: 560px;
    width: 100%;
    text-align: center;
    color: var(--text-color, #e4e4e7);
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 16px;
    margin: auto;
  }

  .meme {
    max-width: 100%;
    max-height: 40vh;
    border-radius: 12px;
    box-shadow: 0 8px 30px rgba(0, 0, 0, 0.4);
  }

  h1 {
    font-size: 1.6rem;
    font-weight: 700;
    margin: 0;
  }

  .lead {
    font-size: 1rem;
    margin: 0;
  }

  .jargon {
    font-size: 0.875rem;
    opacity: 0.75;
    margin: 0;
  }

  .notify {
    background: rgba(239, 68, 68, 0.08);
    border: 1px solid rgba(239, 68, 68, 0.35);
    border-radius: 10px;
    padding: 14px 18px;
    font-size: 0.9rem;
    display: flex;
    flex-direction: column;
    gap: 10px;
    align-items: center;
  }

  .btn {
    display: inline-block;
    padding: 8px 16px;
    border-radius: 8px;
    background: #ef4444;
    color: #fff;
    text-decoration: none;
    font-weight: 600;
    font-size: 0.875rem;
    transition: background-color 0.2s;
  }

  .btn:hover:not(:disabled) {
    background: #dc2626;
  }

  .refresh-btn {
    display: inline-flex;
    align-items: center;
    gap: 8px;
  }

  .refresh-btn:disabled {
    opacity: 0.6;
    cursor: wait;
    transform: none;
  }

  :global(.spin) {
    animation: spin 1s linear infinite;
  }

  @keyframes spin {
    from { transform: rotate(0deg); }
    to { transform: rotate(360deg); }
  }

</style>
