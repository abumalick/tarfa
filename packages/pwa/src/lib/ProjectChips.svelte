<script lang="ts">
  import type { ProjectChip } from '../core/project-chips';
  import { msg } from '../i18n.svelte';

  let {
    chips,
    picked,
    ontoggle,
    onclear,
  }: { chips: ProjectChip[]; picked: readonly string[]; ontoggle: (label: string) => void; onclear: () => void } = $props();

  const anyPicked = $derived(chips.some((c) => picked.includes(c.label)));
</script>

{#if chips.length > 1}
  <div class="chips" role="group" aria-label={msg().home.projectChipsGroup}>
    <button type="button" class="chip" aria-pressed={!anyPicked} aria-label={msg().home.allProjectsLabel} onclick={onclear}>
      {msg().home.allProjects}
    </button>
    {#each chips as chip (chip.label)}
      <button
        type="button"
        class="chip"
        aria-pressed={picked.includes(chip.label)}
        aria-label={msg().home.showProject(chip.label)}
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
    max-width: 100%;
    overflow-wrap: anywhere;
    text-align: start;
    touch-action: manipulation;
  }
  .chip[aria-pressed='true'] { border-color: var(--project, var(--text)); background: var(--surface-press); }
  .dot { width: 0.55rem; height: 0.55rem; border-radius: 50%; background: var(--project); flex: 0 0 auto; }
</style>
