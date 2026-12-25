<script lang="ts">
  import type { GrantAsk } from '../store.svelte';
  import { language, msg } from '../i18n.svelte';

  let { ask, onDecide, onHistory }: { ask: GrantAsk; onDecide: (approve: boolean) => void; onHistory: () => void } = $props();

  // Approve stays off for a moment after a request appears: a card swapped in just as a finger
  // lands must not be what it approves.
  const ARM_MS = 600;
  // Keyed on the id: the store hands a new `ask` object on every change around it.
  const id = $derived(ask.request.id);
  let armed = $state(false);
  $effect(() => {
    void id;
    armed = false;
    const timer = setTimeout(() => (armed = true), ARM_MS);
    return () => clearTimeout(timer);
  });

  let folded = $state(false);

  // The buttons must not take focus from the terminal, or the soft keyboard closes mid-reply.
  const keepFocus = (e: Event) => e.preventDefault();
</script>

<div class="card" role="group" aria-label={msg().app.grantAsk.title} data-testid="grant-ask">
  {#if folded}
    <div class="line">
      <span class="title">🔐 {msg().app.grantAsk.waiting}</span>
      <button type="button" class="small" onpointerdown={keepFocus} onclick={() => (folded = false)}>{msg().app.grantAsk.show}</button>
    </div>
  {:else}
    <div class="line">
      <span class="title">🔐 {msg().app.grantAsk.title}</span>
      <button type="button" class="small" onpointerdown={keepFocus} onclick={() => (folded = true)}>{msg().app.grantAsk.hide}</button>
    </div>
    <p class="what">{msg().app.grantAsk.grant(ask.request.label, ask.request.role, ask.request.minutes)}</p>
    <p class="said">{msg().app.grantAsk.askedAt(new Date(ask.request.askedAt).toLocaleString(language(), { dateStyle: 'short', timeStyle: 'short' }))}</p>
    <p class="said">{msg().app.grantAsk.reason}</p>
    <blockquote class="reason" data-testid="grant-reason">{ask.request.reason}</blockquote>
    <div class="actions">
      <button type="button" class="history" onclick={onHistory}>{msg().app.grantAsk.history}</button>
      <span class="spacer"></span>
      <button type="button" class="deny" disabled={ask.deciding} onpointerdown={keepFocus} onclick={() => onDecide(false)}>{msg().app.grantAsk.deny}</button>
      <button type="button" class="approve" disabled={ask.deciding || !armed} onpointerdown={keepFocus} onclick={() => onDecide(true)}>{msg().app.grantAsk.approve}</button>
    </div>
  {/if}
</div>

<style>
  .card {
    padding: 0.6rem 0.8rem;
    border-radius: 10px;
    background: #16222e;
    border: 1px solid #3b82c4;
    color: #eee;
    box-shadow: 0 6px 24px rgba(0, 0, 0, 0.55);
    font-size: 0.9rem;
    overflow-wrap: anywhere;
  }
  .line { display: flex; align-items: center; gap: 0.5rem; }
  .title { flex: 1; font-weight: 600; }
  p { margin: 0.3rem 0 0; }
  .said { color: #bbb; font-size: 0.8rem; }
  .reason {
    margin: 0.3rem 0 0.6rem;
    padding: 0.4rem 0.6rem;
    border-left: 3px solid #555;
    background: #0f171f;
    color: #ccc;
    font-family: ui-monospace, monospace;
    font-size: 0.8rem;
    white-space: pre-wrap;
    max-height: 6em;
    overflow-y: auto;
  }
  .actions { display: flex; align-items: center; gap: 0.5rem; }
  .spacer { flex: 1; }
  button {
    min-height: 40px;
    padding: 0 0.9rem;
    border-radius: 6px;
    border: 1px solid #555;
    background: #222;
    color: #eee;
    font-size: 0.9rem;
    touch-action: manipulation;
  }
  .small { min-height: 32px; padding: 0 0.6rem; font-size: 0.8rem; }
  .approve { background: #1f4f2e; border-color: #3fa75f; }
  button:disabled { opacity: 0.5; }
</style>
