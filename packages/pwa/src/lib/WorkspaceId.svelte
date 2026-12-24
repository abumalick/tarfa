<script lang="ts">
  const { id }: { id: string } = $props();
  const cut = $derived(id.lastIndexOf('-'));
</script>

<span class="workspace-id" data-testid="workspace-id"><span class="id-folder">{id.slice(0, cut)}</span><span class="id-number">{id.slice(cut)}</span></span>

<style>
  /* The id is what the user says or types to name a workspace. On a tight line its neighbours
     give way first, then the id's folder part; never its number, which tells two workspaces of
     one folder apart. Hence the neighbours' huge shrink factor: at 9999 WebKit still takes a
     hundredth of a pixel from the id, enough to draw its ellipsis. */
  .workspace-id {
    display: flex;
    flex: 0 1 auto;
    min-width: 0;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 0.7rem;
    color: var(--text-dim);
    background: var(--surface-press);
    border: 1px solid var(--border);
    padding: 0.05rem 0.4rem;
    border-radius: 999px;
    white-space: nowrap;
  }
  .id-folder { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
  .id-number { flex: 0 0 auto; }
</style>
