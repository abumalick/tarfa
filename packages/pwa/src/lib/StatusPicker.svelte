<script lang="ts">
  import type { ProjectStage, WorkspaceStatus } from '@tarfa/contracts';
  import { STATUS_LABELS, STATUS_ORDER } from './workspace-status-display';
  import { msg } from '../i18n.svelte';

  // `stages` is given only for an agent that takes `setStage`: the picker then splits in two, a
  // stage pill over the project's stages and an activity pill (Seen is a manual `idle`).
  let {
    status,
    label,
    onSelect,
    stages,
    stage,
    onStage,
  }: {
    status: WorkspaceStatus;
    label?: string;
    onSelect: (s: WorkspaceStatus) => void;
    stages?: readonly ProjectStage[];
    stage?: string;
    onStage?: (name: string) => void;
  } = $props();

  const activity = $derived([
    { status: 'needs-feedback' as const, label: STATUS_LABELS['needs-feedback'] },
    { status: 'working' as const, label: STATUS_LABELS.working },
    { status: 'idle' as const, label: msg().status.seen },
    { status: 'needs-hands' as const, label: STATUS_LABELS['needs-hands'] },
    { status: 'parked' as const, label: msg().status.park },
  ]);

  const shown = $derived(label ?? STATUS_LABELS[status]);
  let open = $state<false | 'status' | 'stage' | 'activity'>(false);

  // Buttons must not steal focus from the terminal, or the soft keyboard closes.
  const keepFocus = (e: Event) => e.preventDefault();

  const toggle = (menu: 'status' | 'stage' | 'activity') => (open = open === menu ? false : menu);

  function choose(next: WorkspaceStatus) {
    open = false;
    onSelect(next);
  }

  function chooseStage(name: string) {
    open = false;
    onStage?.(name);
  }
</script>

<svelte:window onkeydown={(e) => { if (e.key === 'Escape') open = false; }} />

{#if stages}
  <div class="pair">
    {#if stages.length > 0}
      <div class="picker">
        <button
          type="button"
          class="pill"
          class:unset={!stage}
          data-kind={stages.find((o) => o.name === stage)?.kind}
          aria-haspopup="listbox"
          aria-expanded={open === 'stage'}
          aria-label={msg().status.stagePill(stage ?? msg().status.noStage)}
          onpointerdown={keepFocus}
          onclick={() => toggle('stage')}
        >{stage ?? msg().status.stageSection}</button>
        {#if open === 'stage'}
          <button type="button" class="backdrop" aria-label={msg().status.closeMenu} onclick={() => (open = false)}></button>
          <ul class="menu" role="listbox" aria-label={msg().status.setStage}>
            {#each stages as option (option.name)}
              <li>
                <button
                  type="button"
                  role="option"
                  aria-selected={option.name === stage}
                  class:current={option.name === stage}
                  onpointerdown={keepFocus}
                  onclick={() => chooseStage(option.name)}
                >
                  <span class="dot" data-kind={option.kind} aria-hidden="true">●</span>
                  {option.name}
                </button>
              </li>
            {/each}
          </ul>
        {/if}
      </div>
    {/if}
    <div class="picker">
      <button
        type="button"
        class="pill"
        data-status={status}
        aria-haspopup="listbox"
        aria-expanded={open === 'activity'}
        aria-label={msg().status.activityPill(shown)}
        onpointerdown={keepFocus}
        onclick={() => toggle('activity')}
      >{shown}</button>
      {#if open === 'activity'}
        <button type="button" class="backdrop" aria-label={msg().status.closeMenu} onclick={() => (open = false)}></button>
        <ul class="menu" role="listbox" aria-label={msg().status.setActivity}>
          {#each activity as option (option.status)}
            <li>
              <button
                type="button"
                role="option"
                aria-selected={option.status === status}
                class:current={option.status === status}
                onpointerdown={keepFocus}
                onclick={() => choose(option.status)}
              >
                <span class="dot" data-status={option.status} aria-hidden="true">●</span>
                {option.label}
              </button>
            </li>
          {/each}
        </ul>
      {/if}
    </div>
  </div>
{:else}
<div class="picker">
  <button
    type="button"
    class="pill"
    data-status={status}
    aria-haspopup="listbox"
    aria-expanded={open === 'status'}
    aria-label={msg().status.pill(shown)}
    onpointerdown={keepFocus}
    onclick={() => toggle('status')}
  >{shown}</button>

  {#if open === 'status'}
    <button type="button" class="backdrop" aria-label={msg().status.closeMenu} onclick={() => (open = false)}></button>
    <ul class="menu" role="listbox" aria-label={msg().status.setStatus}>
      {#each STATUS_ORDER as option (option)}
        <li>
          <button
            type="button"
            role="option"
            aria-selected={option === status}
            data-status={option}
            class:current={option === status}
            onpointerdown={keepFocus}
            onclick={() => choose(option)}
          >
            <span class="dot" data-status={option} aria-hidden="true">●</span>
            {STATUS_LABELS[option]}
          </button>
        </li>
      {/each}
    </ul>
  {/if}
</div>
{/if}

<style>
  .picker { position: relative; flex: 0 0 auto; }
  .pair { display: flex; gap: 0.4rem; flex: 0 0 auto; }
  .pill.unset { color: var(--text-dim); font-weight: 400; }
  .pill {
    height: 44px;
    min-width: 44px;
    padding: 0 0.7rem;
    display: grid;
    place-items: center;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--surface);
    font-size: 0.85rem;
    font-weight: 600;
    line-height: 1;
    white-space: nowrap;
    touch-action: manipulation;
  }
  .pill:active { background: var(--surface-press); }
  /* The backdrop is a transparent full-screen catcher so an outside tap closes the menu. */
  .backdrop {
    position: fixed;
    inset: 0;
    z-index: 20;
    border: 0;
    background: transparent;
    padding: 0;
  }
  .menu {
    position: absolute;
    top: calc(100% + 4px);
    right: 0;
    z-index: 21;
    margin: 0;
    padding: 0.25rem;
    list-style: none;
    min-width: 11rem;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.4);
  }
  .menu button {
    width: 100%;
    display: flex;
    align-items: center;
    gap: 0.5rem;
    padding: 0.6rem 0.6rem;
    border: 0;
    border-radius: calc(var(--radius) - 2px);
    background: transparent;
    color: var(--text);
    font-size: 0.95rem;
    text-align: left;
    touch-action: manipulation;
  }
  .menu button:active { background: var(--surface-press); }
  .menu button.current { background: var(--surface-press); }
  .dot { font-size: 0.7rem; }
  [data-kind='active'] { color: var(--accent); }
  [data-kind='waiting'] { color: var(--warn); }
  [data-kind='done'] { color: var(--ok); }

  /* Status palette, scoped to this component. Colors the pill text and the menu dots; the
     option rows keep neutral text (".menu button" wins on specificity) so only the dot
     carries the color. Mirrors the list badge palette in WorkspaceList. */
  [data-status='needs-feedback'] { color: var(--attention); }
  [data-status='needs-hands'] { color: var(--hands); }
  [data-status='finished'] { color: var(--ok); }
  [data-status='working'] { color: var(--accent); }
  [data-status='review'] { color: var(--warn); }
  [data-status='blocked'] { color: var(--danger); }
  [data-status='idle'] { color: var(--idle); }
  [data-status='parked'] { color: var(--text-dim); }
</style>
