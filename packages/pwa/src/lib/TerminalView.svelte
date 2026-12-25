<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { Terminal } from '@xterm/xterm';
  import { FitAddon } from '@xterm/addon-fit';
  import { WebLinksAddon } from '@xterm/addon-web-links';
  import { isIOSWebKit, openTerminalLink } from './terminal-link';
  import { workspaceIdLinkProvider } from './workspace-id-link-provider';
  import { attachWorkspaceIdUnderlines } from './workspace-id-underlines';
  import { linkTarget } from '../core/workspace-id-links';
  import '@xterm/xterm/css/xterm.css';
  import type { TarfaStore } from '../store.svelte';
  import { TERMINAL_FONT_MIN, TERMINAL_FONT_MAX, isConnectable } from '../core/settings-store';
  import { displayProjectPath } from '../core/resolve-path';
  import KeyboardBar from './KeyboardBar.svelte';
  import StatusPicker from './StatusPicker.svelte';
  import { readsWaiting, statusLabel } from './workspace-status-display';
  import BrowserPicker from './BrowserPicker.svelte';
  import GrantAskCard from './GrantAskCard.svelte';
  import GrantHistory from './GrantHistory.svelte';
  import WorkspaceMenu from './WorkspaceMenu.svelte';
  import SharedFileConfirm from './SharedFileConfirm.svelte';
  import CopyOffer from './CopyOffer.svelte';
  import OpenUrlCard from './OpenUrlCard.svelte';
  import { isOpenableUrl } from '@tarfa/contracts';
  import UpdateBar from './UpdateBar.svelte';
  import CallControls from './CallControls.svelte';
  import ReadAloudPlayer from './ReadAloudPlayer.svelte';
  import { READ_ALOUD_BADGES, elevenLabsVoice } from '../core/read-aloud-voice';
  import VoiceHelp from './VoiceHelp.svelte';
  import DictationSetup from './DictationSetup.svelte';
  import WorkspaceId from './WorkspaceId.svelte';
  import { setupOptions } from '../core/dictation-setup';
  import { voicePlatform } from './voice-platform';
  import { trackStatusInline, trackViewport, trackWide } from './viewport';
  import { attachTerminalScroll, type TerminalScroll } from './terminal-scroll';
  import { attachCopyOnSelect, type CopyOnSelect } from './copy-on-select';
  import {
    editChordFromEvent,
    processTypedInput,
    type ModifierState,
  } from '../core/keyboard-modifiers';
  import { pasteFromClipboard } from '../core/clipboard-paste';
  import { parseOsc52 } from '../core/osc52';
  import { fileToUpload } from '../core/shared-file';
  import { attachAndroidInput, isAndroid, type AndroidInput } from './android-input';
  import { dedentCopied, snapshotBuffer, type Run, type TerminalSnapshot } from '../core/terminal-snapshot';
  import { inputLog } from '../core/terminal-input-log';
  import { msg } from '../i18n.svelte';

  let { store }: { store: TarfaStore } = $props();
  const activeMachine = $derived(store.machines.find((m) => m.id === store.active?.machineId));
  const showMachine = $derived(store.machines.filter(isConnectable).length > 1);
  const projectLabel = $derived(
    store.active ? displayProjectPath(activeMachine?.defaultPath, store.active.projectPath) : '',
  );
  const androidDevice = isAndroid(navigator.userAgent);
  let container: HTMLDivElement;
  let androidInput: AndroidInput | null = null;
  let ctrl = $state<ModifierState>('off');
  let alt = $state<ModifierState>('off');
  let meta = $state<ModifierState>('off');
  let scroll = $state<TerminalScroll | null>(null);
  // Select mode covers the terminal with a frozen plain-text snapshot of its buffer, where
  // every platform's native selection (handles, Copy callout, ⌘C) works as on a web page.
  let snapshot = $state<(TerminalSnapshot & { metrics: SnapshotMetrics }) | null>(null);
  let snapshotEl = $state<HTMLDivElement>();
  const selectMode = $derived(snapshot !== null);
  let copySelect: CopyOnSelect | null = null;
  let idUnderlines: ReturnType<typeof attachWorkspaceIdUnderlines> | null = null;
  // The workspace a tapped id opens. Its own id is no link: tapping it would change nothing.
  const idTarget = (id: string) => (id === store.active?.id ? null : linkTarget(store.workspaces, id, store.active?.machineId ?? null));
  // An id becomes a link, or stops being one, when the list changes, with no new output.
  $effect(() => {
    void store.workspaces;
    void store.active;
    idUnderlines?.refresh();
  });
  let copied = $state(false);
  let copiedTimer: ReturnType<typeof setTimeout> | null = null;
  let term: Terminal | null = null;
  let fit: FitAddon | null = null;
  // The overflow drawer holds the controls that don't fit the header. On wide
  // viewports the header keeps Files/Browser/Status/Close inline and the drawer
  // carries only Refresh + Font; on phones everything lives in the drawer.
  // Between the two (a portrait tablet), the header also has room for the status.
  let menuOpen = $state(false);
  let wide = $state(false);
  let statusInline = $state(false);

  // Desktop copy-on-select: write the settled mouse selection to the clipboard with a
  // brief confirmation. Inside a mouse-mode app (Claude Code) a plain drag is captured
  // by the app; ⌥-drag forces a local selection (macOptionClickForcesSelection below).
  const showCopied = () => {
    copied = true;
    if (copiedTimer) clearTimeout(copiedTimer);
    copiedTimer = setTimeout(() => (copied = false), 1000);
  };
  const writeClipboard = async (text: string): Promise<boolean> => {
    if (!text || !navigator.clipboard) return false;
    try {
      await navigator.clipboard.writeText(text);
      showCopied();
      return true;
    } catch {
      return false;
    }
  };

  // A program in the workspace set the clipboard (OSC 52, e.g. Claude Code's /copy). WebKit
  // refuses a write that no tap started, so a refused one waits for the user to tap Copy.
  let copyOffer = $state<string | null>(null);
  let voiceHelpOpen = $state(false);
  let dictationSetupOpen = $state(false);
  let copySeq = 0;
  const copyFromProgram = async (text: string) => {
    const seq = ++copySeq;
    copyOffer = null;
    if (!(await writeClipboard(text)) && seq === copySeq) copyOffer = text;
  };
  // Opened inside the tap, with nothing awaited first: the share sheet and a new tab both need the
  // tap's user activation. The scheme is checked again here, right before the link is followed.
  const openRequested = (request: { id: string; url: string }) => {
    if (isOpenableUrl(request.url)) openTerminalLink(request.url, { ios: isIOSWebKit(navigator.userAgent, navigator.maxTouchPoints), share: store.shareLinks, choosy: store.choosyLinks });
    store.answerOpenRequest(request.id);
  };
  const acceptCopyOffer = async () => {
    if (copyOffer !== null && (await writeClipboard(copyOffer))) copyOffer = null;
  };

  // Buttons must not steal focus from the terminal, or the soft keyboard closes.
  const keepFocus = (e: Event) => e.preventDefault();

  // Entering select mode blurs the terminal so the soft keyboard drops: with xterm's hidden
  // textarea focused, a long-press goes to that field instead of starting a selection.
  // Leaving select mode refocuses so typing (and the keyboard) resume.
  const toggleSelect = async () => {
    if (!term) return;
    if (snapshot) {
      snapshot = null;
      term.focus();
      return;
    }
    term.clearSelection();
    term.blur();
    const taken = snapshotBuffer(term.buffer.active, term.cols);
    snapshot = { ...taken, metrics: snapshotMetrics(taken) };
    await tick();
    const line = snapshotEl?.children[snapshot.viewportLine] as HTMLElement | undefined;
    if (snapshotEl && line) snapshotEl.scrollTop = line.offsetTop + snapshot.viewportRow * snapshot.metrics.lineHeight;
  };

  // The snapshot is drawn with xterm's own metrics (its rows' font and the letter spacing that
  // fits ASCII to a cell), so every row lands where the terminal drew it. Like xterm, any other
  // glyph gets its own letter spacing, measured here, so that it fills exactly its cells.
  interface SnapshotMetrics {
    font: string;
    letterSpacing: string;
    lineHeight: number;
    width?: number;
    rowsHeight: number;
    fit: Map<string, number>;
  }
  const glyphKey = (run: Run) => `${run.style.bold ? 'b' : ''}${run.style.italic ? 'i' : ''}:${run.text}`;
  const snapshotMetrics = (taken: TerminalSnapshot): SnapshotMetrics => {
    const rows = container?.querySelector<HTMLElement>('.xterm-rows');
    const screen = container?.querySelector<HTMLElement>('.xterm-screen');
    const cs = rows ? getComputedStyle(rows) : null;
    const font = cs ? `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}` : `${store.terminalFontSize}px ${term?.options.fontFamily ?? 'monospace'}`;
    const width = screen?.getBoundingClientRect().width || undefined;
    const lineHeight = rowHeight();
    return {
      font,
      letterSpacing: cs?.letterSpacing ?? 'normal',
      lineHeight,
      width,
      rowsHeight: (term?.rows ?? 0) * lineHeight,
      fit: width && term ? fitGlyphs(taken, font, width / term.cols) : new Map(),
    };
  };
  const SAMPLE = 32;
  const fitGlyphs = (taken: TerminalSnapshot, font: string, cellWidth: number) => {
    const glyphs = new Map<string, Run>();
    for (const line of taken.lines) for (const row of line.rows) for (const run of row.runs) if (run.cells) glyphs.set(glyphKey(run), run);
    const fit = new Map<string, number>();
    if (glyphs.size === 0 || !container) return fit;
    const probe = document.createElement('div');
    probe.style.cssText = `position:absolute;visibility:hidden;white-space:pre;letter-spacing:0;font:${font};font-kerning:none`;
    const spans = [...glyphs].map(([key, run]) => {
      const span = document.createElement('span');
      // As xterm's WidthCache: a repeated sample, divided back, averages out sub-pixel rounding.
      span.textContent = run.text.repeat(SAMPLE);
      if (run.style.bold) span.style.fontWeight = 'bold';
      if (run.style.italic) span.style.fontStyle = 'italic';
      probe.append(span, document.createElement('br'));
      return { key, run, span };
    });
    container.append(probe);
    for (const { key, run, span } of spans) {
      const natural = span.getBoundingClientRect().width / SAMPLE;
      if (natural > 0) fit.set(key, run.cells! * cellWidth - natural);
    }
    probe.remove();
    return fit;
  };

  const runStyle = (run: Run, fit: Map<string, number>) => {
    const s = run.style;
    const spacing = run.cells ? fit.get(glyphKey(run)) : undefined;
    return [
      s.fg && `color:${s.fg}`,
      s.bg && `background-color:${s.bg}`,
      s.bold && 'font-weight:bold',
      s.italic && 'font-style:italic',
      (s.underline || s.strike) && `text-decoration:${[s.underline && 'underline', s.strike && 'line-through'].filter(Boolean).join(' ')}`,
      spacing !== undefined && `letter-spacing:${spacing}px`,
    ]
      .filter(Boolean)
      .join(';');
  };

  const copySnapshot = (e: ClipboardEvent) => {
    const text = window.getSelection()?.toString();
    if (!text || !e.clipboardData) return;
    e.clipboardData.setData('text/plain', dedentCopied(text));
    e.preventDefault();
  };

  // Attached agent-browser sessions for this workspace (name === workspace id or `<id>__…`).
  // The BrowserPicker routes on the count: none → start, one → open, several → a dropdown.
  const browserSessions = $derived(store.active ? store.browserSessionsFor(store.active) : []);
  const canStartBrowser = $derived(!!store.active && store.supportsBrowser(store.active.machineId));
  // The project's stages, offered by the picker only when this machine's agent takes `setStage`.
  const stages = $derived(
    store.active && store.supportsStages(store.active.machineId) ? (store.active.stages ?? []) : undefined,
  );
  const openBrowserSession = (name: string) => {
    const ws = store.active;
    if (ws) store.openBrowserView(ws.machineId, name);
  };
  const startBrowser = () => {
    const ws = store.active;
    if (ws) store.startBrowser(ws.machineId, ws.id);
  };
  // Real rendered cell height, used to turn a touch drag's pixels into a line count. Measured
  // from a rendered row rather than container.clientHeight / term.rows: that estimate balloons
  // for ~150ms after the keyboard closes (container already full height, term.rows not refit
  // yet), making a swipe barely scroll. The cell height depends only on the font, so it stays
  // correct through resizes and the height transition. Falls back to the estimate, then 16.
  const rowHeight = () => {
    const row = container?.querySelector('.xterm-rows')?.firstElementChild as HTMLElement | null;
    const measured = row?.getBoundingClientRect().height ?? 0;
    if (measured > 0) return measured;
    return term && term.rows ? container.clientHeight / term.rows : 16;
  };
  const zoom = (delta: 1 | -1) => store.setTerminalFontSize(store.terminalFontSize + delta);

  // Apply zoom: changing the font reflows the grid, so refit to recompute cols/rows
  // (which fires onResize → store.resize → pty resize). Guarded so it skips the initial
  // run where the terminal already mounted at this size.
  $effect(() => {
    const size = store.terminalFontSize;
    if (term && fit && term.options.fontSize !== size) {
      term.options.fontSize = size;
      fit.fit();
    }
  });

  // Unstick a wedged display: clear xterm and re-attach. The agent tears down the old
  // tmux client and spawns a fresh one, which makes tmux redraw the full screen — the
  // same path as leaving and re-entering, but in place. reset() clears stale rows so the
  // redraw lands clean.
  const refresh = () => {
    if (!term) return;
    term.reset();
    store.attach(term.cols, term.rows);
  };

  // Re-claim a workspace that was opened on another device: clear the stale rows and
  // re-attach (which evicts the other viewer on the agent), then drop the overlay.
  const takeOver = () => {
    if (!term) return;
    term.reset();
    store.takeOver(term.cols, term.rows);
  };

  // iOS has no native long-press paste into xterm's hidden textarea, so paste is a
  // bar button: the tap is the user gesture clipboard reads require. An image on the
  // clipboard is uploaded to the workspace (store.sendPutFile, which types the saved
  // path back via fileStored); plain text goes through xterm's paste path (incl.
  // bracketed-paste). A denied/empty clipboard is a no-op, not an error.
  const paste = async () => {
    // The clipboard text reaches the pty without passing through the Android adapter.
    androidInput?.resetContext();
    try {
      if (navigator.clipboard?.read) {
        const result = await pasteFromClipboard(await navigator.clipboard.read());
        if (result.kind === 'file') {
          store.sendPutFile(result.name, result.bytes);
          return;
        }
        if (result.kind === 'text') {
          term?.paste(result.text);
          return;
        }
        return;
      }
    } catch {
      // read() unavailable/denied — fall through to the text-only path below
    }
    try {
      const text = await navigator.clipboard?.readText();
      if (text) term?.paste(text);
    } catch {
      // clipboard read denied or unavailable — nothing to paste
    }
  };

  // Attach a file chosen from the OS file picker (gallery/camera/documents). Same upload path
  // as paste: bytes → agent .tmp/files/ → the stored path is typed into the terminal. Any type
  // is allowed; sendPutFile enforces the size ceiling.
  const pickFile = async (file: File) => {
    const { name, bytes } = await fileToUpload(file);
    store.sendPutFile(name, bytes);
  };

  onMount(() => {
    const ios = isIOSWebKit(navigator.userAgent, navigator.maxTouchPoints);
    // A pairing or workspace link is the running app's to handle; opened, it would act in another page.
    const openLink = (uri: string) => {
      if (!store.openPairingLink(uri) && !store.openWorkspaceLink(uri)) openTerminalLink(uri, { ios, share: store.shareLinks, choosy: store.choosyLinks });
    };
    const t = new Terminal({
      cursorBlink: true,
      fontSize: store.terminalFontSize,
      convertEol: false,
      // Let ⌥-drag force a local selection even when a foreground app (Claude Code)
      // has mouse tracking on, so desktop copy-on-select still works in a session.
      macOptionClickForcesSelection: true,
      // Hardware ⌥/Alt + key sends ESC+key (Meta) instead of the macOS-composed
      // character (⌥e → ´), so readline/word-motion chords (⌥b/⌥f/⌥d/⌥.) reach the
      // shell. ⌥+arrow/backspace are caught by attachCustomKeyEventHandler below
      // before xterm sees them, so this only governs ⌥+printable. Dead keys
      // (⌥e/⌥u/⌥i/⌥n) still compose and are intentionally out of scope.
      macOptionIsMeta: true,
      // OSC 8 hyperlinks (a label carrying a hidden URL, e.g. Claude Code's file/doc links)
      // are inert unless a linkHandler is set — the WebLinksAddon only handles plain-text
      // URLs. Both route through openTerminalLink, which picks the platform-correct open
      // strategy (see terminal-link.ts).
      linkHandler: {
        activate: (_event, uri) => openLink(uri),
      },
    });
    term = t;
    const f = new FitAddon();
    fit = f;
    t.loadAddon(f);
    t.loadAddon(new WebLinksAddon((_event, uri) => openLink(uri)));
    t.registerLinkProvider(
      workspaceIdLinkProvider(t, idTarget, (ws) => store.open(ws)),
    );
    t.open(container);
    idUnderlines = attachWorkspaceIdUnderlines(t, (id) => idTarget(id) !== null);
    f.fit();
    t.parser.registerOscHandler(52, (data) => {
      const text = parseOsc52(data);
      if (text) void copyFromProgram(text);
      return true;
    });
    store.onOutput = (data) => t.write(data);
    store.onInjectedInput = () => androidInput?.resetContext();
    // Sticky Ctrl/Alt transform for a single typed character (keyboard bar modifiers).
    // processTypedInput is a no-op for multi-char data, so it is safe for composed words.
    const sendTyped = (data: string) => {
      const result = processTypedInput(data, { ctrl, alt });
      ctrl = result.ctrl;
      alt = result.alt;
      store.sendInput(result.output);
      // The Android field holds the letter as typed, not the control byte the pty got.
      if (result.output !== data) androidInput?.resetContext();
    };
    t.onData(sendTyped);
    // On Android, xterm's composition handling desyncs from the pty; take over the hidden
    // textarea and drive input ourselves. iOS keeps xterm's native path. onData still
    // carries paste (xterm's paste handler is left intact).
    if (isAndroid(navigator.userAgent) && t.textarea) {
      // Listen on `container` (an ancestor of xterm's textarea) so our capture-phase handlers
      // run before xterm's textarea listeners and can shield them (see android-input.ts).
      androidInput = attachAndroidInput(container, t.textarea, { send: sendTyped, log: inputLog });
    }
    // Hardware-keyboard ⌘/⌥ + arrow/backspace → macOS word/line editing chords.
    // We send the sequence ourselves and swallow the event (preventDefault stops the
    // browser's own ⌘+← back-navigation); everything else falls through to xterm.
    t.attachCustomKeyEventHandler((e) => {
      if (e.type !== 'keydown') return true;
      const seq = editChordFromEvent(e.key, { meta: e.metaKey, alt: e.altKey });
      if (seq === null) return true;
      e.preventDefault();
      store.sendInput(seq);
      return false;
    });
    t.onResize(({ cols, rows }) => store.resize(cols, rows));
    store.attach(t.cols, t.rows);
    // Self-heal: when the active machine recovers from a drop, re-attach in place (same as the
    // manual 🔄) so the terminal resumes instead of staying frozen on its last frame.
    store.onReattach = refresh;

    const onWindowResize = () => f.fit();
    window.addEventListener('resize', onWindowResize);
    const onVisible = () => {
      if (document.visibilityState === 'visible') store.returnToForeground();
    };
    document.addEventListener('visibilitychange', onVisible);
    // Refit when the keyboard opens/closes and the visible area changes.
    const stopViewport = trackViewport(() => f.fit());
    // Drive the header/drawer split off the shared 980px "wide" breakpoint.
    const stopWide = trackWide((m) => (wide = m));
    const stopStatusInline = trackStatusInline((m) => (statusInline = m));
    // The .terminal-screen height is animated (transition: height), so the fit() above
    // runs while the container is still mid-animation and computes too few rows. Re-fit
    // once the height settles so xterm fills the final size. transitionend bubbles up
    // from .terminal-screen (an ancestor of `container`).
    const onTransitionEnd = (e: Event) => {
      if ((e as TransitionEvent).propertyName === 'height') f.fit();
    };
    const screen = container.closest('.terminal-screen');
    screen?.addEventListener('transitionend', onTransitionEnd);
    scroll = attachTerminalScroll(container, () => !selectMode, rowHeight);
    copySelect = attachCopyOnSelect(container, t, (text) => void writeClipboard(text));
    if (store.autoFocus) t.focus();

    return () => {
      window.removeEventListener('resize', onWindowResize);
      document.removeEventListener('visibilitychange', onVisible);
      screen?.removeEventListener('transitionend', onTransitionEnd);
      stopViewport();
      stopWide();
      stopStatusInline();
      scroll?.destroy();
      scroll = null;
      copySelect?.destroy();
      copySelect = null;
      idUnderlines?.destroy();
      idUnderlines = null;
      androidInput?.destroy();
      androidInput = null;
      if (copiedTimer) clearTimeout(copiedTimer);
      store.onOutput = null;
      store.onInjectedInput = null;
      store.onReattach = null;
      term = null;
      fit = null;
      t.dispose();
    };
  });
