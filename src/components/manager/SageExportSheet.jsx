import { useState, useEffect, useMemo } from 'react'
import { useApp } from '../../AppContext'
import {
  getMovementsForSageExport,
  sageExportableMovements,
  buildSageCsv,
  markMovementsExported,
  movementEffectiveDate,
  sageProjectId,
  sageItemId,
  sageWarehouseName,
  countUnexportedBefore,
} from '../../lib/inventory'
import { downloadTextAsFile } from '../../lib/csvImport'
import { isoLocalDate } from '../../lib/format'
import { useBackClose } from '../../lib/backStack'
import Icon from '../shared/Icon'

// Prototype Sage Intacct export. Pick a date range, preview what would
// export, download the CSV, and stamp every included row's exported_at
// so the next export skips them. Toggle to include already-exported
// rows for re-issuing a corrected batch.
//
// Defaults are Sage Intacct standard transaction-type names + FiberLog
// location/project names used directly as codes. We'll layer code
// mappings (warehouse name → Sage warehouse code, etc) once the actual
// values are known.
export default function SageExportSheet({ onClose, initialSince = null, initialUntil = null }) {
  const { showToast, currentUser } = useApp()

  // Back closes the export sheet (mounted only when open). No data entry to
  // lose — just a date range — so no confirm.
  useBackClose(1, onClose)

  // Default range: the range passed in (e.g. the Consumption report's current
  // filter, so "Export to Sage" exports what you're viewing) else last 7 days.
  const defaultUntil = useMemo(() => initialUntil || isoLocalDate(new Date()), [initialUntil])
  const defaultSince = useMemo(() => {
    if (initialSince) return initialSince
    const d = new Date()
    d.setDate(d.getDate() - 7)
    return isoLocalDate(d)
  }, [initialSince])

  const [since, setSince] = useState(defaultSince)
  const [until, setUntil] = useState(defaultUntil)
  const [includeExported, setIncludeExported] = useState(false)
  // Staging traffic (warehouse ↔ truck/group loads + returns) is OFF by
  // default — the export is a consumption record, and until Sep 2026 the
  // default was shipping every load into a shared group to accounting as if
  // it were consumed. The opt-in is an escape hatch, not a mode anyone uses
  // routinely.
  const [includeStaging, setIncludeStaging] = useState(false)
  // Field returns (receipt_kind='field_return') are the one receive class
  // Sage can't learn about from the AP side — no PO, no invoice. OFF until
  // accounting says how they want UB…_R receipts booked (Aug 2026).
  const [includeFieldReturns, setIncludeFieldReturns] = useState(false)
  const [movements, setMovements] = useState([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [lastBatch, setLastBatch] = useState(null)

  // Unexported rows dated BEFORE this window but created inside it — a
  // reclass carries its original's work date, so a September correction of
  // an August row never shows in a September export. Surfaced, not fixed:
  // the accountant widens the range (or the period is closed and they book
  // it by hand).
  const [unexportedBefore, setUnexportedBefore] = useState(0)

  async function load() {
    setLoading(true)
    setError('')
    try {
      const sinceIso = since ? new Date(since + 'T00:00:00').toISOString() : null
      const [ms, before] = await Promise.all([
        getMovementsForSageExport({
          // Convert local dates to UTC ISO bounds. Inclusive of both endpoints.
          since: sinceIso,
          until: until ? new Date(until + 'T23:59:59.999').toISOString() : null,
          includeExported,
        }),
        countUnexportedBefore({ since: sinceIso }).catch(e => { console.warn('unexported-before count failed:', e); return 0 }),
      ])
      setMovements(ms)
      setUnexportedBefore(before)
    } catch (e) {
      console.error('Sage export load failed:', e)
      setError(e.message || String(e))
      setMovements([])
    } finally {
      setLoading(false)
    }
  }

  // Load on open + whenever filters change
  useEffect(() => { load() /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [since, until, includeExported])

  // Filter to exportable + count by type. Pass strict-consumption flag
  // so the same filter decision drives both the on-screen preview and
  // the CSV builder (buildSageCsv runs the same filter at write time).
  const filterOpts = useMemo(() => ({ includeStaging, includeFieldReturns }), [includeStaging, includeFieldReturns])
  // sageExportableMovements is the same call buildSageCsv makes, so the
  // preview, the counts and the file cannot drift apart. cancelledIds = a
  // reversal + the booking it undoes, both headed for this file — left out as
  // a pair (they net to zero and would only confuse accounting).
  const { rows: exportable, cancelledIds } = useMemo(
    () => sageExportableMovements(movements, filterOpts),
    [movements, filterOpts]
  )
  const skippedInternal = movements.length - exportable.length - cancelledIds.length
  const typeCounts = useMemo(() => {
    const c = {}
    for (const m of exportable) c[m.movement_type] = (c[m.movement_type] || 0) + 1
    return c
  }, [exportable])

  // Dry-run: build + download the EXACT same CSV as a real export but WITHOUT
  // stamping exported_at. Lets the accountant inspect what a batch would look
  // like — or re-pull an already-exported batch (with "Include already
  // exported" on) — with zero side effects. Committing the batch (mark
  // exported) stays a separate, deliberate click via handleDownload. Filename
  // is prefixed PREVIEW so it can't be mistaken for a delivered batch.
  function handlePreview() {
    if (exportable.length === 0) {
      setError('Nothing to preview in this range')
      return
    }
    setError('')
    const csv = buildSageCsv(movements, filterOpts)  // same filter as the real export
    const filename = `sage_PREVIEW_${since}_to_${until}.csv`
    downloadTextAsFile(filename, csv)
    showToast(`Previewed ${exportable.length} movement${exportable.length === 1 ? '' : 's'} — not marked exported`)
  }

  async function handleDownload() {
    if (exportable.length === 0) {
      setError('Nothing to export in this range')
      return
    }
    setSubmitting(true)
    setError('')
    try {
      const csv = buildSageCsv(movements, filterOpts)  // applies the filter internally
      const includedIds = exportable.map(m => m.id)
      // Stamp the batch first — markMovementsExported creates the parent
      // batch row + sets exported_at/export_batch_id on every movement.
      // Cancelled reversal pairs are stamped too even though they are not in
      // the file: this batch settles them. Unstamped, they would sit
      // unexported forever and trip the "dated before this window" warning on
      // every later export.
      const batch = await markMovementsExported([...includedIds, ...cancelledIds], {
        userId: currentUser?.id,
        notes: `Sage export · ${since} → ${until}`,
      })
      const filename = `sage_export_${since}_to_${until}_${batch.id.slice(0, 8)}.csv`
      downloadTextAsFile(filename, csv)
      setLastBatch({ batchId: batch.id, count: includedIds.length, filename })
      showToast(`Exported ${includedIds.length} movement${includedIds.length === 1 ? '' : 's'}`)
      // Reload so the preview reflects the new exported_at stamps
      await load()
    } catch (e) {
      console.error('Sage export failed:', e)
      setError(e.message || String(e))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="overlay open" onClick={e => e.target === e.currentTarget && !submitting && onClose()}>
      <div className="overlay-sheet" style={{ maxWidth: 1000, maxHeight: '92vh', display: 'flex', flexDirection: 'column' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 'var(--fw-black)', fontSize: 'var(--fs-lg)', marginBottom: 4 }}>
          <Icon name="receipt" size={20} /> Sage Intacct export <span style={{ fontSize: 12, color: 'var(--orange)', marginLeft: 6 }}>prototype</span>
        </div>
        <div style={{ fontSize: 'var(--fs-sm)', color: 'var(--muted)', marginBottom: 14 }}>
          Builds a Sage Inventory Transactions CSV of what FiberLog <em>consumed</em> in the picked range.
          Always filtered: <strong>receipts</strong> (POs are received straight into Sage, so sending them
          again would double-count the purchase — FiberLog keeps them for tracking), count corrections
          (adjusts, since Sage runs its own reconciliation), truck / group handoffs, warehouse↔bin moves
          within the same warehouse, and crew loads + returns (warehouse ↔ truck or group — staging, not
          consumption; <em>Include crew loads &amp; returns</em> opts them back in).
          <strong>Preview CSV</strong> downloads the file to inspect with no side
          effects; <strong>Download + mark exported</strong> also stamps the rows so the next batch skips them.
          To re-view an already-exported batch (e.g. Grady's earlier export), turn on <em>Include already exported</em>.
        </div>

        {/* Filter row */}
        <div style={{
          display: 'flex', alignItems: 'flex-end', gap: 12,
          padding: '10px 12px', marginBottom: 12,
          background: 'var(--surface2)', borderRadius: 'var(--r-sm)',
          flexShrink: 0, flexWrap: 'wrap',
        }}>
          <div className="field" style={{ flex: '1 1 140px', marginBottom: 0 }}>
            <label>From</label>
            <input type="date" value={since} onChange={e => setSince(e.target.value)} disabled={submitting} />
          </div>
          <div className="field" style={{ flex: '1 1 140px', marginBottom: 0 }}>
            <label>To</label>
            <input type="date" value={until} onChange={e => setUntil(e.target.value)} disabled={submitting} />
          </div>
          <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={includeExported}
              onChange={e => setIncludeExported(e.target.checked)}
              disabled={submitting}
            />
            Include already exported
          </label>
          <label
            style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, cursor: 'pointer' }}
            title="Also export crew loads + returns (warehouse ↔ truck / group). These are staging, not consumption — leave OFF unless accounting asks for them. Truck/group → region consumption, issue and scrap always export."
          >
            <input
              type="checkbox"
              checked={includeStaging}
              onChange={e => setIncludeStaging(e.target.checked)}
              disabled={submitting}
            />
            Include crew loads & returns <span style={{ color: 'var(--muted)' }}>(not consumption)</span>
          </label>
          <label
            style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, cursor: 'pointer' }}
            title="Also export field returns — used units received onto their refurbished twin (Sage UB…_R) — as Inventory Receipt lines. Purchases never export. Leave OFF until accounting confirms how they want these booked."
          >
            <input
              type="checkbox"
              checked={includeFieldReturns}
              onChange={e => setIncludeFieldReturns(e.target.checked)}
              disabled={submitting}
            />
            Include field returns <span style={{ color: 'var(--amber)', fontWeight: 700 }}>(pending accounting)</span>
          </label>
          <button onClick={load} className="btn btn-ghost" style={{ padding: '6px 12px', fontSize: 12 }} disabled={loading || submitting}>
            {loading ? 'Loading…' : 'Refresh'}
          </button>
        </div>

        {error && (
          <div style={{
            background: 'var(--danger-bg)', color: 'var(--danger-fg)',
            padding: '8px 12px', borderRadius: 'var(--r-sm)',
            fontSize: 'var(--fs-sm)', marginBottom: 10,
          }}>
            {error}
          </div>
        )}

        {lastBatch && (
          <div style={{
            background: 'var(--success-bg)', color: 'var(--success-fg)',
            padding: '10px 14px', borderRadius: 'var(--r-sm)',
            fontSize: 'var(--fs-sm)', marginBottom: 10,
          }}>
            <strong>Exported {lastBatch.count} movements.</strong>{' '}
            File: <code style={{ fontSize: 11 }}>{lastBatch.filename}</code><br />
            Batch ID: <code style={{ fontSize: 11 }}>{lastBatch.batchId}</code>
          </div>
        )}

        {/* Stats */}
        {!loading && (
          <div style={{
            display: 'flex', gap: 16, fontSize: 12,
            padding: '8px 0', marginBottom: 8,
            color: 'var(--muted)', flexWrap: 'wrap',
          }}>
            <span><strong style={{ color: 'var(--text)' }}>{exportable.length}</strong> ready to export</span>
            {skippedInternal > 0 && (
              <span style={{ color: 'var(--hint)' }}>
                {skippedInternal} skipped ({includeFieldReturns ? 'purchase receipts' : 'receipts'} + adjusts + internal moves{includeStaging ? '' : ' + crew loads/returns'})
              </span>
            )}
            {cancelledIds.length > 0 && (
              <span style={{ color: 'var(--amber)', fontWeight: 600 }} title="A reversal and the booking it undoes are both in this range. They net to zero, so neither is written to the file. Both are still marked exported with this batch.">
                {cancelledIds.length / 2} reversed booking{cancelledIds.length === 2 ? '' : 's'} left out ({cancelledIds.length} rows cancel)
              </span>
            )}
            {unexportedBefore > 0 && (
              <span style={{ color: 'var(--amber)', fontWeight: 600 }} title="Back-dated corrections (e.g. a grant ↔ Service reclass keeps the original work date). Widen the range to include them.">
                ⚠ {unexportedBefore} unexported movement{unexportedBefore === 1 ? '' : 's'} dated before {since}
              </span>
            )}
            {Object.entries(typeCounts).map(([type, count]) => (
              <span key={type}><strong style={{ color: 'var(--text)' }}>{count}</strong> {type}</span>
            ))}
            {/* Depreciated-part lines stay in the file with a [no-value] MEMO
                marker (#37) — count them so accounting knows to expect them. */}
            {(() => {
              const noValue = exportable.filter(m => m.part?.is_depreciated).length
              return noValue > 0
                ? <span style={{ color: 'var(--amber)' }}><strong>{noValue}</strong> [no-value] (depreciated parts)</span>
                : null
            })()}
          </div>
        )}

        {/* Preview table */}
        <div style={{ flex: 1, overflowY: 'auto', minHeight: 0, border: '1px solid var(--border)', borderRadius: 'var(--r-sm)' }}>
          {loading && (
            <div style={{ padding: 30, textAlign: 'center', color: 'var(--muted)' }}>Loading…</div>
          )}
          {!loading && exportable.length === 0 && (
            <div style={{ padding: 30, textAlign: 'center', color: 'var(--hint)', fontSize: 13 }}>
              No movements in this range. Try widening the date filter or enabling "Include already exported".
            </div>
          )}
          {!loading && exportable.length > 0 && (
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 11 }}>
              <thead style={{ background: 'var(--surface2)', position: 'sticky', top: 0 }}>
                <tr>
                  <th style={thStyle}>Date</th>
                  <th style={thStyle}>Type</th>
                  <th style={thStyle}>Item</th>
                  <th style={thStyle}>Qty</th>
                  <th style={thStyle}>From</th>
                  <th style={thStyle}>To</th>
                  <th style={thStyle}>Project / Phase</th>
                  <th style={thStyle}>Status</th>
                </tr>
              </thead>
              <tbody>
                {exportable.slice(0, 200).map(m => (
                  <tr key={m.id} style={{ background: m.exported_at ? 'var(--gray-lt)' : 'transparent', opacity: m.exported_at ? 0.6 : 1 }}>
                    {/* Effective work date (occurred_at ?? created_at) — the
                        SAME date the CSV's DATE column writes (#48b). Showing
                        created_at here made the screen disagree with the
                        delivered file for imported/backfilled rows. */}
                    <td style={tdStyle}>{String(movementEffectiveDate(m) || '').slice(0, 10)}</td>
                    <td style={tdStyle}>{m.movement_type}</td>
                    <td style={tdStyle}>
                      <div style={{ fontWeight: 600 }}>{m.part?.name || m.part?.id || '—'}</div>
                      {/* Same value the CSV's ITEMID writes (sageItemId): Sage ID
                          when mapped, else the raw SKU — flagged amber so an
                          unmapped part is visible before the file goes out. */}
                      <div style={{ fontSize: 10, color: m.part?.sage_id ? 'var(--hint)' : 'var(--amber)', fontFamily: 'monospace' }}>
                        {sageItemId(m.part)}{!m.part?.sage_id && m.part?.id ? ' (SKU — no Sage ID)' : ''}
                      </div>
                    </td>
                    <td style={tdStyle}>{m.quantity} {m.unit || m.part?.unit || ''}</td>
                    <td style={tdStyle}>
                      {sageWarehouseName(m.from_location) || <span style={{ color: 'var(--hint)' }}>—</span>}
                      {m.from_location?.type === 'bin' && <div style={{ fontSize: 10, color: 'var(--hint)' }}>bin {m.from_location.name}</div>}
                    </td>
                    <td style={tdStyle}>
                      {sageWarehouseName(m.to_location) || <span style={{ color: 'var(--hint)' }}>—</span>}
                      {m.to_location?.type === 'bin' && <div style={{ fontSize: 10, color: 'var(--hint)' }}>bin {m.to_location.name}</div>}
                    </td>
                    <td style={tdStyle}>
                      {/* Same value the CSV's PROJECTID writes (sageProjectId) —
                          the old any-destination fallback showed loadout rows as
                          project-attributed while the file wrote blank. */}
                      <div>{sageProjectId(m) || <span style={{ color: 'var(--hint)' }}>—</span>}</div>
                      {m.phase?.name && <div style={{ fontSize: 10, color: 'var(--hint)' }}>{m.phase.name}</div>}
                    </td>
                    <td style={tdStyle}>
                      {m.exported_at
                        ? <span className="pill pill-muted pill-sm">re-export</span>
                        : <span className="pill pill-success pill-sm">new</span>}
                    </td>
                  </tr>
                ))}
                {exportable.length > 200 && (
                  <tr><td colSpan={8} style={{ padding: 10, textAlign: 'center', color: 'var(--hint)', fontSize: 11 }}>
                    Showing first 200 of {exportable.length}. All will be in the export.
                  </td></tr>
                )}
              </tbody>
            </table>
          )}
        </div>

        {/* Action bar */}
        <div style={{ display: 'flex', gap: 8, marginTop: 12, flexShrink: 0 }}>
          <button className="btn btn-ghost" style={{ flex: 1 }} onClick={onClose} disabled={submitting}>
            Close
          </button>
          <button
            className="btn btn-ghost"
            style={{ flex: 1.6, border: '1px solid var(--border2)' }}
            onClick={handlePreview}
            disabled={submitting || exportable.length === 0}
            title="Download the CSV to inspect it — does NOT mark anything exported"
          >
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <Icon name="eye" size={16} /> Preview CSV (no mark)
            </span>
          </button>
          <button
            className="btn btn-primary"
            style={{ flex: 2 }}
            onClick={handleDownload}
            disabled={submitting || exportable.length === 0}
          >
            {submitting
              ? 'Exporting…'
              : (
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  <Icon name="receipt" size={16} /> Download CSV + mark {exportable.length} exported
                </span>
              )}
          </button>
        </div>
      </div>
    </div>
  )
}

const thStyle = {
  padding: '6px 10px', textAlign: 'left',
  fontSize: 10, fontWeight: 700, color: 'var(--muted)',
  textTransform: 'uppercase', letterSpacing: '.04em',
  borderBottom: '1px solid var(--border)',
}
const tdStyle = {
  padding: '6px 10px',
  borderBottom: '1px solid var(--border)',
  verticalAlign: 'top',
}
