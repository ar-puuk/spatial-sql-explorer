<script lang="ts">
  // A geometry caveat is a successful load with a caveat (FR-014), not a failure, so it is a notice over the map,
  // not a bar that pushes the app down (spec 015). Issue 9: invalid geometries are repaired when the file opens, so
  // the notice says what was repaired, what could not be (left off the map, still in the table) and what had no
  // geometry at all, with a Details list of the rows. Dismissible, since it stays true while the result is shown.
  import type { GeometryIssueRow } from '@spatial-explorer/core'
  import Icon from './Icon.svelte'

  interface Props {
    /** Rows of the result on show with no usable geometry. */
    invalidGeometryCount: number
    /** What happened to the file's own rows on open; null when the result on show is not the file's layer. */
    issues: { repaired: number; unrepairable: number; noGeometry: number } | null
    loadIssues: () => Promise<{ rows: GeometryIssueRow[]; total: number }>
  }
  let { invalidGeometryCount, issues, loadIssues }: Props = $props()
  let dismissed = $state(false)
  let open = $state(false)
  let loaded = $state<{ rows: GeometryIssueRow[]; total: number } | null>(null)
  const nf = new Intl.NumberFormat()

  const geometries = (n: number): string => `${nf.format(n)} invalid ${n === 1 ? 'geometry' : 'geometries'}`
  let message = $derived.by(() => {
    if (!issues) return `${nf.format(invalidGeometryCount)} ${invalidGeometryCount === 1 ? 'row has' : 'rows have'} no usable geometry and ${invalidGeometryCount === 1 ? 'is' : 'are'} not drawn.`
    const { repaired, unrepairable, noGeometry } = issues
    const parts: string[] = []
    if (repaired > 0 && unrepairable === 0) parts.push(`${geometries(repaired)} ${repaired === 1 ? 'was' : 'were'} found and repaired.`)
    else if (repaired > 0) parts.push(`${geometries(repaired)} repaired, ${nf.format(unrepairable)} could not be repaired and ${unrepairable === 1 ? 'is' : 'are'} not drawn.`)
    else if (unrepairable > 0) parts.push(`${geometries(unrepairable)} could not be repaired and ${unrepairable === 1 ? 'is' : 'are'} not drawn.`)
    if (noGeometry > 0) parts.push(`${nf.format(noGeometry)} ${noGeometry === 1 ? 'row has' : 'rows have'} no geometry and ${noGeometry === 1 ? 'is' : 'are'} not drawn.`)
    return parts.join(' ')
  })
  let visible = $derived(issues ? issues.repaired + issues.unrepairable + issues.noGeometry > 0 : invalidGeometryCount > 0)

  const resultLabel = (s: GeometryIssueRow['status']): string => (s === 'repaired' ? 'Repaired' : s === 'unrepairable' ? 'Could not be repaired' : 'No geometry')

  async function toggle(): Promise<void> {
    open = !open
    if (open && !loaded) loaded = await loadIssues()
  }
</script>

{#if visible && !dismissed}
  <div class="notice" role="status">
    <Icon name="warning" />
    <span class="message">{message}</span>
    {#if issues}
      <button type="button" class="link" aria-expanded={open} onclick={() => void toggle()}>{open ? 'Hide details' : 'Details'}</button>
    {/if}
    <button type="button" class="close" aria-label="Dismiss" onclick={() => (dismissed = true)}><Icon name="close" size={14} /></button>
    {#if open}
      <div class="details">
        {#if !loaded}
          <p class="note">Loading…</p>
        {:else if loaded.rows.length === 0}
          <p class="note">No rows to list.</p>
        {:else}
          <div class="scroll">
            <table>
              <thead>
                <tr><th>Row</th><th>Result</th>{#each loaded.rows[0].values as v (v.column)}<th>{v.column}</th>{/each}</tr>
              </thead>
              <tbody>
                {#each loaded.rows as r (r.row)}
                  <tr>
                    <td class="num">{nf.format(r.row)}</td>
                    <td>{resultLabel(r.status)}</td>
                    {#each r.values as v (v.column)}<td>{v.value}</td>{/each}
                  </tr>
                {/each}
              </tbody>
            </table>
          </div>
          {#if loaded.total > loaded.rows.length}<p class="note">Showing the first {nf.format(loaded.rows.length)} of {nf.format(loaded.total)}.</p>{/if}
        {/if}
      </div>
    {/if}
  </div>
{/if}

<style>
  .notice {
    flex-wrap: wrap;
    position: absolute;
    top: 10px;
    left: 50%;
    z-index: 9;
    transform: translateX(-50%);
    display: flex;
    align-items: center;
    gap: 8px;
    max-width: min(560px, calc(100% - 24px));
    padding: 5px 6px 5px 10px;
    background: var(--se-warning-bg);
    border: 1px solid var(--se-warning-border);
    border-radius: var(--se-radius);
    box-shadow: var(--se-shadow-card);
    color: var(--se-text-primary);
    font-family: var(--se-font-ui);
    font-size: var(--se-font-size);
  }
  .notice > :global(.icon) {
    color: var(--se-warning);
  }
  .message {
    flex: 1;
    min-width: 0;
  }
  .close {
    display: grid;
    place-items: center;
    flex: none;
    width: 22px;
    height: 22px;
    padding: 0;
    border: 0;
    border-radius: var(--se-radius-sm);
    background: transparent;
    color: var(--se-text-secondary);
    cursor: pointer;
  }
  .close:hover {
    background: var(--se-control-hover);
    color: var(--se-text-primary);
  }
  .close:focus-visible,
  .link:focus-visible {
    outline: 2px solid var(--se-focus);
  }
  .link {
    flex: none;
    padding: 2px 4px;
    border: 0;
    background: transparent;
    color: var(--se-accent, var(--vscode-textLink-foreground));
    font: inherit;
    text-decoration: underline;
    cursor: pointer;
  }
  .details {
    flex-basis: 100%;
    min-width: 0;
    padding-top: 4px;
    border-top: 1px solid var(--se-warning-border);
  }
  .scroll {
    max-height: 220px;
    overflow: auto;
  }
  table {
    border-collapse: collapse;
    width: 100%;
    font-size: 12px;
  }
  th,
  td {
    padding: 2px 8px 2px 0;
    text-align: left;
    white-space: nowrap;
  }
  th {
    position: sticky;
    top: 0;
    background: var(--se-warning-bg);
    font-weight: 600;
  }
  .num {
    font-variant-numeric: tabular-nums;
  }
  .note {
    margin: 4px 0 0;
    color: var(--se-text-secondary);
    font-size: 12px;
  }
</style>