</script>

<div class="terminal-screen">
  <header>
    <button type="button" class="icon" aria-label={msg().terminal.back} onclick={() => store.back()}>‹</button>
    <span class="title">
      <span class="project-line">
        <span class="project" data-testid="header-project" style:color={store.active ? store.projectColorOf(store.active) : null}>{projectLabel}</span>
        {#if showMachine && activeMachine?.name}
          <span class="machine" data-testid="header-machine">{activeMachine.name}</span>
        {/if}
        {#if store.active}<WorkspaceId id={store.active.id} />{/if}
      </span>
      <span class="name" data-testid="header-name">{store.active?.name ?? ''}</span>
    </span>
    {#if wide}
      <button type="button" class="icon" aria-label={msg().terminal.files} onclick={() => store.openBrowser()}>📁</button>
      {#if store.active}
        <BrowserPicker
          sessions={browserSessions}
          workspaceId={store.active.id}
          canStart={canStartBrowser}
          onOpen={openBrowserSession}
          onStart={startBrowser}
        />
      {/if}
    {/if}
    {#if statusInline && store.active}
      <StatusPicker
        status={store.active.status}
        label={statusLabel(store.active)}
        waiting={readsWaiting(store.active)}
        canWait={store.supportsWaiting(store.active.machineId)}
        onSelect={(s) => store.setWorkspaceStatus(s)}
        {stages}
        stage={store.active.stage}
        onStage={(name) => store.setWorkspaceStage(name)}
      />
      <button type="button" class="icon" aria-label={msg().terminal.nextWorkspace} title={store.nextWorkspace ? msg().terminal.nextTitle(store.nextWorkspace.name) : msg().terminal.nothingNeedsYou} disabled={!store.nextWorkspace} onclick={() => store.openNext()}>⏭</button>
    {/if}
    {#if wide}
      <button type="button" class="icon" aria-label={msg().terminal.close} onclick={() => store.closeActive()}>✕</button>
    {/if}
    <button type="button" class="icon" aria-label={msg().terminal.menu} aria-haspopup="dialog" aria-expanded={menuOpen} onpointerdown={keepFocus} onclick={() => (menuOpen = !menuOpen)}>☰</button>
  </header>
  <SharedFileConfirm {store} />
  {#if copyOffer !== null}
    <CopyOffer text={copyOffer} onCopy={acceptCopyOffer} onDismiss={() => (copyOffer = null)} />
  {/if}
  <div class="term" class:android={androidDevice} class:selecting={selectMode} bind:this={container}>
    <!-- Over the terminal's top, never in the header or in the flow: the header keeps its buttons
         and the terminal keeps its size. A wide screen shows it in the sidebar instead. -->
    {#if (!wide && store.updateReady) || store.openRequest || store.activeGrantAsk}
      <div class="overlays">
        {#if !wide && store.updateReady}<UpdateBar {store} />{/if}
        {#if store.activeGrantAsk}
          {@const ask = store.activeGrantAsk}
          <GrantAskCard {ask} onDecide={(approve) => store.decideGrant(ask, approve)} onHistory={() => store.openGrantHistory()} />
        {/if}
        {#if store.openRequest}
          {@const request = store.openRequest}
          <OpenUrlCard url={request.url} onOpen={() => openRequested(request)} onDismiss={() => store.answerOpenRequest(request.id)} />
        {/if}
      </div>
    {/if}
    {#if snapshot}
      <div
        class="snapshot"
        bind:this={snapshotEl}
        oncopy={copySnapshot}
        style:font={snapshot.metrics.font}
        style:letter-spacing={snapshot.metrics.letterSpacing}
        style:line-height="{snapshot.metrics.lineHeight}px"
        style:--row-width={snapshot.metrics.width ? `${snapshot.metrics.width}px` : undefined}
        style:--rows-height="{snapshot.metrics.rowsHeight}px"
      >
        {#each snapshot.lines as line}<div class="line">{#each line.rows as row, i}<span class="row" class:cont={i > 0} data-pad={' '.repeat(row.pad)}>{#each row.runs as run}<span style={runStyle(run, snapshot.metrics.fit)}>{run.text}</span>{/each}</span>{/each}</div>{/each}
      </div>
    {/if}
    {#if copied}<div class="copied-toast" class:above={!!store.call} role="status">{msg().terminal.copied}</div>{/if}
    <!-- To the right: Claude's questions, answered down here during a call, start at the left. -->
    {#if store.call}
      <div class="call-float"><CallControls call={store.call} onMute={() => store.toggleCallMute()} onSpeaker={() => store.toggleCallSpeaker()} onHangUp={() => store.hangUp()} /></div>
    {/if}
    {#if store.readAloud}
      <ReadAloudPlayer
        player={store.readAloud}
        onToggle={() => store.toggleReadAloud()}
        onSkip={(s) => store.skipReadAloud(s)}
        onClose={() => store.closeReadAloud()}
        rate={store.readAloudRate}
        onRate={(r) => store.setReadAloudRate(r)}
      />
    {/if}
    {#if store.readAloudNotice}
      <!-- Above the player when both show: an ElevenLabs failure says so while the phone reads. -->
      <div class="read-aloud-notice" class:above={!!store.readAloud} role="status">
        <span>{store.readAloudNotice}</span>
        {#if store.readAloudVoiceHelp}
          <button type="button" class="help" onclick={() => (voiceHelpOpen = true)}>{msg().readAloud.howToFix}</button>
        {/if}
        <button type="button" aria-label={msg().readAloud.dismiss} onpointerdown={keepFocus} onclick={() => store.dismissReadAloudNotice()}>✕</button>
      </div>
    {/if}
  </div>
  {#if dictationSetupOpen}
    <DictationSetup
      options={setupOptions(store.dictationPresets, store.presetKeys, store.activeKeyRoute)}
      onOpenSettings={(provider) => store.openDictationKeySettings(provider)}
      onClose={() => (dictationSetupOpen = false)}
    />
  {/if}
  {#if store.grantHistory && store.active && store.grantHistory.machineId === store.active.machineId && store.grantHistory.workspaceId === store.active.id}
    <GrantHistory entries={store.grantHistory.entries} onClose={() => store.closeGrantHistory()} />
  {/if}
  {#if voiceHelpOpen}
    <VoiceHelp platform={voicePlatform(navigator.userAgent, navigator.maxTouchPoints)} trouble={store.readAloudVoiceHelp ?? 'silent'} onClose={() => (voiceHelpOpen = false)} />
  {/if}
  <WorkspaceMenu
    bind:open={menuOpen}
    {wide}
    showStatus={!statusInline}
    showNext={!statusInline}
    hasNext={store.nextWorkspace !== null}
    onNext={() => store.openNext()}
    fontSize={store.terminalFontSize}
    canZoomIn={store.terminalFontSize < TERMINAL_FONT_MAX}
    canZoomOut={store.terminalFontSize > TERMINAL_FONT_MIN}
    status={store.active?.status ?? 'needs-feedback'}
    statusLabel={store.active ? statusLabel(store.active) : undefined}
    waiting={store.active ? readsWaiting(store.active) : false}
    canWait={store.active ? store.supportsWaiting(store.active.machineId) : false}
    {stages}
    stage={store.active?.stage}
    urgent={store.active?.urgent ?? false}
    lead={store.active?.lead ?? false}
    canLead={store.canLead}
    github={store.active?.github}
    browserSessions={browserSessions}
    browserWorkspaceId={store.active?.id ?? ''}
    canStartBrowser={canStartBrowser}
    canGrantHistory={store.canShowGrantHistory}
    onGrantHistory={() => store.openGrantHistory()}
    onRefresh={refresh}
    onZoomIn={() => zoom(1)}
    onZoomOut={() => zoom(-1)}
    onFiles={() => store.openBrowser()}
    onNewWorkspace={() => store.goCreate()}
    onOpenBrowser={openBrowserSession}
    onStartBrowser={startBrowser}
    onSetStatus={(s) => store.setWorkspaceStatus(s)}
    onSetStage={(name) => store.setWorkspaceStage(name)}
    onSetLead={(l) => store.setWorkspaceLead(l)}
    onSetUrgent={(u) => store.setWorkspaceUrgent(u)}
    onClose={() => store.closeActive()}
  />
  <KeyboardBar
    send={(seq) => {
      // The bar writes straight to the pty, so the Android adapter never sees these keys:
      // start its field over, which also ends a word the keyboard still has open.
      androidInput?.resetContext();
      store.sendInput(seq);
    }}
    {paste}
    {selectMode}
    onToggleSelect={toggleSelect}
    dictation={store.dictationState}
    onDictate={() => store.toggleDictation()}
    onCancelDictation={store.voiceCancellable ? () => store.cancelDictation() : undefined}
    presets={store.dictationPresets}
    currentPresetId={store.currentPresetId}
    presetKeys={store.presetKeys}
    onSelectPreset={(id) => store.selectPreset(id)}
    onAddPreset={() => store.addDictationPreset()}
    onSetupDictation={() => (dictationSetupOpen = true)}
    onPickFile={pickFile}
    onCall={store.canCall ? () => store.startCall() : undefined}
    calling={store.call !== null}
    onReadAloud={store.canReadAloud && !store.call ? () => store.startReadAloud() : undefined}
    readAloudBadge={READ_ALOUD_BADGES[store.readAloudSource]}
    readAloudMenu={store.canReadWithElevenLabs
      ? {
          source: store.readAloudSource,
          voiceName: elevenLabsVoice(store.readAloudVoice).name,
          elevenLabsMissing: store.dictationKey('elevenlabs') ? null : msg().readAloud.noKeyHere,
        }
      : undefined}
    onSelectReadAloud={(source) => store.setReadAloudSource(source)}
    onSetElevenLabsKey={() => store.openDictationKeySettings('elevenlabs')}
    onChooseVoice={() => store.openReadAloudSettings()}

    bind:ctrl
    bind:alt
    bind:meta
  />
  {#if store.terminalState === 'moved'}
    <div class="overlay">
      <p>{msg().terminal.openedElsewhere}</p>
      <div class="overlay-actions">
        <button type="button" class="primary" onclick={takeOver}>{msg().terminal.takeOver}</button>
        <button type="button" onclick={() => store.back()}>{msg().terminal.backToList}</button>
      </div>
    </div>
  {/if}
</div>

<style>
  /* --app-height mirrors the visible viewport (visualViewport.height while the
     keyboard is up, innerHeight otherwise — see viewport.ts). We subtract the chrome
     that App.svelte's <main> adds around us (top safe-area inset + 0.75rem bottom
     padding) so the screen fits exactly inside the visible area; otherwise the bottom
     (incl. the keyboard bar) is pushed under the on-screen keyboard. Falls back to dvh. */
  /* App.svelte's <main> drops its bottom padding for the terminal view (.flush), so
     we only subtract the top inset here and the screen fills down to the viewport
     bottom; the keyboard bar's own bottom inset clears the home indicator. */
  .terminal-screen {
    position: relative;
    display: flex;
    flex-direction: column;
    height: calc(var(--app-height, 100dvh) - env(safe-area-inset-top, 0px));
    overflow: hidden;
    transition: height 0.15s ease-out;
  }
  @media (prefers-reduced-motion: reduce) {
    .terminal-screen { transition: none; }
  }
  header { display: flex; justify-content: space-between; align-items: center; gap: 0.5rem; }
  header button.icon {
    flex: 0 0 auto;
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
  header button.icon:active { background: var(--surface-press); }
  header button.icon:disabled { opacity: 0.4; }
  .title { container-type: inline-size; flex: 1; min-width: 0; display: flex; flex-direction: column; line-height: 1.2; }
  .project-line { display: flex; align-items: center; gap: 0.4rem; min-width: 0; overflow: hidden; }
  .project { flex: 0 1000000 auto; min-width: 0; color: var(--text-dim); font-size: 0.75rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .machine {
    flex: 0 1000 auto;
    min-width: 2rem;
    font-size: 0.65rem;
    font-weight: 600;
    color: var(--text-dim);
    background: var(--surface-press);
    border: 1px solid var(--border);
    padding: 0 0.4rem;
    border-radius: 999px;
    max-width: 7rem;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  /* Two panes on a narrow screen: the id keeps the line, and the list beside it names the machine. */
  @container (max-width: 8rem) {
    .machine { display: none; }
  }
  .name { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  /* touch-action: none keeps a one-finger drag ours: without it iOS WebKit can decide
     mid-gesture to scroll on the compositor thread and then ignores our touchmove
     preventDefault, stranding the swipe after one line.
     -webkit-touch-callout: none stops iOS from holding back a touch that starts on a text
     cell for the callout/text-interaction heuristic, which otherwise swallows the first
     touchmoves of the drag — so a swipe begun on text scrolls as fast as one begun on a
     blank row. In select mode we hand both back to the browser so native long-press text
     selection works on the snapshot. */
  .term {
    flex: 1;
    min-height: 0;
    position: relative;
    touch-action: none;
    -webkit-touch-callout: none;
  }
  .term.selecting { touch-action: auto; -webkit-touch-callout: default; }
  /* Above xterm and select mode's snapshot: the card must be seen, and never shrinks the terminal. */
  .overlays { position: absolute; top: 0.5rem; left: 0.5rem; right: 0.5rem; z-index: 11; display: flex; flex-direction: column; gap: 0.5rem; }
  .call-float { position: absolute; right: 0.5rem; bottom: 0.5rem; max-width: calc(100% - 1rem); z-index: 11; }
  /* Drawn inside xterm's screen, under its helper layers and under select mode's snapshot. */
  .term :global(.workspace-id-underlines) { position: absolute; inset: 0; pointer-events: none; }
  .term :global(.workspace-id-underlines > div) { position: absolute; height: 1px; background: rgba(255, 255, 255, 0.7); }
  /* Above xterm's own layers (its helpers and decorations stack up to z-index 7). The colours
     are xterm's default theme and the runs carry each cell's own, so opening select mode does
     not visibly change the screen. */
  .snapshot {
    position: absolute;
    inset: 0;
    z-index: 10;
    overflow-x: hidden;
    overflow-y: auto;
    overscroll-behavior: contain;
    background: #000;
    color: #fff;
    white-space: pre;
    user-select: text;
    -webkit-user-select: text;
  }
  .snapshot .line { width: var(--row-width, auto); overflow: hidden; }
  /* xterm's rows start at the top of the screen and leave the remainder of a row at the
     bottom; this room lets the snapshot scroll its viewport row to the top in every case,
     where a clamped scroll would draw every row lower than the terminal did. */
  .snapshot::after { content: ''; display: block; height: max(0px, calc(100% - var(--rows-height, 0px))); }
  /* A paragraph is drawn row by row as the terminal drew it: each later row starts on a new
     line with the indent its text dropped. Generated content is neither selected nor copied,
     so a copy still reads the paragraph as one line. */
  .snapshot .row.cont::before { content: '\A' attr(data-pad); }
  .snapshot .row:empty::after { content: ' '; }
  /* DO NOT remove or "simplify" this rule — it fixes inverted (LTR) Arabic/RTL rendering on
     Android. It looks like a no-op because the bug only reproduces when an Arabic word splits
     across per-character spans, which needs a device font (jsdom and desktop Blink render a
     merged single span correctly, so no test catches a regression here).
     Android-only RTL fix. xterm renders each row's cells as spans and injects
     `.xterm-rows span { display: inline-block }`. An inline-block span is an atomic bidi
     object, so the engine lays sibling spans out in the row's ltr order and never reorders
     across them. It only *looks* right when a whole Arabic word lands in ONE span — which
     happens when its glyph widths are uniform (iOS fonts, desktop). When glyph widths vary
     (Android's monospace Arabic fallback), xterm's per-cell width correction differs per
     char, so the word can't be merged and splits into per-character spans — each a separate
     inline-block box, laid out left-to-right → the word reads reversed. Forcing the spans
     back to `display: inline` lets the browser's bidi reorder the Arabic run across the
     span boundaries (verified in Blink for both pure and mixed lines). Gated to .android so
     WebKit's already-correct path is untouched. Cost: `height:100%` no-ops on inline, so a
     cell's background box follows the line box instead (~1px), acceptable for readable RTL.
     jsdom has no bidi/layout engine; the visual result is validated on-device. */
  .term.android :global(.xterm-rows span) {
    display: inline !important;
  }
  .read-aloud-notice {
    position: absolute;
    left: 8px;
    right: 8px;
    bottom: 12px;
    z-index: 10;
    display: flex;
    align-items: center;
    gap: 0.5rem;
    padding: 0.5rem 0.75rem;
    border: 1px solid var(--border);
    border-radius: 8px;
    background: var(--surface);
    color: var(--text);
    font-size: 0.9rem;
    touch-action: manipulation;
  }
  .read-aloud-notice.above { bottom: 76px; }
  .read-aloud-notice span { flex: 1; }
  .read-aloud-notice button {
    min-width: 36px;
    min-height: 36px;
    border: 1px solid var(--border);
    border-radius: 5px;
    background: transparent;
    color: var(--text);
    touch-action: manipulation;
  }
  .read-aloud-notice .help {
    padding: 0 0.75rem;
    border-color: var(--accent);
    white-space: nowrap;
  }
  .copied-toast {
    position: absolute;
    left: 50%;
    bottom: 12px;
    transform: translateX(-50%);
    z-index: 10;
    padding: 0.3rem 0.8rem;
    border-radius: 999px;
    background: rgba(31, 157, 85, 0.95);
    color: #fff;
    font: 600 13px system-ui, sans-serif;
    pointer-events: none;
  }
  .copied-toast.above { bottom: 72px; }
  .overlay {
    position: absolute; inset: 0; display: flex; flex-direction: column;
    align-items: center; justify-content: center; gap: 1.25rem;
    background: rgba(0, 0, 0, 0.85); color: #fff;
  }
  .overlay p { margin: 0; font-size: 1.05rem; }
  .overlay-actions { display: flex; gap: 0.75rem; }
  .overlay-actions button {
    height: 44px;
    padding: 0 1.1rem;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--surface);
    color: var(--text);
    font: 600 16px system-ui, sans-serif;
    touch-action: manipulation;
  }
  .overlay-actions button:active { background: var(--surface-press); }
  .overlay-actions button.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
  .overlay-actions button.primary:active { background: var(--accent-press); }
</style>
