<script lang="ts">
  // A voice call under way. Over the terminal's top, not its bottom like the read-aloud player:
  // Claude's questions and permission prompts are answered on screen during a call, down there.
  import type { CallView } from '../core/phone-call';
  import { msg } from '../i18n.svelte';

  let { call, onMute, onHangUp }: { call: CallView; onMute: () => void; onHangUp: () => void } = $props();

  let now = $state(Date.now());
  $effect(() => {
    const tick = setInterval(() => (now = Date.now()), 500);
    return () => clearInterval(tick);
  });
  const seconds = $derived(call.since === null ? 0 : Math.max(0, Math.floor((now - call.since) / 1000)));
  const clock = $derived(`${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`);

  const keepFocus = (e: Event) => e.preventDefault();
</script>

<div class="call" role="region" aria-label={msg().call.region}>
  {#if call.state === 'connecting'}
    <span class="status" role="status">{msg().call.connecting}</span>
  {:else}
    <span class="status" role="timer" aria-label={msg().call.on(clock)}><span class="dot" class:muted={call.muted} aria-hidden="true"></span>{clock}{#if call.muted}<span class="note">{msg().call.muted}</span>{/if}</span>
    <button type="button" aria-label={call.muted ? msg().call.unmute : msg().call.mute} aria-pressed={call.muted} onpointerdown={keepFocus} onclick={onMute}>{call.muted ? '🔇' : '🎙️'}</button>
  {/if}
  <button type="button" class="hang-up" onpointerdown={keepFocus} onclick={onHangUp}>{msg().call.hangUp}</button>
</div>

<style>
  .call {
    align-self: center;
    display: flex;
    align-items: center;
    gap: 0.5rem;
    max-width: 100%;
    box-sizing: border-box;
    padding: 0.35rem 0.35rem 0.35rem 0.9rem;
    border: 1px solid var(--border);
    border-radius: 999px;
    background: var(--surface);
    color: var(--text);
    box-shadow: 0 4px 16px rgba(0, 0, 0, 0.35);
    touch-action: manipulation;
  }
  .status { display: flex; align-items: center; gap: 0.5rem; font-variant-numeric: tabular-nums; white-space: nowrap; }
  .dot { width: 8px; height: 8px; border-radius: 50%; background: #34c759; }
  .dot.muted { background: var(--border); }
  .note { font-size: 13px; opacity: 0.75; }
  button {
    min-width: 2.75rem;
    height: 2.75rem;
    padding: 0 0.6rem;
    border: 1px solid var(--border);
    border-radius: 999px;
    background: var(--surface-press);
    color: var(--text);
    font: inherit;
    touch-action: manipulation;
    -webkit-tap-highlight-color: transparent;
  }
  .hang-up { padding: 0 1rem; border-color: #c62828; background: #c62828; color: #fff; font-weight: 600; white-space: nowrap; }
</style>
