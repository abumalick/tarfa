<script lang="ts">
  import type { GrantHistoryEntry } from '@tarfa/contracts';
  import { language, msg } from '../i18n.svelte';

  let { entries, onClose }: { entries: GrantHistoryEntry[] | null; onClose: () => void } = $props();

  const when = (iso: string) => new Date(iso).toLocaleString(language(), { dateStyle: 'short', timeStyle: 'short' });

  function outcome(entry: Extract<GrantHistoryEntry, { kind: 'request' }>): string {
    const t = msg().app.grantHistory;
    switch (entry.outcome) {
      case 'waiting':
        return t.waiting;
      case 'approved':
        return t.approved(entry.until ? when(entry.until) : '?');
      case 'denied':
        return t.denied;
      case 'failed':
        return t.failed;
      case 'dropped':
        return t.dropped;
    }
  }
</script>

<svelte:window onkeydown={(e) => { if (e.key === 'Escape') onClose(); }} />

<button type="button" class="scrim" aria-label={msg().app.dismiss} tabindex="-1" onclick={onClose}></button>
<div class="panel" role="dialog" aria-modal="true" aria-label={msg().app.grantHistory.title}>
  <div class="head">
    <h2>{msg().app.grantHistory.title}</h2>
    <button type="button" onclick={onClose}>{msg().app.grantHistory.close}</button>
  </div>
  {#if entries === null}
    <p class="note">{msg().app.grantHistory.loading}</p>
  {:else if entries.length === 0}
    <p class="note">{msg().app.grantHistory.empty}</p>
  {:else}
    <ol>
      {#each entries as entry, i (i)}
        {#if entry.kind === 'request'}
          <li class="request" data-outcome={entry.outcome}>
            <span class="time">{when(entry.askedAt)}</span>
            <span class="what">🔐 {msg().app.grantHistory.asked(entry.label, entry.minutes)}</span>
            <blockquote data-testid="history-reason">{entry.reason}</blockquote>
            <span class="outcome">{outcome(entry)}{entry.decidedAt ? ` (${msg().app.grantHistory.decided(when(entry.decidedAt))})` : ''}</span>
          </li>
        {:else}
          <li class="run">
            <span class="time">{when(entry.at)}</span>
            <span class="what">▶ {msg().app.grantHistory.ran} <code>{entry.grant} {entry.command.join(' ')}</code></span>
            {#if entry.stdin}<pre>{entry.stdin}</pre>{/if}
            <span class="outcome">{typeof entry.code === 'number' ? msg().app.grantHistory.exit(entry.code) : msg().app.grantHistory.noEnd}</span>
          </li>
        {/if}
      {/each}
    </ol>
  {/if}
</div>

<style>
  .scrim { position: fixed; inset: 0; z-index: 30; border: 0; padding: 0; background: rgba(0, 0, 0, 0.5); }
  .panel {
    position: fixed;
    inset: calc(0.75rem + env(safe-area-inset-top)) 0.75rem 0.75rem;
    max-width: 720px;
    margin: 0 auto;
    z-index: 31;
    display: flex;
    flex-direction: column;
    background: #111;
    border: 1px solid #333;
    border-radius: 10px;
    color: #eee;
    overflow: hidden;
  }
  .head { display: flex; align-items: center; justify-content: space-between; padding: 0.6rem 0.8rem; border-bottom: 1px solid #333; }
  h2 { margin: 0; font-size: 1rem; }
  .head button { min-height: 36px; padding: 0 0.8rem; border-radius: 6px; border: 1px solid #555; background: #222; color: #eee; }
  .note { padding: 0.8rem; color: #bbb; }
  ol { list-style: none; margin: 0; padding: 0.4rem 0.8rem; overflow-y: auto; }
  li { display: flex; flex-direction: column; gap: 0.2rem; padding: 0.5rem 0; border-bottom: 1px solid #222; font-size: 0.85rem; overflow-wrap: anywhere; }
  .time { color: #888; font-size: 0.75rem; }
  .what { font-weight: 600; }
  blockquote, pre {
    margin: 0;
    padding: 0.3rem 0.5rem;
    border-left: 3px solid #555;
    background: #0f171f;
    color: #ccc;
    font-family: ui-monospace, monospace;
    font-size: 0.8rem;
    white-space: pre-wrap;
    max-height: 8em;
    overflow-y: auto;
  }
  .outcome { color: #bbb; }
  [data-outcome='approved'] .outcome { color: #6fcf8f; }
  [data-outcome='denied'] .outcome, [data-outcome='failed'] .outcome { color: #e08080; }
  [data-outcome='waiting'] .outcome { color: #e0c060; }
</style>
