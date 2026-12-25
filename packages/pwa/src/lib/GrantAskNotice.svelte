<script lang="ts">
  import type { TarfaStore } from '../store.svelte';
  import { msg } from '../i18n.svelte';

  let { store }: { store: TarfaStore } = $props();
</script>

{#if store.grantAsks.length > 0}
  <div class="asks">
    {#each store.grantAsks as ask (`${ask.machineId} ${ask.request.id}`)}
      <div class="ask" role="alertdialog" tabindex="-1" aria-label={msg().app.grantAsk.asks(ask.workspace, ask.machine)}>
        <p class="who">🔐 {msg().app.grantAsk.asks(ask.workspace, ask.machine)}</p>
        <p class="what">{msg().app.grantAsk.grant(ask.request.label, ask.request.role, ask.request.minutes)}</p>
        <p class="said">{msg().app.grantAsk.reason}</p>
        <blockquote class="reason" data-testid="grant-reason">{ask.request.reason}</blockquote>
        <div class="actions">
          <button type="button" class="deny" disabled={ask.deciding} onclick={() => store.decideGrant(ask, false)}>{msg().app.grantAsk.deny}</button>
          <button type="button" class="approve" disabled={ask.deciding} onclick={() => store.decideGrant(ask, true)}>{msg().app.grantAsk.approve}</button>
        </div>
      </div>
    {/each}
  </div>
{/if}

<style>
  .asks {
    position: fixed;
    left: 0.75rem;
    right: 0.75rem;
    top: calc(0.75rem + env(safe-area-inset-top));
    max-width: 720px;
    margin: 0 auto;
    display: grid;
    gap: 0.5rem;
    z-index: 12;
  }
  .ask {
    padding: 0.7rem 0.8rem;
    border-radius: 8px;
    background: #16222e;
    border: 1px solid #3b82c4;
    color: #eee;
    box-shadow: 0 4px 16px rgba(0, 0, 0, 0.4);
    font-size: 0.9rem;
    overflow-wrap: anywhere;
  }
  p { margin: 0 0 0.3rem; }
  .who { font-weight: 600; }
  .said { color: #bbb; font-size: 0.8rem; }
  .reason {
    margin: 0 0 0.6rem;
    padding: 0.4rem 0.6rem;
    border-left: 3px solid #555;
    background: #0f171f;
    color: #ccc;
    font-family: ui-monospace, monospace;
    font-size: 0.8rem;
    white-space: pre-wrap;
    max-height: 7.5em;
    overflow-y: auto;
  }
  .actions { display: flex; justify-content: flex-end; gap: 0.5rem; }
  button {
    min-width: 6rem;
    min-height: 40px;
    border-radius: 6px;
    border: 1px solid #555;
    background: #222;
    color: #eee;
    font-size: 0.9rem;
    touch-action: manipulation;
  }
  .approve { background: #1f4f2e; border-color: #3fa75f; }
  button:disabled { opacity: 0.5; }
</style>
