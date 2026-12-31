<script lang="ts">
  import { isAndroid } from './android-input';
  import { untrack } from 'svelte';
  import { flip } from 'svelte/animate';
  import { SvelteSet } from 'svelte/reactivity';
  import { slide } from 'svelte/transition';
  import { imageMediaType, type Workspace } from '@tarfa/contracts';
  import type { TarfaStore } from '../store.svelte';
  import ProjectFilterSelect from './ProjectFilterSelect.svelte';
  import ProjectChips from './ProjectChips.svelte';
  import MachineLoad from './MachineLoad.svelte';
  import LegalLinks from './LegalLinks.svelte';
  import UpdateBar from './UpdateBar.svelte';
  import WorkspaceId from './WorkspaceId.svelte';
  import { APP_NAME, BUILD_LABEL, isTestBuild } from '../core/build-label';
  import { displayProjectPath } from '../core/resolve-path';
  import { isConnectable } from '../core/settings-store';
  import { deriveProjectFolders, filterWorkspaces, projectFolderLabel, pruneStaleFilter } from '../core/project-folders';
  import { motionDuration, prefersReducedMotion, reorderDuration, REORDER_MS, ENTER_LEAVE_MS } from './motion';
  import { STATUS_LABELS, statusLabel, statusTone } from './workspace-status-display';
  import { nestWorkspaces, type WorkspaceGroup } from '../core/nest-workspaces';
  import { doneBuckets, homeSections, projectSections } from '../core/project-sections';
  import { closable, effectiveStage, homeGroups, resumeStage, type StageBucket } from '../core/stage-groups';
  import { risers, urgency, type Ranked } from '../core/risers';
  import { statusAge } from '../core/status-age';
  import { endedRows, MEMORY_CAPS_DOC_URL } from '../core/ended-workspaces';
  import { language, msg } from '../i18n.svelte';
  import { ABOUT_PATHS } from '../core/about-paths';
  import { longPress } from './long-press';

  const AGE_TICK_MS = 30_000;

  let { store, buildLabel = BUILD_LABEL, appName = APP_NAME }: { store: TarfaStore; buildLabel?: string; appName?: string } =
    $props();

  // Suppress intro transitions on the first render. The PWA re-populates the whole
  // list on every (re)connect, so without this gate every pill would slide in on load
  // and on each reconnect. After mount, genuinely new pills animate in; reorders and
  // exits animate throughout.
  let ready = $state(false);
  $effect(() => {
    ready = true;
  });

  // One clock for every row's status age. Background timers are throttled, so a return to
  // the foreground refreshes it at once rather than showing ages from before the app slept.
  let now = $state(Date.now());
  $effect(() => {
    const tick = () => (now = Date.now());
    const timer = setInterval(tick, AGE_TICK_MS);
    const onVisible = () => document.visibilityState === 'visible' && tick();
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  });

  // Only worth disambiguating which machine a session lives on when more than one
  // machine is enabled (absent `enabled` counts as enabled).
  const showMachine = $derived(store.machines.filter(isConnectable).length > 1);
  const machineFor = (machineId: string) => store.machines.find((m) => m.id === machineId);
  // Load readings for enabled machines, in the configured order. A machine only appears
  // once its agent has pushed one, so an older agent (or a non-Linux one, which has no
  // collector) simply contributes no line.
  const loads = $derived(
    store.machines
      .filter((m) => m.enabled !== false && store.machineStats[m.id])
      .map((m) => ({ id: m.id, name: m.name ?? m.id, stats: store.machineStats[m.id]! })),
  );
  const displayPath = (machineId: string, projectPath: string) =>
    displayProjectPath(machineFor(machineId)?.defaultPath, projectPath);

  // Project-folder filter. Persisted via the store (SettingsStore) so the selection survives
  // navigation and app reload. Empty selection shows every workspace in either mode. The two
  // selections are held separately and the mode picks the live one, so focusing on a project
  // for a moment doesn't discard a hide set once.
  const selected = $derived(
    new Set(store.folderFilterMode === 'hide' ? store.folderHidden : store.folderFilter),
  );
  const setSelected = (keys: string[]) =>
    store.folderFilterMode === 'hide' ? store.setFolderHidden(keys) : store.setFolderFilter(keys);
  const folders = $derived(deriveProjectFolders(store.workspaces, store.machines, selected));
  // Drop selected keys with no sessions left under them, so a vanished folder can't keep the
  // list filtered to nothing. If this empties the selection, the list falls back to showing all.
  // Waits until every machine has listed (see pruneStaleFilter).
  // Both selections are pruned, not just the active one, or the semantics would depend on which
  // mode happened to be active when a project went quiet.
  $effect(() => {
    const prune = (keys: string[]) =>
      pruneStaleFilter(new Set(keys), store.workspaces, store.machines, store.listedMachines);
    const only = prune(store.folderFilter);
    if (only.length !== store.folderFilter.length) store.setFolderFilter(only);
    const hidden = prune(store.folderHidden);
    if (hidden.length !== store.folderHidden.length) store.setFolderHidden(hidden);
  });
  const visibleWorkspaces = $derived(
    filterWorkspaces(store.workspaces, store.machines, selected, store.folderFilterMode).filter(
      (ws) => !store.isHiddenByChips(ws),
    ),
  );
  const labelOf = (ws: Workspace) => projectFolderLabel(store.machines, ws);
  // With stages: one headed bucket per stage, per project when grouped. Without: the rows as
  // they are (one bucket with no heading), per project when grouped.
  const plain = (groups: WorkspaceGroup[]): StageBucket[] => [{ name: '', kind: 'none', groups }];
  const flat = $derived(
    store.groupByProject
      ? null
      : store.stagesView
        ? homeGroups(visibleWorkspaces)
        : plain(nestWorkspaces(visibleWorkspaces).filter((g) => g.workspace.status !== 'parked')),
  );
  const sections = $derived(
    !store.groupByProject
      ? []
      : store.stagesView
        ? homeSections(visibleWorkspaces, labelOf)
        : projectSections(visibleWorkspaces, labelOf).map((s) => ({ label: s.label, buckets: plain(s.groups) })),
  );
  // Grouped by project, the done rows of every project sit in one section above the projects.
  const done = $derived(store.groupByProject && store.stagesView ? doneBuckets(visibleWorkspaces) : []);
  // Only the done section offers a ✕, on the rows whose own stage is done.
  const canClose = (ws: Workspace, closing: boolean) => closing && closable(ws);
  // A To do, Blocked or Always on row offers a ▶ back to In progress.
  const resumeTo = (ws: Workspace) => (store.supportsStages(ws.machineId) ? resumeStage(ws) : undefined);
  const hasAction = (ws: Workspace, closing: boolean) => canClose(ws, closing) || !!resumeTo(ws);
  const size = (groups: readonly WorkspaceGroup[]) => groups.reduce((n, g) => n + 1 + g.children.length, 0);
  const bucketsSize = (buckets: readonly StageBucket[]) => buckets.reduce((n, b) => n + size(b.groups), 0);
  const bucketRows = (buckets: readonly StageBucket[]) => buckets.flatMap((b) => b.groups);
  // An old manual status (review, blocked, finished) is named by its label.
  const bucketLabel = (bucket: StageBucket) => {
    if (bucket.kind === 'none') return msg().home.noStage;
    const legacy = effectiveStage(bucket.groups[0]!.workspace)?.legacy;
    const name = legacy ? STATUS_LABELS[legacy] : bucket.name;
    return bucket.kind === 'done' ? msg().home.readyToClose(name) : name;
  };
  // Rows with no stage need no heading when nothing else is listed beside them.
  const headed = (buckets: readonly StageBucket[]) => !(buckets.length === 1 && buckets[0]!.kind === 'none');
  const parkedWorkspaces = $derived(visibleWorkspaces.filter((ws) => ws.status === 'parked'));
  const ended = $derived(endedRows(store.ended));
  // Agent-browser sessions attached to no workspace (e.g. a home-level per-site login
  // like `github`), listed per machine at the bottom of the home list.
  const browserSessions = $derived(store.unattachedBrowserSessions());
  // Bring the parked group's header to the top once it has opened, so the rows it just
  // revealed are on screen instead of below the fold. Run on the intro's end, not on the
  // tap: before the slide finishes the page isn't tall enough to scroll that far. The
  // intro only plays on a user toggle, never when the list mounts already expanded.
  let parkedToggle = $state<HTMLButtonElement>();
  const revealParked = () =>
    parkedToggle?.scrollIntoView({
      block: 'start',
      behavior: prefersReducedMotion() ? 'auto' : 'smooth',
    });
  const rowKey = (ws: Workspace) => ws.machineId + ':' + ws.id;
  const sectionKey = (label: string) => '§' + label;

  // What climbed past another since the last list glows for a moment, so the eye lands on the
  // workspace (or project) that now needs attention rather than on everything that slid.
  const RISE_MS = 1600;
  const rising = new SvelteSet<string>();
  const riseTimers = new Map<string, ReturnType<typeof setTimeout>>();
  let lastOrder = new Map<string, Ranked[]>();
  const rankedGroup = (g: WorkspaceGroup): Ranked => ({
    key: rowKey(g.workspace),
    score: urgency([g.workspace, ...g.children]),
  });
  // Each glow keeps its own timer; climbing again restarts it, and the class is dropped for a
  // frame so the animation plays again.
  const glow = (key: string) => {
    clearTimeout(riseTimers.get(key));
    riseTimers.set(key, setTimeout(() => (riseTimers.delete(key), rising.delete(key)), RISE_MS));
    if (rising.delete(key)) requestAnimationFrame(() => riseTimers.has(key) && rising.add(key));
    else rising.add(key);
  };
  // With stages, each stage's rows climb within their stage, folded or not. Without, as before
  // stages: the rows climb within the list, or within their project when grouped.
  $effect(() => {
    const order = new Map<string, Ranked[]>(
      flat
        ? flat.map((b): [string, Ranked[]] => [b.kind + ':' + b.name, b.groups.map(rankedGroup)])
        : sections.flatMap((s) =>
            s.buckets.map((b): [string, Ranked[]] => [s.label + '§' + b.kind + ':' + b.name, b.groups.map(rankedGroup)]),
          ),
    );
    for (const b of done) order.set('done§' + b.name, b.groups.map(rankedGroup));
    if (store.groupByProject) {
      order.set(
        '§',
        sections.map((s) => ({
          key: sectionKey(s.label),
          score: urgency(bucketRows(s.buckets).flatMap((g) => [g.workspace, ...g.children])),
        })),
      );
    }
    const rose = risers(lastOrder, order);
    lastOrder = order;
    // A project sits where its most urgent workspace sits, so that workspace is what lifted it.
    for (const s of sections) {
      if (!rose.has(sectionKey(s.label))) continue;
      const top = bucketRows(s.buckets).reduce<WorkspaceGroup | undefined>(
        (best, g) => (!best || urgency([g.workspace, ...g.children]) < urgency([best.workspace, ...best.children]) ? g : best),
        undefined,
      );
      if (top) rose.add(rowKey(top.workspace));
    }
    untrack(() => rose.forEach(glow));
  });
  $effect(() => () => riseTimers.forEach(clearTimeout));
  const expanded = (ws: Workspace) => store.expandedParents.has(rowKey(ws));

  // A long press copies the workspace's id. The write is started synchronously inside the
  // release (see longPress); where the browser refuses it anyway, the notice becomes a button
  // whose own tap copies.
  const COPY_NOTICE_MS = 2000;
  let copyNotice = $state<{ id: string; copied: boolean } | null>(null);
  let copyNoticeTimer: ReturnType<typeof setTimeout> | undefined;
  const showCopyNotice = (id: string, copied: boolean) => {
    copyNotice = { id, copied };
    clearTimeout(copyNoticeTimer);
    copyNoticeTimer = setTimeout(() => (copyNotice = null), copied ? COPY_NOTICE_MS : 3 * COPY_NOTICE_MS);
  };
  const copyId = (id: string) => {
    let write: Promise<void>;
    try {
      write = navigator.clipboard.writeText(id);
    } catch {
      write = Promise.reject();
    }
    write.then(
      () => showCopyNotice(id, true),
      () => showCopyNotice(id, false),
    );
  };
  $effect(() => () => clearTimeout(copyNoticeTimer));

  const toggleFolder = (key: string) => {
    const next = new Set(selected);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    setSelected([...next]);
  };

  // Preview thumbnail for a file handed in via the OS "Share" sheet (Android). Held as an
  // object URL that's revoked when the pending file clears or changes, so it doesn't leak.
  // Only images get one — any other type would render as a broken-image icon.
  let sharedThumb = $state<string | null>(null);
  $effect(() => {
    const shared = store.pendingSharedFile;
    const mediaType = shared ? imageMediaType(shared.name) : '';
    if (!shared || !mediaType) {
      sharedThumb = null;
      return;
    }
    const url = URL.createObjectURL(new Blob([new Uint8Array(shared.bytes)], { type: mediaType }));
    sharedThumb = url;
    return () => URL.revokeObjectURL(url);
  });
