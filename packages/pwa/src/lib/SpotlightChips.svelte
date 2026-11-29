<script lang="ts">
  import type { SpotlightChip } from '../core/spotlight';
  import { msg } from '../i18n.svelte';

  let {
    chips,
    spotlight,
    ontoggle,
    onclear,
  }: { chips: SpotlightChip[]; spotlight: readonly string[]; ontoggle: (label: string) => void; onclear: () => void } = $props();

  const anyLit = $derived(chips.some((c) => spotlight.includes(c.label)));
</script>

{#if chips.length > 1}
  <div class="chips" role="group" aria-label={msg().home.spotlightGroup}>
    {#each chips as chip (chip.label)}
      <button
        type="button"
        class="chip"
        aria-pressed={spotlight.includes(chip.label)}
        aria-label={msg().home.spotlight(chip.label)}
        style:--project={chip.color}
        onclick={() => ontoggle(chip.label)}
      >
        <span class="dot" aria-hidden="true"></span>{chip.label}
      </button>
    {/each}
    {#if anyLit}
      <button type="button" class="chip clear" aria-label={msg().home.spotlightClearLabel} onclick={onclear}>
        <span aria-hidden="true">✕</span>{msg().home.spotlightClear}
      </button>
    {/if}
  </div>
{/if}

<style>
  .chips { display: flex; flex-wrap: wrap; gap: 0.35rem; margin-top: 0.5rem; }
  .chip {
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    min-height: 32px;
    padding: 0.2rem 0.7rem;
    border: 1px solid var(--border);
    border-radius: 999px;
    background: var(--surface);
    color: var(--text);
    font: inherit;
    font-size: 0.8rem;
    max-width: 100%;
    overflow-wrap: anywhere;
    text-align: start;
    touch-action: manipulation;
  }
  .chip[aria-pressed='true'] { border-color: var(--project); background: var(--surface-press); }
  .clear { color: var(--text-dim); }
  .dot { width: 0.55rem; height: 0.55rem; border-radius: 50%; background: var(--project); flex: 0 0 auto; }
</style>
