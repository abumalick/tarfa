<script lang="ts">
  import type { SpotlightChip } from '../core/spotlight';
  import { msg } from '../i18n.svelte';

  let {
    chips,
    spotlight,
    ontoggle,
  }: { chips: SpotlightChip[]; spotlight: string | null; ontoggle: (label: string) => void } = $props();
</script>

{#if chips.length > 1}
  <div class="chips" role="group" aria-label={msg().home.spotlightGroup}>
    {#each chips as chip (chip.label)}
      <button
        type="button"
        class="chip"
        aria-pressed={spotlight === chip.label}
        aria-label={msg().home.spotlight(chip.label)}
        style:--project={chip.color}
        onclick={() => ontoggle(chip.label)}
      >
        <span class="dot" aria-hidden="true"></span>{chip.label}
      </button>
    {/each}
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
    touch-action: manipulation;
  }
  .chip[aria-pressed='true'] { border-color: var(--project); background: var(--surface-press); }
  .dot { width: 0.55rem; height: 0.55rem; border-radius: 50%; background: var(--project); flex: 0 0 auto; }
</style>
