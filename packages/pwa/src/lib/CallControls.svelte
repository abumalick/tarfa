<script lang="ts">
  // A voice call under way: its clock, mute, loudspeaker and hang-up.
  import type { CallView } from '../core/phone-call';
  import { msg } from '../i18n.svelte';

  let { call, onMute, onSpeaker, onHangUp }: { call: CallView; onMute: () => void; onSpeaker: () => void; onHangUp: () => void } = $props();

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
    <span class="status" role="timer" aria-label={msg().call.on(clock)}><span class="dot" class:muted={call.muted} aria-hidden="true"></span>{clock}{#if call.muted && call.speaker === null}<span class="note">{msg().call.muted}</span>{/if}</span>
    <button type="button" aria-label={call.muted ? msg().call.unmute : msg().call.mute} aria-pressed={call.muted} onpointerdown={keepFocus} onclick={onMute}><span class="mic" class:off={call.muted}>🎙️</span></button>
    {#if call.speaker !== null}<button type="button" class:active={call.speaker} aria-label={msg().call.speaker} aria-pressed={call.speaker} onpointerdown={keepFocus} onclick={onSpeaker}>🔊</button>{/if}
  {/if}
  <button type="button" class="hang-up" onpointerdown={keepFocus} aria-label={msg().call.hangUp} onclick={onHangUp}
    ><svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z" /></svg></button>
</div>

<style>
  .call {
    align-self: center;
    display: flex;
    align-items: center;
    gap: 0.35rem;
    max-width: 100%;
    box-sizing: border-box;
    padding: 0.25rem 0.25rem 0.25rem 0.75rem;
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
    display: grid;
    place-items: center;
    width: 2.75rem;
    height: 2.75rem;
    padding: 0;
    border: 1px solid var(--border);
    border-radius: 999px;
    background: var(--surface-press);
    color: var(--text);
    font: inherit;
    touch-action: manipulation;
    -webkit-tap-highlight-color: transparent;
  }
  .mic { position: relative; display: inline-block; }
  .mic.off::after {
    content: '';
    position: absolute;
    top: 50%;
    left: 50%;
    width: 1.6rem;
    height: 3px;
    border-radius: 2px;
    background: #ff453a;
    box-shadow: 0 0 0 1.5px var(--surface-press);
    transform: translate(-50%, -50%) rotate(-45deg);
  }
  .active { border-color: var(--accent); background: var(--accent); }
  .hang-up { border-color: #c62828; background: #c62828; }
  .hang-up svg { fill: #fff; transform: rotate(135deg); }
</style>