</script>

<!-- Under a project header the row drops the folder the header already names; a child working
     in another folder keeps its own. Likewise the stage, under its stage heading. -->
{#snippet workspaceRow(ws: Workspace, section: string | null = null, heading = '')}
  <button
    type="button"
    class="row"
    data-status={statusTone(ws)}
    aria-current={ws.machineId === store.active?.machineId && ws.id === store.active?.id ? 'true' : undefined}
    onclick={() => store.open(ws)}
    use:longPress={() => copyId(ws.id)}
  >
    <span class="body">
      <span class="path-line">
        {#if section === null || labelOf(ws) !== section}
          <span class="path" class:colored={store.projectColorOf(ws) !== null} style:color={store.projectColorOf(ws)}>{displayPath(ws.machineId, ws.projectPath)}</span>
        {/if}
        {#if showMachine && machineFor(ws.machineId)?.name}
          <span class="machine">{machineFor(ws.machineId)?.name}</span>
        {/if}
        <WorkspaceId id={ws.id} />
        {#if ws.lead}
          <span class="lead" data-testid="lead" title={msg().home.leadTitle}>{msg().home.lead}</span>
        {/if}
        {#if ws.box}
          <span class="boxed" data-testid="boxed" title={msg().home.boxedTitle}>{msg().home.boxed}</span>
        {/if}
        {#if store.grantAsks.some((a) => a.machineId === ws.machineId && a.request.workspaceId === ws.id)}
          <span class="grant-waiting" data-testid="grant-waiting">🔐 {msg().home.grantWaiting}</span>
        {/if}
        {#if store.stagesView && ws.stage && ws.stage.name !== heading}
          <span class="stage">{ws.stage.name}</span>
        {/if}
        <span class="badge" data-status={statusTone(ws)}>{statusLabel(ws)}</span>
        <span class="chev" aria-hidden="true">›</span>
      </span>
      <span class="name-line">
        {#if ws.urgent}
          <span class="urgent-star" aria-label={msg().home.urgent} title={msg().home.urgent}>★</span>
        {/if}
        <span class="name">{ws.name}</span>
        <span class="age" data-testid="status-age" title={msg().home.timeInStatus}>{msg().home.forAge(statusAge(ws.lastActivityAt, now))}</span>
      </span>
    </span>
  </button>
{/snippet}

<!-- Beside the row, not inside it, so a tap on it never opens the workspace. -->
{#snippet rowAction(ws: Workspace, closing: boolean)}
  {@const resume = resumeTo(ws)}
  {#if canClose(ws, closing)}
    <button type="button" class="row-action" aria-label={msg().home.closeRow(ws.name)} onclick={() => store.close(ws)}>✕</button>
  {:else if resume}
    <button
      type="button"
      class="row-action"
      aria-label={msg().home.resumeRow(ws.name, resume)}
      onclick={() => store.setStage(ws, resume)}>▶</button
    >
  {/if}
{/snippet}

{#snippet actionRow(ws: Workspace, section: string | null, closing: boolean, heading: string)}
  {#if hasAction(ws, closing)}
    <div class="parent">
      {@render workspaceRow(ws, section, heading)}
      {@render rowAction(ws, closing)}
    </div>
  {:else}
    {@render workspaceRow(ws, section, heading)}
  {/if}
{/snippet}

{#snippet groupItem(ws: Workspace, children: Workspace[], section: string | null, closing: boolean, heading: string)}
  {#if children.length > 0}
    <!-- The toggle sits beside the row, not inside it, so a tap on it never opens the
         orchestrator. Children arrive in list order, so the first is the most urgent. -->
    <div class="parent">
      {@render workspaceRow(ws, section, heading)}
      {@render rowAction(ws, closing)}
      <button
        type="button"
        class="fold-toggle"
        aria-expanded={expanded(ws)}
        aria-label={msg().home.toggleChildren(expanded(ws), children.length)}
        onclick={() => store.toggleChildren(rowKey(ws))}
      >
        <span class="fold-dot" data-status={statusTone(children[0]!)} aria-hidden="true">●</span>
        <span>⧉ {children.length}</span>
      </button>
    </div>
    {#if expanded(ws)}
      <ul class="children" transition:slide={{ duration: motionDuration(ENTER_LEAVE_MS) }}>
        {#each children as child (rowKey(child))}
          <li animate:flip={{ duration: motionDuration(REORDER_MS) }}>
            {@render actionRow(child, section, closing, heading)}
          </li>
        {/each}
      </ul>
    {/if}
  {:else}
    {@render actionRow(ws, section, closing, heading)}
  {/if}
{/snippet}

{#snippet groupList(groups: WorkspaceGroup[], section: string | null = null, closing = false, heading = '')}
  <ul>
    {#each groups as { workspace: ws, children } (rowKey(ws))}
      <li
        class:rose={rising.has(rowKey(ws))}
        animate:flip={{ duration: reorderDuration }}
        in:slide={{ duration: ready ? motionDuration(ENTER_LEAVE_MS) : 0 }}
        out:slide={{ duration: motionDuration(ENTER_LEAVE_MS) }}
      >
        {@render groupItem(ws, children, section, closing, heading)}
      </li>
    {/each}
  </ul>
{/snippet}

<!-- Each stage under a heading in its kind's colour that folds it; open until folded. -->
{#snippet stageBuckets(buckets: StageBucket[], section: string | null = null)}
  {#if !headed(buckets)}
    {@render groupList(buckets[0]?.groups ?? [], section)}
  {:else}
    {#each buckets as bucket (bucket.kind + ':' + bucket.name)}
      <button
        type="button"
        class="stage-toggle"
        data-kind={bucket.kind}
        aria-label={msg().home.stageSection(bucketLabel(bucket), size(bucket.groups))}
        aria-expanded={!store.collapsedStages.has(bucket.name)}
        onclick={() => store.toggleStage(bucket.name)}
      >
        <span class="stage-name">{bucketLabel(bucket)}</span>
        <span class="stage-count">{size(bucket.groups)}</span>
        <span class="chev" aria-hidden="true">›</span>
      </button>
      {#if !store.collapsedStages.has(bucket.name)}
        <div class="stage-fold" transition:slide={{ duration: motionDuration(ENTER_LEAVE_MS) }}>
          {@render groupList(bucket.groups, section, bucket.kind === 'done', bucket.name)}
        </div>
      {/if}
    {/each}
  {/if}
{/snippet}

{#if store.updateReady}
  <div class="update-sticky"><UpdateBar {store} /></div>
{/if}
<header>
  <h1>
    {appName}
    {#if isTestBuild(buildLabel)}
      <span class="build-badge" title={msg().home.testBuild}>{buildLabel}</span>
    {/if}
  </h1>
  <div class="actions">
    <button type="button" class="icon" aria-label={msg().home.new} onclick={() => store.goCreate()}>＋</button>
    <button type="button" class="icon" aria-label={msg().home.settings} onclick={() => store.goSettings()}>⚙</button>
  </div>
</header>

<!-- Ambient machine load, under the title so it scrolls away with it rather than eating
     screen while the list is scrolled. -->
{#each loads as load (load.id)}
  <MachineLoad
    stats={load.stats}
    name={showMachine ? load.name : ''}
    killsSinceConnect={store.oomKillsSince(load.id)}
  />
{/each}

{#if store.pendingSharedFile}
  <div class="shared-banner" data-testid="shared-file-banner">
    {#if sharedThumb}
      <img class="shared-thumb" src={sharedThumb} alt={msg().home.sharedPreview} />
    {/if}
    <span class="shared-text">{msg().home.sharedReady}</span>
  </div>
{/if}

{#if store.homeView === 'add-machine'}
  <div class="empty" data-testid="home-add-machine">
    <p class="empty-title">{msg().home.noMachines}</p>
    <p class="empty-sub">{msg().home.noMachinesSub}</p>
    <button type="button" class="cta" onclick={() => store.goSettings()}>{msg().home.addMachine}</button>
    <p class="about-link"><a href={ABOUT_PATHS[language()]}>{msg().legal.about}</a></p>
    <LegalLinks accept />
  </div>
{:else if store.homeView === 'connecting'}
  <div class="empty" data-testid="home-connecting">
    <div class="spinner" aria-hidden="true"></div>
    <p class="empty-sub">{msg().home.connecting}</p>
  </div>
{:else if store.homeView === 'reconnecting'}
  <!-- A machine that has connected before is auto-retrying — a calm state, no scary message
       and no prompt to tap: reconnection happens on its own. -->
  <div class="empty" data-testid="home-reconnecting">
    <div class="spinner" aria-hidden="true"></div>
    <p class="empty-sub">{msg().home.reconnecting}</p>
  </div>
{:else if store.homeView === 'unreachable'}
  <div class="empty" data-testid="home-unreachable">
    {#if store.refusals.length}
      <p class="empty-title">{msg().home.cantConnect}</p>
      {#each store.refusals as refusal (refusal.id)}
        <p class="empty-sub" data-testid="home-refusal">{refusal.message}</p>
      {/each}
    {:else}
      <p class="empty-title">{msg().home.cantReach}</p>
      <p class="empty-sub">{msg().home.cantReachSub}</p>
      {#if isAndroid(navigator.userAgent)}
        <p class="empty-sub" data-testid="local-network-hint">{msg().home.localNetworkHint}</p>
      {/if}
    {/if}
    <button type="button" class="cta" data-testid="reconnect-home" onclick={() => store.reconnectAll(true)}>{msg().home.reconnect}</button>
  </div>
{:else if store.homeView === 'create'}
  <div class="empty" data-testid="home-create">
    <p class="empty-title">{msg().home.noWorkspaces}</p>
    <p class="empty-sub">{msg().home.noWorkspacesSub}</p>
    <button type="button" class="cta" onclick={() => store.goCreate()}>{msg().home.createFirst}</button>
  </div>
{:else}
  <ProjectFilterSelect
    {folders}
    {selected}
    mode={store.folderFilterMode}
    ontoggle={toggleFolder}
    onmode={(mode) => store.setFolderFilterMode(mode)}
    onclear={() => setSelected([])}
    shown={visibleWorkspaces.length}
    total={store.workspaces.length}
    colorOf={(key) => store.folderColor(key)}
  />
  <ProjectChips chips={store.projectChips} picked={store.pickedProjects} ontoggle={(label) => store.togglePickedProject(label)} onfolder={(folder) => store.togglePickedFolder(folder)} onclear={() => store.clearPickedProjects()} />
  {#if store.hiddenNeedingYou > 0}
    <button type="button" class="hidden-need-you" onclick={() => store.clearPickedProjects()}>
      {msg().home.hiddenNeedYou(store.hiddenNeedingYou)}
    </button>
  {/if}
  {#if visibleWorkspaces.length === 0}
    <!-- Reachable only in hide mode (an `only` selection always keeps at least one session,
         since you can only select a folder that has some). The "No workspaces yet" view above
         doesn't fire here — sessions exist, the filter is just swallowing them all. -->
    <div class="empty" data-testid="home-all-filtered">
      <p class="empty-sub">
        {msg().home.hiddenByFilter(store.workspaces.length)}
      </p>
      <button type="button" class="cta" onclick={() => setSelected([])}>{msg().home.showAll}</button>
    </div>
  {/if}
  {#if store.groupByProject}
    {#if done.length > 0}
      {@render stageBuckets(done)}
    {/if}
    {#each sections as section (section.label)}
      <section
        class="project"
        role="group"
        class:rose={rising.has(sectionKey(section.label))}
        aria-label={msg().home.projectSection(section.label, bucketsSize(section.buckets))}
        animate:flip={{ duration: reorderDuration }}
        in:slide={{ duration: ready ? motionDuration(ENTER_LEAVE_MS) : 0 }}
        out:slide={{ duration: motionDuration(ENTER_LEAVE_MS) }}
      >
        <h2>
          <span class="project-name" style:color={store.folderColor(section.label)}>{section.label}</span>
          <span class="project-count">{bucketsSize(section.buckets)}</span>
        </h2>
        {@render stageBuckets(section.buckets, section.label)}
      </section>
    {/each}
  {:else if flat}
    {@render stageBuckets(flat)}
  {/if}
  {#if parkedWorkspaces.length > 0}
    <!-- Parked sessions rarely need reading, so they sit folded behind one row at the end. -->
    <button
      type="button"
      class="parked-toggle"
      bind:this={parkedToggle}
      aria-expanded={store.parkedExpanded}
      onclick={() => store.toggleParked()}
    >
      <span>{msg().home.parked(parkedWorkspaces.length)}</span>
      <span class="chev" aria-hidden="true">›</span>
    </button>
    {#if store.parkedExpanded}
      <ul
        class="parked"
        transition:slide={{ duration: motionDuration(ENTER_LEAVE_MS) }}
        onintroend={revealParked}
      >
        {#each parkedWorkspaces as ws (ws.machineId + ':' + ws.id)}
          <li
            animate:flip={{ duration: motionDuration(REORDER_MS) }}
            in:slide={{ duration: ready ? motionDuration(ENTER_LEAVE_MS) : 0 }}
            out:slide={{ duration: motionDuration(ENTER_LEAVE_MS) }}
          >
            {@render workspaceRow(ws)}
          </li>
        {/each}
      </ul>
    {/if}
  {/if}
  {#if ended.length > 0}
    <!-- Workspaces whose process ended without a close: killed for memory, crashed, quit. -->
    <button
      type="button"
      class="parked-toggle"
      aria-expanded={store.endedExpanded}
      onclick={() => store.toggleEnded()}
    >
      <span>{msg().home.ended(ended.length)}</span>
      <span class="chev" aria-hidden="true">›</span>
    </button>
    {#if store.endedExpanded}
      <div class="ended" transition:slide={{ duration: motionDuration(ENTER_LEAVE_MS) }}>
        <a class="ended-why" href={MEMORY_CAPS_DOC_URL} target="_blank" rel="noopener">{msg().home.endedWhy}</a>
        <ul>
          {#each ended as row (row.machineId + ':' + row.id)}
            <li class="ended-row" data-testid="ended-row">
              <span class="body">
                <span class="path-line">
                  <span class="path">{displayPath(row.machineId, row.projectPath)}</span>
                  {#if showMachine && machineFor(row.machineId)?.name}
                    <span class="machine">{machineFor(row.machineId)?.name}</span>
                  {/if}
                  <WorkspaceId id={row.id} />
                </span>
                <span class="name-line">
                  <span class="name">{row.name}</span>
                  <span class="age">{msg().home.endedAgo(statusAge(row.endedAt, now))}</span>
                </span>
              </span>
              {#if row.resumable}
                <button
                  type="button"
                  class="resume"
                  aria-label={msg().home.resumeEnded(row.name)}
                  onclick={() => store.resumeEnded(row.machineId, row.id)}
                >{msg().home.resume}</button>
              {:else}
                <span class="not-resumable">{msg().home.notResumable}</span>
              {/if}
            </li>
          {/each}
        </ul>
      </div>
    {/if}
  {/if}
  {#if browserSessions.length > 0}
    <section class="browser-sessions">
      <h2>{msg().home.browserSessions}</h2>
      <ul>
        {#each browserSessions as s (s.connectionId + ':' + s.name)}
          <li>
            <button type="button" class="row session-row" onclick={() => store.openBrowserView(s.connectionId, s.name)}>
              <span class="session-icon" aria-hidden="true">🌐</span>
              <span class="session-name">{s.name}</span>
              {#if showMachine && machineFor(s.connectionId)?.name}
                <span class="machine">{machineFor(s.connectionId)?.name}</span>
              {/if}
              <span class="chev" aria-hidden="true">›</span>
            </button>
          </li>
        {/each}
      </ul>
    </section>
  {/if}
{/if}

{#if copyNotice}
  <div class="copy-notice" role="status" data-testid="copy-id-notice">
    {#if copyNotice.copied}
      {msg().home.copiedId(copyNotice.id)}
    {:else}
      {@const id = copyNotice.id}
      <button type="button" onclick={() => copyId(id)}>{msg().home.tapToCopyId(id)}</button>
    {/if}
  </div>
{/if}

<style>
  header { display: flex; justify-content: space-between; align-items: center; }
  /* Above the title and stuck to the top while the list scrolls, so it stays in view. */
  .update-sticky { position: sticky; top: env(safe-area-inset-top); z-index: 5; padding-top: 0.5rem; background: var(--bg); }
  h1 { font-size: 1.5rem; }
  .build-badge {
    font-size: 0.7rem;
    font-weight: 600;
    vertical-align: middle;
    margin-left: 0.4rem;
    padding: 0.1rem 0.4rem;
    border-radius: 0.6rem;
    background: #4a3a10;
    color: #f0c040;
  }
  .actions { display: flex; gap: 0.5rem; }
  .actions button.icon {
    width: 44px;
    height: 44px;
    display: grid;
    place-items: center;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--surface);
    color: var(--text);
    font-size: 22px;
    line-height: 1;
    touch-action: manipulation;
  }
  .actions button.icon:active { background: var(--surface-press); }

  /* Calm notice that an OS-shared image is waiting to be attached; tapping any session below
     delivers it. Uses the accent tint so it reads as an actionable prompt, not an error. */
  .shared-banner {
    display: flex;
    align-items: center;
    gap: 0.6rem;
    margin-top: 1rem;
    padding: 0.6rem 0.75rem;
    border: 1px solid var(--accent);
    border-radius: var(--radius);
    background: var(--attention-tint);
  }
  .shared-thumb {
    flex: 0 0 auto;
    width: 40px;
    height: 40px;
    object-fit: cover;
    border-radius: 4px;
  }
  .shared-text { font-size: 0.85rem; color: var(--text); }

  .empty { text-align: center; padding: 3rem 1rem; }
  .spinner {
    width: 28px;
    height: 28px;
    margin: 0 auto 1rem;
    border: 3px solid var(--border);
    border-top-color: var(--accent);
    border-radius: 50%;
    animation: spin 0.8s linear infinite;
  }
  @keyframes spin { to { transform: rotate(360deg); } }
  /* Honor reduced-motion: drop the spin, keep the ring as a static indicator. */
  @media (prefers-reduced-motion: reduce) {
    .spinner { animation: none; }
  }
  .empty-title { margin: 0; font-size: 1.1rem; font-weight: 600; }
  .empty-sub { margin: 0.4rem 0 1.25rem; color: var(--text-dim); }
  .about-link { margin: 1.25rem 0 0; }
  .about-link a { color: var(--accent); }
  .cta {
    min-height: 44px;
    padding: 0 1.1rem;
    border: 0;
    border-radius: var(--radius);
    background: var(--accent);
    color: #fff;
    font-size: 0.95rem;
    font-weight: 600;
    touch-action: manipulation;
  }
  .cta:active { background: var(--accent-press); }

  ul { list-style: none; padding: 0; margin: 1rem 0 0; display: flex; flex-direction: column; gap: 0.5rem; }

  /* The row is the unit the user scans. A colored left rail + badge encode the one
     thing they're deciding on — which session needs them — so the differentiator,
     not the chrome, carries the visual weight. */
  .row {
    display: flex;
    align-items: center;
    gap: 0.6rem;
    width: 100%;
    text-align: left;
    min-height: 64px;
    padding: 0.7rem 0.8rem;
    border: 1px solid var(--border);
    border-left: 3px solid var(--border);
    border-radius: var(--radius);
    background: var(--surface);
    color: var(--text);
    touch-action: manipulation;
    /* A long press copies the id: no text selection or iOS callout may start instead. */
    user-select: none;
    -webkit-user-select: none;
    -webkit-touch-callout: none;
  }
  .row:active { background: var(--surface-press); }
  .hidden-need-you {
    display: block;
    min-height: 32px;
    margin-top: 0.35rem;
    padding: 0.2rem 0;
    border: 0;
    background: none;
    color: var(--attention);
    font: inherit;
    font-size: 0.8rem;
    font-weight: 600;
    text-align: start;
    touch-action: manipulation;
  }
  .row:global([data-held]) { border-color: var(--accent); background: var(--surface-press); }
  .copy-notice {
    position: fixed;
    left: 50%;
    bottom: calc(1rem + env(safe-area-inset-bottom));
    transform: translateX(-50%);
    z-index: 20;
    max-width: calc(100vw - 2rem);
    padding: 0.5rem 0.9rem;
    border-radius: var(--radius);
    background: var(--surface);
    border: 1px solid var(--accent);
    color: var(--text);
    overflow-wrap: anywhere;
  }
  .copy-notice button { all: unset; cursor: pointer; text-decoration: underline; }
  /* The currently-open workspace, highlighted so the persistent sidebar (wide layout)
     shows which session the right pane is rendering. Harmless on mobile, where the list
     is hidden while a workspace is open. */
  .row[aria-current='true'] { background: var(--surface-press); border-color: var(--accent); }
  .row[data-status='needs-feedback'] { border-left-color: var(--attention); background: var(--attention-tint); }
  .row[data-status='finished'] { border-left-color: var(--ok); }
  .row[data-status='working'] { border-left-color: var(--accent); }
  .row[data-status='waiting'] { border-left-color: var(--waiting); }
  .row[data-status='review'] { border-left-color: var(--warn); }
  .row[data-status='blocked'] { border-left-color: var(--danger); }
  /* Parked stays a muted gray rail so it reads as quiet, tucked near the bottom. */
  .row[data-status='parked'] { border-left-color: var(--text-dim); }

  .body { flex: 1; min-width: 0; display: grid; gap: 0.15rem; }
  /* min-width: 0 lets this grid item shrink so the long-name ellipsis engages; without it
     a long workspace name pushes the row past the viewport and the page scrolls sideways. */
  .name-line { display: flex; align-items: center; gap: 0.45rem; min-width: 0; }
  .name { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  /* Urgent pin marker: a small filled star before the name, in the attention color so it
     reads as "this one's been flagged up". flex: 0 0 auto so it never shrinks. */
  .grant-waiting { flex: 0 0 auto; color: var(--attention); font-size: 0.75rem; white-space: nowrap; }
  .urgent-star { flex: 0 0 auto; color: var(--attention); font-size: 0.85rem; line-height: 1; }
  .path-line { display: flex; align-items: center; gap: 0.4rem; min-width: 0; }
  /* Muted pill on the path line — quieter than the attention badge so it doesn't compete
     with the "Needs you" signal. flex: 0 0 auto so it never squeezes the path's ellipsis. */
  .machine {
    flex: 0 0 auto;
    font-size: 0.7rem;
    font-weight: 600;
    color: var(--text-dim);
    background: var(--surface-press);
    border: 1px solid var(--border);
    padding: 0.05rem 0.4rem;
    border-radius: 999px;
    max-width: 9rem;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .lead,
  .boxed {
    flex: 0 0 auto;
    font-size: 0.7rem;
    color: var(--text-dim);
    border: 1px solid var(--border);
    padding: 0.05rem 0.4rem;
    border-radius: 999px;
    white-space: nowrap;
  }
  /* flex: 0 1000000 auto — size to the folder text (so the machine pill sits snug right after it)
     but still shrink to ellipsis when the path is long enough to crowd the pill. */
  .path { flex: 0 1000000 auto; min-width: 0; color: var(--text-dim); font-size: 0.8rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .path.colored { font-weight: 600; }

  /* margin-left: auto right-aligns the badge + chevron at the end of the first line,
     while the folder and machine pill stay packed at the start. */
  .badge { flex: 0 0 auto; margin-left: auto; font-size: 0.78rem; font-weight: 600; color: var(--text-dim); }
  /* The stage, beside the activity badge; free text, so it gives way before the badge does. */
  .stage {
    flex: 0 1000000 auto;
    min-width: 0;
    margin-left: auto;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 0.72rem;
    font-weight: 600;
    color: var(--text-dim);
    padding: 0.05rem 0.4rem;
    border: 1px solid var(--border);
    border-radius: 999px;
  }
  .stage + .badge { margin-left: 0; }
  /* The wide layout's sidebar is narrower than a phone: the folder and the badge take the first
     line, and the pills wrap below them. A badge that would leave the folder under 3.5rem wraps
     to a line of its own. */
  @media (min-width: 980px) {
    .path-line { flex-wrap: wrap; row-gap: 0.25rem; }
    .path-line .chev { display: none; }
    .path-line:has(.path)::before { content: ''; order: -1; flex: 0 0 100%; }
    .path { order: -2; flex: 1 1 3.5rem; }
    .path ~ .badge { order: -2; }
    .stage { margin-left: 0; }
  }
  .badge[data-status='finished'] { color: var(--ok); }
  .badge[data-status='working'] { color: var(--accent); }
  .badge[data-status='waiting'] { color: var(--waiting); }
  .badge[data-status='review'] { color: var(--warn); }
  .badge[data-status='blocked'] { color: var(--danger); }
  .badge[data-status='needs-feedback'] {
    color: var(--attention);
    background: var(--attention-tint);
    padding: 0.15rem 0.5rem;
    border-radius: 999px;
  }

  /* On the name line, not the path line: that one already holds the path, pills and badge. */
  .age { flex: 0 0 auto; margin-left: auto; font-size: 0.78rem; color: var(--text-dim); white-space: nowrap; }
  .chev { flex: 0 0 auto; color: var(--text-dim); font-size: 1.3rem; line-height: 1; }

  .parked-toggle {
    display: flex;
    align-items: center;
    justify-content: space-between;
    width: 100%;
    min-height: 44px;
    margin-top: 0.75rem;
    padding: 0 0.8rem;
    border: 1px dashed var(--border);
    border-radius: var(--radius);
    background: transparent;
    color: var(--text-dim);
    font-size: 0.85rem;
    font-weight: 600;
    touch-action: manipulation;
    /* Clears the status bar in the standalone PWA, where the page scrolls beneath it. */
    scroll-margin-top: calc(env(safe-area-inset-top) + 0.5rem);
  }
  .parked-toggle:active { background: var(--surface-press); }
  .parked-toggle .chev { transition: transform 150ms ease; }
  .parked-toggle[aria-expanded='true'] .chev { transform: rotate(90deg); }
  ul.parked { margin-top: 0.5rem; }
  .ended { margin-top: 0.5rem; display: flex; flex-direction: column; gap: 0.5rem; }
  .ended-why { align-self: flex-start; padding: 0.25rem 0.1rem; color: var(--accent); font-size: 0.85rem; }
  .ended ul { margin: 0; }
  .ended-row {
    display: flex;
    align-items: center;
    gap: 0.6rem;
    padding: 0.6rem 0.8rem;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--surface);
    color: var(--text-dim);
  }
  .ended-row .body { flex: 1 1 0; min-width: 0; }
  .resume {
    flex: 0 0 auto;
    min-height: 44px;
    padding: 0 0.9rem;
    border: 1px solid var(--accent);
    border-radius: var(--radius);
    background: transparent;
    color: var(--accent);
    font-weight: 600;
    touch-action: manipulation;
  }
  .resume:active { background: var(--surface-press); }
  .not-resumable { flex: 0 0 auto; font-size: 0.78rem; color: var(--text-dim); }

  /* An orchestrator's row with its fold toggle beside it; its children indent under it. */
  .parent { display: flex; align-items: stretch; gap: 0.4rem; }
  .parent > .row { flex: 1 1 0; min-width: 0; }
  .fold-toggle {
    flex: 0 0 auto;
    display: flex;
    align-items: center;
    gap: 0.3rem;
    min-width: 44px;
    padding: 0 0.6rem;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--surface);
    color: var(--text-dim);
    font-size: 0.85rem;
    font-weight: 600;
    touch-action: manipulation;
  }
  .fold-toggle:active { background: var(--surface-press); }
  .fold-toggle[aria-expanded='true'] { border-color: var(--accent); }
  .fold-dot { font-size: 0.7rem; line-height: 1; color: var(--text-dim); }
  .fold-dot[data-status='needs-feedback'] { color: var(--attention); }
  .fold-dot[data-status='finished'] { color: var(--ok); }
  .fold-dot[data-status='working'] { color: var(--accent); }
  .fold-dot[data-status='waiting'] { color: var(--waiting); }
  .fold-dot[data-status='review'] { color: var(--warn); }
  .fold-dot[data-status='blocked'] { color: var(--danger); }
  ul.children { margin: 0.5rem 0 0 1.25rem; }
  .row-action {
    flex: 0 0 auto;
    min-width: 44px;
    padding: 0 0.6rem;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--surface);
    color: var(--text-dim);
    font-size: 1rem;
  }
  .row-action:active { background: var(--surface-press); }

  /* A project header: the folder in the list's quiet heading style, its workspace count beside it.
     The first one sits where the list's top margin was. */
  .project { margin-top: 1rem; }
  .project h2 {
    display: flex;
    align-items: baseline;
    gap: 0.4rem;
    margin: 0 0 0.4rem;
    font-size: 0.85rem;
    font-weight: 600;
    color: var(--text-dim);
  }
  .project-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .project-count { flex: 0 0 auto; font-weight: 400; }
  .project > ul { margin-top: 0; }
  .stage-fold > ul { margin-top: 0.4rem; }
  /* A stage heading: the stage's name in its kind's colour, the count beside it, a tap folds it. */
  .stage-toggle {
    display: flex;
    align-items: center;
    gap: 0.4rem;
    width: 100%;
    min-height: 44px;
    margin-top: 0.5rem;
    padding: 0;
    border: 0;
    border-bottom: 1px solid var(--border);
    background: transparent;
    color: var(--text-dim);
    font-size: 0.85rem;
    font-weight: 700;
    text-align: left;
    touch-action: manipulation;
  }
  .stage-toggle[data-kind='active'] { color: var(--accent); }
  .stage-toggle[data-kind='waiting'] { color: var(--warn); }
  .stage-toggle[data-kind='done'] { color: var(--ok); }
  .stage-toggle:active { background: var(--surface-press); }
  .stage-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .stage-count { flex: 0 0 auto; font-weight: 400; color: var(--text-dim); }
  .stage-toggle .chev { margin-left: auto; transition: transform 150ms ease; }
  .stage-toggle[aria-expanded='true'] .chev { transform: rotate(90deg); }
  /* A glow that fades out on whatever just climbed. Color only, so it stays under reduced
     motion: it says what moved without moving anything. */
  li.rose > .row,
  li.rose > .parent > .row {
    animation: rose 1.6s ease-out;
  }
  .project.rose > h2 { animation: rose-heading 1.6s ease-out; }
  @keyframes rose {
    from { box-shadow: 0 0 0 2px var(--accent), 0 0 16px 2px var(--accent); }
    to { box-shadow: 0 0 0 0 transparent, 0 0 0 0 transparent; }
  }
  @keyframes rose-heading {
    from { color: var(--accent); }
  }

  /* Unattached browser sessions: a quiet bucket under the workspaces. */
  .browser-sessions { margin-top: 1.25rem; }
  .browser-sessions h2 { margin: 0 0 0.5rem; font-size: 0.85rem; font-weight: 600; color: var(--text-dim); }
  .session-row { min-height: 48px; }
  .session-icon { flex: 0 0 auto; }
  .session-name { flex: 1; min-width: 0; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
</style>
