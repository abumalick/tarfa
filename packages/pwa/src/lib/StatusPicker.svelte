<script lang="ts">
  import type { ProjectStage, WorkspaceStage, WorkspaceStatus } from '@tarfa/contracts';
  import { STATUS_LABELS } from './workspace-status-display';
  import { msg } from '../i18n.svelte';

  // The activity pill is always there. `stages` is given only with the stages view on and an
  // agent that takes `setStage`: a stage pill over the project's stages then sits before it.
  let {
    status,
    label,
    onSelect,
    stages,
    stage,
    onStage,
    waiting = false,
    canWait = false,
  }: {
    status: WorkspaceStatus;
    label?: string;
    onSelect: (s: WorkspaceStatus | 'waiting') => void;
    stages?: readonly ProjectStage[];
    stage?: WorkspaceStage;
    onStage?: (name: string) => void;
    // The row reads Waiting (a `working` whose turn is over), and the agent takes that pick.
    waiting?: boolean;
    canWait?: boolean;
  } = $props();

  // The agent's own states, and the park gesture: what the task waits on is its stage, so Idle
  // and Needs hands are not offered (a row an agent still sets to one keeps its label on the pill).
  // The options read as the pill and the list do, so a pick shows the word it was picked by, and
  // come in the order the list shows them: by rank (sortByStatus), parked rows folded at the end.
  type Activity = WorkspaceStatus | 'waiting';
  const activities = $derived<readonly Activity[]>(
    canWait
      ? ['needs-feedback', 'waiting', 'working', 'parked']
      : ['needs-feedback', 'working', 'parked'],
  );
  const current = $derived<Activity>(status === 'working' && waiting && canWait ? 'waiting' : status);
  const activityLabel = (a: Activity) => (a === 'waiting' ? msg().status.waiting : STATUS_LABELS[a]);

  const shown = $derived(label ?? STATUS_LABELS[status]);
  let open = $state<false | 'stage' | 'activity'>(false);

  // Buttons must not steal focus from the terminal, or the soft keyboard closes.
  const keepFocus = (e: Event) => e.preventDefault();

  const toggle = (menu: 'stage' | 'activity') => (open = open === menu ? false : menu);

  function choose(next: Activity) {
    open = false;
    onSelect(next);
  }

  function chooseStage(name: string) {
    open = false;
    onStage?.(name);
  }
</script>

<svelte:window onkeydown={(e) => { if (e.key === 'Escape') open = false; }} />

<div class="pair">
  {#if stages && stages.length > 0}
    <div class="picker stage">
      <button
        type="button"
        class="pill"
        class:unset={!stage}
        data-kind={stage?.kind}
        aria-haspopup="listbox"
        aria-expanded={open === 'stage'}
        aria-label={msg().status.stagePill(stage?.name ?? msg().status.noStage)}
        onpointerdown={keepFocus}
        onclick={() => toggle('stage')}
      ><span class="label">{stage?.name ?? msg().status.stageSection}</span></button>
      {#if open === 'stage'}
        <button type="button" class="backdrop" aria-label={msg().status.closeMenu} onclick={() => (open = false)}></button>
        <ul class="menu" role="listbox" aria-label={msg().status.setStage}>
          {#each stages as option (option.name)}
            <li>
              <button
                type="button"
                role="option"
                aria-selected={option.name === stage?.name}
                class:current={option.name === stage?.name}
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
      data-status={status === 'working' && waiting ? 'waiting' : status}
      aria-haspopup="listbox"
      aria-expanded={open === 'activity'}
      aria-label={msg().status.activityPill(shown)}
      onpointerdown={keepFocus}
      onclick={() => toggle('activity')}
    >{shown}</button>
    {#if open === 'activity'}
      <button type="button" class="backdrop" aria-label={msg().status.closeMenu} onclick={() => (open = false)}></button>
      <ul class="menu" role="listbox" aria-label={msg().status.setActivity}>
        {#each activities as option (option)}
          <li>
            <button
              type="button"
              role="option"
              aria-selected={option === current}
              class:current={option === current}
              onpointerdown={keepFocus}
              onclick={() => choose(option)}
            >
              <span class="dot" data-status={option} aria-hidden="true">●</span>
              {activityLabel(option)}
            </button>
          </li>
        {/each}
      </ul>
    {/if}
  </div>
</div>

<style>
  .picker { position: relative; flex: 0 0 auto; }
  .pair { display: flex; gap: 0.4rem; flex: 0 0 auto; }
  .pill.unset { color: var(--text-dim); font-weight: 400; }
  /* Centred like the activity pill (a line-height of 44px inside the border sat its text 1px
     lower); the label inside carries the ellipsis, which a grid's bare text cannot. */
  .stage .pill { max-width: 12rem; grid-template-columns: minmax(0, auto); }
  .stage .label { display: block; overflow: hidden; text-overflow: ellipsis; }
  /* The stage pill is the left one: its menu opens rightward, so the drawer never clips it. */
  .stage .menu { right: auto; left: 0; }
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
  [data-status='waiting'] { color: var(--waiting); }
  [data-status='review'] { color: var(--warn); }
  [data-status='blocked'] { color: var(--danger); }
  [data-status='idle'] { color: var(--idle); }
  [data-status='parked'] { color: var(--text-dim); }
</style>
