<script lang="ts">
  import { groupProjectChips, type ProjectChip } from '../core/project-chips';
  import { msg } from '../i18n.svelte';

  let {
    chips,
    picked,
    ontoggle,
    onfolder,
    onclear,
  }: {
    chips: ProjectChip[];
    picked: readonly string[];
    ontoggle: (label: string) => void;
    onfolder: (folder: string) => void;
    onclear: () => void;
  } = $props();

  const groups = $derived(groupProjectChips(chips));
  const anyPicked = $derived(chips.some((c) => picked.includes(c.label)));
</script>

{#if chips.length > 1}
  <div class="chips" role="group" aria-label={msg().home.projectChipsGroup}>
    <button type="button" class="chip" aria-pressed={!anyPicked} aria-label={msg().home.allProjectsLabel} onclick={onclear}>
      {msg().home.allProjects}
    </button>
    {#each groups as group (group.folder)}
      <div class="group" class:headed={group.folder !== null}>
        {#if group.folder !== null}
          <button
            type="button"
            class="folder"
            aria-pressed={group.chips.every((c) => picked.includes(c.label))}
            aria-label={msg().home.showFolder(group.folder)}
            onclick={() => onfolder(group.folder!)}
          >{group.folder}/</button>
        {/if}
        {#each group.chips as chip (chip.label)}
          <button
            type="button"
            class="chip"
            aria-pressed={picked.includes(chip.label)}
            aria-label={msg().home.showProject(chip.label)}
            style:--project={chip.color}
            onclick={() => ontoggle(chip.label)}
          >
            <span class="dot" aria-hidden="true"></span>{chip.name}
          </button>
        {/each}
      </div>
    {/each}
  </div>
{/if}

<style>
  .chips { display: flex; flex-direction: column; align-items: flex-start; gap: 0.35rem; margin-top: 0.5rem; }
  .group { display: flex; flex-wrap: wrap; gap: 0.35rem; }
  /* Chips that wrap stay indented, so the folder names stand out down the left edge. */
  .group.headed { padding-inline-start: 0.9rem; }
  .folder {
    min-height: 32px;
    margin-inline-start: -0.9rem;
    padding: 0.2rem 0.3rem 0.2rem 0;
    border: 0;
    background: none;
    color: var(--text-dim);
    font: inherit;
    font-size: 0.8rem;
    font-weight: 600;
    max-width: 100%;
    overflow-wrap: anywhere;
    text-align: start;
    touch-action: manipulation;
  }
  .folder[aria-pressed='true'] { color: var(--text); text-decoration: underline; text-underline-offset: 0.25em; }
  .chip {
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    min-height: 32px;
    padding: 0.2rem 0.55rem;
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
