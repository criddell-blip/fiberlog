import { useState, useEffect, useMemo } from 'react'
import { useApp } from '../../AppContext'
import { db } from '../../lib/supabase'
import { crewTypeLabel } from '../../lib/crewTypes'
import {
  recordMovementsBatch, fetchAllRows,
  getSonarProjectMap, setSonarProjectPhase, getPhasesWithBuckets,
  getSonarSourceLocationMap, setSonarSourceLocation, clearSonarSourceLocation, getLocations,
  jobTypeSourceKey,
  getFiberValueMap, setFiberValueMap, clearFiberValueMap, FIBER_QTY_MODE_OPTIONS,
  parseFiberRow, isFiberValueIgnored, FIBER_NON_MATERIAL_COLUMNS,
  isFiberCustomerColumn, pickFiberCustomerColumn,
  confirmNegativeStock,
} from '../../lib/inventory'
import {
  useCsvFile, useSonarPendingQueue, useEffectiveMap, useAlreadyImportedMarkers,
} from '../../lib/useCsvImport'
import { denverNaiveToIso } from '../../lib/sonarDates'
import { resolveServiceRedirect, isServiceJobType } from '../../lib/serviceRouting'
import { getGrantAssetsForReclass, buildReclassPayload } from '../../lib/inventory'
import { jobIndexFromRows, nearestSonarJob, denverDateOfIso, normalizeJobType } from '../../lib/sonarJobIndex'
import { WIRELESS_ONLY_PROJECTS } from '../../lib/crewTypes'
import {
  Section, MappingRow, StatusBadge, StatusTag, selectStyle,
  SourceLocationSelect, BinSourceSelect, PendingImportsPanel, ProcessedImportsPanel,
} from './importShared'
import { allocateBinSources, buildBinsByWarehouse } from '../../lib/binSource'
import { useBinStock } from '../../lib/useBinStock'
import { useBackClose } from '../../lib/backStack'
import PartSearch from '../crew/workspace/PartSearch'
import Icon from '../shared/Icon'

// Importer for Sonar's "All fiber all jobs" report — the companion to
// SonarImportSheet which handles asset-tagged consumption.
//
// Differences from the asset report:
//   • One CSV row → 0–N inventory_movements (one per non-NA material
//     column, parsed via sonar_fiber_value_map)
//   • Crew comes from "User | Username" directly (no name-in-parens parsing)
//   • Project comes from the Project column (same path as asset report)
//   • Dedup key: Account|ID + Date + Job Type → [sonar_jobs:<acct>_<date>_<jobtype>]
//
// First import experience:
//   1. "Value mappings needed" section lists every unique (column, value)
//      combo that doesn't yet have a row in sonar_fiber_value_map
//   2. Manager picks SKU + qty mode once per combo → persists
//   3. Subsequent imports auto-resolve 95% of values; only new combos
//      and explicit-manual rows need attention

const REQUIRED_COLS = [
  'Job | Address on Completion',
  'Job Type | Name',
  'Account | ID',
  'User | Username',
  'Job | Completion Date time',
]

export default function FiberJobsImportSheet({ onClose, onApplied }) {
  const { showToast, currentUser } = useApp()

  // Reference data
  const [crewUsers, setCrewUsers] = useState([])
  const [trucksByUser, setTrucksByUser] = useState({})
  const [parts, setParts] = useState([])
  const [phases, setPhases] = useState([])
  const [persistedProjectMap, setPersistedProjectMap] = useState(() => new Map())
  const [valueMap, setValueMap] = useState(() => new Map())
  // Source-location support (parity with SonarImportSheet):
  const [sourceLocations, setSourceLocations] = useState([])   // active warehouse/bin/truck/group, eligible source targets
  const [pullByUser, setPullByUser] = useState({})             // userId → default_pull_location_id
  const [activeLocIds, setActiveLocIds] = useState(() => new Set())  // ids of active locations (validate pull targets)
  const [persistedSourceMap, setPersistedSourceMap] = useState(() => new Map())  // sonar_source(username) UPPER → location id
  const [pendingSourceMap, setPendingSourceMap] = useState({})  // session edits, mirrors persistedSourceMap

  // Per-import picks
  const [crewMap, setCrewMap] = useState({})            // username → user_id
  const [pendingProjectMap, setPendingProjectMap] = useState({})  // project UPPER → phase id
  const [excluded, setExcluded] = useState(() => new Set())
  // Per-row, per-column manual overrides for materials that came back
  // unmapped/manual. Keyed by `${rowIdx}::${columnName}`.
  const [rowMaterialOverride, setRowMaterialOverride] = useState({})
  const [rowSource, setRowSource] = useState({})        // row idx → source location id (per-row override)
  const [rowBin, setRowBin] = useState({})              // binLineKey → bin (or the warehouse = unbinned) for warehouse-sourced lines; unset = auto (lib/binSource.js)
  const [rowExtraMaterials, setRowExtraMaterials] = useState({})  // job idx → [{sku, qty}] materials added by hand (Sonar job had none/missing)
  // Backward half of the fix-job check. The asset report books an ONT days
  // before dispatch closes the job, so it lands in the grant ledger as an
  // install; when the job arrives here as a *Fix, offer to reclass those
  // units to the Service sibling in the same apply. Keyed by dedupKey (job).
  const [backAssets, setBackAssets] = useState({})           // dedupKey → [movement + alreadyReclassed]
  const [backOptOut, setBackOptOut] = useState(() => new Set())  // dedupKeys the manager unticked
  // Per-row destination override for jobs Sonar left unroutable (blank Project
  // column — happens when the job's address isn't tied to a project record) or
  // tagged with a value not worth a permanent mapping. Holds a PHASE id: the
  // phase supplies BOTH the destination bucket (phase.bucket_id) and the
  // phase_id cost-center tag, so an overridden row is identical downstream to
  // a naturally-resolved one. Manual only — nothing is inferred, nothing persists.
  const [rowPhase, setRowPhase] = useState({})          // row idx → phase id
  const [submitting, setSubmitting] = useState(false)

  // CSV state + webhook queue (shared plumbing)
  const csv = useCsvFile({
    requiredCols: REQUIRED_COLS,
    missingColsMessage: missing => `CSV missing required columns: ${missing.join(', ')}`,
    // Successful load resets the per-import picks (persisted maps survive).
    // rowSource, rowExtraMaterials and rowPhase are keyed by ROW INDEX — left
    // uncleared, a pick made for delivery A's row 5 silently re-attaches to
    // whatever job sits at index 5 of delivery B (phantom materials / wrong
    // source). rowPhase is the worst of the three: a stale pick doesn't just
    // mis-source the stock, it bills the wrong project — straight through
    // phase_id into the Sage cost-center rollup.
    onLoaded: () => {
      setCrewMap({})
      setPendingProjectMap({})
      setExcluded(new Set())
      setRowMaterialOverride({})
      setRowSource({})
      setRowBin({})
      setRowExtraMaterials({})
      setRowPhase({})
    },
  })
  const { fileName, csvHeaders, csvRows, error, setError, parsing, handleFile } = csv

  const queue = useSonarPendingQueue('fiber_jobs', {
    csv,
    currentUserId: currentUser?.id,
    showToast,
    discardPrompt: p =>
      `Discard this pending fiber-jobs import (${p.parsed_row_count} rows from ${new Date(p.received_at).toLocaleString()})?`,
  })

  // Back closes the importer (mounted only when open). Confirm once a CSV is
  // loaded so mapping work isn't lost to a stray Back.
  //
  // The coarse "any loaded CSV" test is deliberate, not lazy. The crew /
  // project / source pickers live-save to the DB the moment they're touched,
  // so losing the sheet loses nothing there — but rowPhase (and the other
  // index-keyed row state) exists only in component state and dies with it.
  // This confirm is its only protection; don't narrow it.
  useBackClose(1, onClose, {
    confirm: () => csvRows == null || window.confirm('Close the fiber-jobs import? Unsaved mapping will be lost.'),
  })

  // Fetch lookups on mount
  useEffect(() => {
    let cancelled = false
    ;(async () => {
      try {
        const [usersRes, trucksRes, partsRes, phasesData, projectMap, valMap, sourceMap, allLocations] = await Promise.all([
          db.from('users')
            .select('id, name, email, role, crew_type, default_pull_location_id')
            .eq('is_active', true)
            .order('name'),
          db.from('inventory_locations')
            .select('id, assigned_to')
            .eq('type', 'truck')
            .eq('is_active', true)
            .not('assigned_to', 'is', null),
          // Paged (#44): the value-map SKU pickers walk this whole list — a
          // truncated tail would silently hide those parts from mapping.
          fetchAllRows(() => db.from('parts_catalog')
            .select('id, name, unit, department, material_group')
            .eq('is_active', true)
            .order('name').order('id')),
          getPhasesWithBuckets(),
          getSonarProjectMap(),
          getFiberValueMap(),
          getSonarSourceLocationMap(),
          getLocations({ includeBins: true }),
        ])
        if (cancelled) return
        // Surface each individual error so a single broken query
        // doesn't silently kill the whole load.
        if (usersRes.error) throw new Error('users query: ' + usersRes.error.message)
        if (trucksRes.error) throw new Error('trucks query: ' + trucksRes.error.message)
        setCrewUsers(usersRes.data || [])
        const tbu = {}
        for (const t of trucksRes.data || []) tbu[t.assigned_to] = t.id
        setTrucksByUser(tbu)
        // userId → default_pull_location_id (shared group/trailer assignment)
        const pbu = {}
        for (const u of usersRes.data || []) if (u.default_pull_location_id) pbu[u.id] = u.default_pull_location_id
        setPullByUser(pbu)
        setParts(partsRes || [])  // fetchAllRows returns rows directly (throws on error)
        setPhases(phasesData || [])
        setPersistedProjectMap(projectMap)
        setValueMap(valMap)
        setPersistedSourceMap(sourceMap)
        // Eligible source-override targets + the active-location set used to
        // validate a user's pull location.
        const locs = (allLocations || []).filter(l => l.is_active !== false)
        setActiveLocIds(new Set(locs.map(l => l.id)))
        setSourceLocations(locs.filter(l => ['warehouse', 'bin', 'truck', 'group'].includes(l.type)))
      } catch (e) {
        if (!cancelled) setError('Failed to load lookups: ' + (e.message || e))
      }
    })()
    return () => { cancelled = true }
  }, [])

  // The optional customer-name header, if this export has one. Absent from
  // every delivery received before Aug 2026 — the sheet must work either way,
  // which is why it is NOT in REQUIRED_COLS (useCsvFile hard-rejects a CSV
  // missing a required column, which would break the pending queue).
  const customerColumn = useMemo(() => pickFiberCustomerColumn(csvHeaders), [csvHeaders])

  // Material columns = headers minus required + non-material columns, minus
  // any customer-name column. ALLOW-BY-DEFAULT: anything not excluded here is
  // a presumed material and will demand a SKU mapping. Filter on the predicate
  // rather than `h !== customerColumn` — if Sonar emits two name-ish columns,
  // only one is displayed but NEITHER may leak into materials.
  const materialColumns = useMemo(() => {
    return csvHeaders.filter(h => !FIBER_NON_MATERIAL_COLUMNS.has(h) && !isFiberCustomerColumn(h))
  }, [csvHeaders])

  // Unique usernames
  const uniqueUsernames = useMemo(() => {
    if (!csvRows) return []
    return [...new Set(csvRows.map(r => (r['User | Username'] || '').trim()).filter(Boolean))]
  }, [csvRows])

  // Unique job types (as Sonar spells them)
  const uniqueJobTypes = useMemo(() => {
    if (!csvRows) return []
    return [...new Set(csvRows.map(r => (r['Job Type | Name'] || '').trim()).filter(Boolean))]
  }, [csvRows])

  // Unique projects
  const uniqueProjects = useMemo(() => {
    if (!csvRows) return []
    return [...new Set(csvRows.map(r => (r['Project'] || '').trim()).filter(Boolean))]
  }, [csvRows])

  // Auto-match crew by username. Sonar's "User | Username" is the email's
  // local part (e.g. "jespinoza" matches "jespinoza@fiberlog....").
  useEffect(() => {
    if (!csvRows || crewUsers.length === 0) return
    const auto = {}
    for (const uname of uniqueUsernames) {
      const target = uname.toLowerCase()
      const u = crewUsers.find(u => (u.email || '').toLowerCase().startsWith(target + '@'))
      if (u) auto[uname] = u.id
    }
    setCrewMap(prev => ({ ...auto, ...prev }))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [uniqueUsernames, crewUsers])

  // Auto-seed project → phase via existing map
  const effectiveProjectMap = useEffectiveMap(persistedProjectMap, pendingProjectMap)

  // Sonar username → mapped source location (persisted + session edits).
  const effectiveSourceMap = useEffectiveMap(persistedSourceMap, pendingSourceMap)

  // A crew member's own home location: their shared pull location (group/
  // trailer) when active, else their personal truck. Mirrors getMyTruck so
  // group members (deactivated personal truck) resolve correctly.
  function homeLocFor(userId) {
    if (!userId) return null
    const pull = pullByUser[userId]
    if (pull && activeLocIds.has(pull)) return pull
    return trucksByUser[userId] || null
  }

  // Persist a username → source-location mapping (for completers who aren't
  // the carrier). Reuses sonar_source_location_map; keyed on the username.
  async function handleSourceLocationChange(username, locationId) {
    const up = username.toUpperCase()
    setPendingSourceMap(prev => ({ ...prev, [up]: locationId }))
    if (!locationId) return
    try {
      await setSonarSourceLocation(username, locationId)
      setPersistedSourceMap(prev => { const next = new Map(prev); next.set(up, locationId); return next })
    } catch (e) {
      setError('Failed to save source mapping: ' + (e.message || e))
    }
  }

  // Persist (or clear) a job type → source-location mapping. Same table as the
  // username map, under a JOBTYPE: key (see jobTypeSourceKey).
  async function handleJobTypeSourceChange(jobTypeRaw, locationId) {
    const key = jobTypeSourceKey(jobTypeRaw)
    if (!key) return
    setPendingSourceMap(prev => ({ ...prev, [key]: locationId || null }))
    try {
      if (locationId) await setSonarSourceLocation(key, locationId)
      else await clearSonarSourceLocation(key)
      setPersistedSourceMap(prev => {
        const next = new Map(prev)
        if (locationId) next.set(key, locationId); else next.delete(key)
        return next
      })
    } catch (e) {
      setError('Failed to save job-type source: ' + (e.message || e))
    }
  }

  // Per-row source override (one-off).
  function setRowSourceLocation(idx, locationId) {
    setRowSource(prev => ({ ...prev, [idx]: locationId || null }))
  }

  // Per-row destination override (one-off; not persisted). Picking the blank
  // option clears it and the row falls back to the Project-column mapping.
  function setRowPhaseOverride(idx, phaseId) {
    setRowPhase(prev => ({ ...prev, [idx]: phaseId || null }))
  }

  // Unique (column, value) combos that need a map entry
  // Every unique (column, value) combo in this CSV, split by whether it
  // already has a persisted mapping. The SAVED half stays on screen so a
  // mis-picked SKU or qty mode can be corrected without leaving the sheet:
  // before this, a row vanished the instant it was saved and there was no
  // editor for sonar_fiber_value_map anywhere in the app, so a wrong pick was
  // unreachable (a wrongly-mapped line resolves to 'ready', which doesn't get
  // the per-row override either).
  //
  // Scoped to the loaded CSV on purpose — this is "fix what you just did",
  // not a catalog-wide admin screen.
  const { valueMappingsNeeded, valueMappingsSaved } = useMemo(() => {
    if (!csvRows) return { valueMappingsNeeded: [], valueMappingsSaved: [] }
    const seen = new Set()
    const needed = []
    const saved = []
    for (const row of csvRows) {
      for (const col of materialColumns) {
        const raw = (row[col] || '').trim()
        if (!raw || isFiberValueIgnored(raw)) continue
        const key = `${col}::${raw.toLowerCase()}`
        if (seen.has(key)) continue
        seen.add(key)
        const existing = valueMap.get(key)
        if (existing) saved.push({ columnName: col, valueText: raw, existing })
        else needed.push({ columnName: col, valueText: raw })
      }
    }
    return { valueMappingsNeeded: needed, valueMappingsSaved: saved }
  }, [csvRows, materialColumns, valueMap])

  // Already-imported [sonar_jobs:<acct>_YYYY-MM-DD_<type>] markers from past
  // movements (90-day window) — refreshed whenever a new CSV is loaded.
  const alreadyImportedKeys = useAlreadyImportedMarkers('sonar_jobs', csvRows)

  // Per-row parsed material lines
  const resolved = useMemo(() => {
    if (!csvRows) return []
    return csvRows.map((row, idx) => {
      const username = (row['User | Username'] || '').trim()
      const userId = crewMap[username] || null
      const userName = userId ? crewUsers.find(u => u.id === userId)?.name || username : username
      // Source resolution: per-row override → saved per-JOB-TYPE map (the
      // contractor drop types name whose stock went in) → saved per-username
      // map (non-carrier completers) → the crew member's own home location
      // (pull group/trailer when active, else personal truck). Job type
      // outranks username on purpose: cparisi enters jobs for BOTH
      // contractors, so her username alone can't say which bucket it was.
      const jobTypeSourceId = effectiveSourceMap.get(jobTypeSourceKey(row['Job Type | Name'])) || null
      const mappedSourceId = rowSource[idx] || jobTypeSourceId || effectiveSourceMap.get(username.toUpperCase()) || null
      const sourceIsMapped = !!mappedSourceId
      const sourceLocId = mappedSourceId || homeLocFor(userId)
      const sonarProject = (row['Project'] || '').trim()
      // Destination resolves to a PHASE. A manual per-row pick outranks the
      // Project-column mapping; either way the phase supplies both the bucket
      // and the phase_id tag, so there is deliberately no separate "override
      // bucket" path for anything downstream to diverge on.
      const overridePhase = rowPhase[idx] ? phases.find(p => p.id === rowPhase[idx]) : null
      const mappedPhaseId = sonarProject ? effectiveProjectMap.get(sonarProject.toUpperCase()) : null
      const mappedPhase = mappedPhaseId ? phases.find(p => p.id === mappedPhaseId) : null
      const phase = overridePhase || mappedPhase
      const phaseOverridden = !!overridePhase
      const grantBucketId = phase?.bucket_id || null
      // Fix jobs (Drop Fix / Fiber Fix / any *Fix) are grant-ineligible:
      // when the project has a Service sibling, the row books there — bucket
      // AND phase tag, so Sage's PROJECTID follows. A manual phase pick is a
      // human decision and is never redirected. See lib/serviceRouting.
      const jobTypeRaw = row['Job Type | Name'] || ''
      const svc = resolveServiceRedirect({
        projectId: phase?.project_id || null, jobTypeRaw, manual: phaseOverridden, phases,
      })
      const serviceRedirect = svc.redirected
      // Fix job on a project with NO sibling (a grant project without one is a
      // setup gap) — surfaced, not blocked. Wireless projects never need one.
      const fixWithoutService = !serviceRedirect && !phaseOverridden && !!phase && isServiceJobType(jobTypeRaw)
        && !WIRELESS_ONLY_PROJECTS.includes(phase.project_name)
      const destBucketId = serviceRedirect ? svc.bucketId : grantBucketId
      const customer = customerColumn ? (row[customerColumn] || '').trim() : ''
      const account = (row['Account | ID'] || '').trim()
      const dateStr = (row['Job | Completion Date time'] || '').slice(0, 10)
      const jobType = (row['Job Type | Name'] || '').trim().toLowerCase().replace(/\s+/g, '_')
      const dedupKey = `${account}_${dateStr}_${jobType}`
      const isAlreadyImported = dedupKey && alreadyImportedKeys.has(dedupKey)

      // Materials parsed from value map (consider only material columns)
      const lines = parseFiberRow(row, valueMap, materialColumns)
      // Apply per-row overrides
      const overridden = lines.map(line => {
        const overrideKey = `${idx}::${line.columnName}`
        const ov = rowMaterialOverride[overrideKey]
        if (ov) {
          return {
            ...line,
            sku: ov.sku !== undefined ? ov.sku : line.sku,
            qty: ov.qty !== undefined ? Number(ov.qty) : line.qty,
            status: ov.exclude ? 'excluded' : (ov.sku && Number(ov.qty) > 0 ? 'ready' : line.status),
            // Hand-edited: JobRow keeps the SKU/qty editor mounted even once
            // the line turns 'ready'. Gating the editor on status alone
            // swapped the input for read-only text on the FIRST digit typed
            // ("1" of 188 ft -> ready -> input gone), locking the qty at 1.
            _edited: !ov.exclude,
          }
        }
        return line
      })
      // Manually-added materials (for jobs Sonar left without materials).
      const extras = (rowExtraMaterials[idx] || []).map((m, i) => {
        const q = Number(m.qty) || 0
        return {
          columnName: '+ added', valueText: 'manual', sku: m.sku || '', qty: q,
          status: (m.sku && q > 0) ? 'ready' : 'manual',
          _manual: true, _manualIndex: i,
        }
      })
      const finalLines = [...overridden, ...extras]

      // Top-level row status. The order is deliberate: the already-imported
      // guard and the SOURCE blockers are evaluated before the destination, so
      // a manual phase pick can never hold a row at 'ready' whose source has
      // evaporated — such a row would be counted in "Apply N movements" and
      // then silently dropped by handleApply's `rowStatus !== 'ready'` filter.
      let rowStatus = 'ready'
      if (isAlreadyImported) rowStatus = 'already-imported'
      else if (!userId && !sourceIsMapped) rowStatus = 'no-crew'
      else if (!sourceLocId) rowStatus = 'no-truck'
      // Destination unresolved. Distinguish "Sonar never tagged a project"
      // (fix it here, per row) from "tagged, but that project isn't mapped"
      // (fix it once in the Project mappings section — the per-row picker is
      // still offered as the one-off escape for values not worth mapping).
      else if (!phase) rowStatus = sonarProject ? 'project-unmapped' : 'no-project'
      else if (!destBucketId) rowStatus = 'no-project-bucket'
      else if (finalLines.filter(l => l.status === 'ready').length === 0) rowStatus = 'no-materials'

      return {
        idx,
        address: row['Job | Address on Completion'] || '',
        date: dateStr,
        username, userId, userName,
        sourceLocId, sourceIsMapped,
        sonarProject,
        phaseId: serviceRedirect ? svc.phaseId : (phase?.id || null),
        phaseName: serviceRedirect ? svc.phaseName : (phase?.name || ''),
        phaseProjectName: serviceRedirect ? svc.projectName : (phase?.project_name || ''),
        phaseOverridden,
        destBucketId,
        // Grant-side resolution kept for the preview + the backward reclass
        // check (assets already booked to the grant bucket for this account).
        grantBucketId, grantProjectName: phase?.project_name || '',
        serviceRedirect, fixWithoutService,
        customer,
        account, jobType, jobTypeRaw,
        notes: row['Job | Completion Notes'] || '',
        dedupKey,
        isAlreadyImported,
        lines: finalLines,
        rowStatus,
      }
    })
  }, [csvRows, crewMap, trucksByUser, pullByUser, activeLocIds, effectiveSourceMap, rowSource, crewUsers, materialColumns, customerColumn, valueMap, effectiveProjectMap, phases, rowPhase, rowMaterialOverride, rowExtraMaterials, alreadyImportedKeys])

  // Handlers for value-map picker
  async function handleValueMapChange(columnName, valueText, fields) {
    try {
      await setFiberValueMap({
        columnName, valueText,
        sku: fields.sku || null,
        qtyMode: fields.qtyMode,
        pairColumn: fields.pairColumn || null,
        defaultQty: fields.defaultQty || 1,
      })
      // Optimistically refresh in-memory map
      const key = `${columnName}::${valueText.toLowerCase()}`
      const newMap = new Map(valueMap)
      newMap.set(key, {
        column_name: columnName, value_text: valueText,
        sku: fields.sku || null, qty_mode: fields.qtyMode,
        pair_column: fields.pairColumn || null,
        default_qty: fields.defaultQty || 1,
      })
      setValueMap(newMap)
    } catch (e) {
      setError(`Save mapping failed: ${e.message || e}`)
    }
  }

  // Drop a saved mapping entirely. The combo falls back into "needed" on the
  // next recompute, so this is the escape hatch when the right answer is
  // "start over" rather than "change the mode".
  async function handleValueMapRemove(columnName, valueText) {
    try {
      await clearFiberValueMap({ columnName, valueText })
      const key = `${columnName}::${valueText.toLowerCase()}`
      setValueMap(prev => { const next = new Map(prev); next.delete(key); return next })
    } catch (e) {
      setError(`Remove mapping failed: ${e.message || e}`)
    }
  }

  // Handlers for project/crew pickers
  async function handleProjectPhaseChange(project, phaseId) {
    const up = project.toUpperCase()
    setPendingProjectMap(prev => ({ ...prev, [up]: phaseId }))
    if (!phaseId) return
    try {
      await setSonarProjectPhase(project, phaseId)
      setPersistedProjectMap(prev => { const next = new Map(prev); next.set(up, phaseId); return next })
    } catch (e) {
      setError(`Save project mapping failed: ${e.message || e}`)
    }
  }

  function setRowOverride(rowIdx, columnName, patch) {
    const key = `${rowIdx}::${columnName}`
    setRowMaterialOverride(prev => ({ ...prev, [key]: { ...(prev[key] || {}), ...patch } }))
  }

  // Manually-added materials for a job that came in with none/missing (common
  // for contractor jobs + drop fixes). Per-import only — not persisted.
  function addRowMaterial(rowIdx) {
    setRowExtraMaterials(prev => ({ ...prev, [rowIdx]: [...(prev[rowIdx] || []), { sku: '', qty: 1 }] }))
  }
  function setRowMaterial(rowIdx, i, patch) {
    setRowExtraMaterials(prev => {
      const list = [...(prev[rowIdx] || [])]
      list[i] = { ...list[i], ...patch }
      return { ...prev, [rowIdx]: list }
    })
  }
  function removeRowMaterial(rowIdx, i) {
    setRowExtraMaterials(prev => ({ ...prev, [rowIdx]: (prev[rowIdx] || []).filter((_, j) => j !== i) }))
    // Manual-line bin picks are keyed by position — removing one shifts the
    // rest, so drop this row's manual picks rather than re-attach them.
    setRowBin(prev => Object.fromEntries(Object.entries(prev).filter(([k]) => !k.startsWith(`${rowIdx}::+`))))
  }

  function toggleExclude(idx) {
    setExcluded(prev => {
      const n = new Set(prev)
      if (n.has(idx)) n.delete(idx); else n.add(idx)
      return n
    })
  }

  // Stats
  // Look up grant-booked assets for every redirected fix job. One query per
  // job; a delivery has a handful of fix jobs at most. Warn-only on failure
  // (the import still applies; the owner can reclass from Activity later).
  //
  // The query returns every asset in the window; an asset is offered under a
  // job ONLY when that job is its nearest one (same rule the asset importer
  // uses going forward) — so an install ONT booked two days before a Drop
  // Fix on the same account stays where it is, and one asset can never be
  // listed under two jobs. The job index is this CSV's own rows.
  const csvJobIndex = useMemo(() => jobIndexFromRows(csvRows || []), [csvRows])
  useEffect(() => {
    const jobs = resolved.filter(r => r.serviceRedirect && r.account && r.grantBucketId && r.date)
    if (jobs.length === 0) { setBackAssets({}); return }
    let cancelled = false
    ;(async () => {
      const next = {}
      for (const r of jobs) {
        try {
          const found = await getGrantAssetsForReclass({ accountId: r.account, bucketId: r.grantBucketId, jobDate: r.date })
          const mine = found.filter(a => {
            const nearest = nearestSonarJob(csvJobIndex, r.account, denverDateOfIso(a.occurred_at || a.created_at))
            return nearest && nearest.date === r.date && normalizeJobType(nearest.jobTypeRaw) === r.jobType
          })
          if (mine.length) next[r.dedupKey] = mine
        } catch (e) {
          console.warn('Grant-asset lookup failed for', r.dedupKey, e)
        }
        if (cancelled) return
      }
      setBackAssets(next)
    })()
    return () => { cancelled = true }
    // Keyed on the redirected jobs' identities, not `resolved` itself — a
    // per-row material edit must not refetch every fix job.
  }, [csvJobIndex, resolved.filter(r => r.serviceRedirect).map(r => `${r.dedupKey}|${r.grantBucketId}|${r.rowStatus}`).join(',')])  // eslint-disable-line react-hooks/exhaustive-deps

  // ── Warehouse → bin resolution ───────────────────────────────────────────
  // A job sourced from a WAREHOUSE deducts each material from the bin that
  // holds it, not the warehouse row itself (which drove unbinned negative
  // while the bins kept the stock). Per LINE, not per job — two materials on
  // one job can sit in different bins. Rule + tests: lib/binSource.js.
  const binsByWarehouse = useMemo(() => buildBinsByWarehouse(sourceLocations), [sourceLocations])
  const warehouseNames = useMemo(
    () => new Map(sourceLocations.filter(l => l.type === 'warehouse').map(l => [l.id, l.name])),
    [sourceLocations])
  const binLines = useMemo(() => {
    const out = []
    for (const r of resolved) {
      if (excluded.has(r.idx) || r.rowStatus === 'already-imported' || !warehouseNames.has(r.sourceLocId)) continue
      for (const line of r.lines) {
        if (line.status !== 'ready' || !line.sku || !(line.qty > 0)) continue
        const key = binLineKey(r.idx, line)
        out.push({ key, partId: line.sku, warehouseId: r.sourceLocId, qty: line.qty, overrideId: rowBin[key] })
      }
    }
    return out
  }, [resolved, excluded, warehouseNames, rowBin])
  const binStock = useBinStock(binLines.map(l => l.partId))
  const binAlloc = useMemo(
    () => allocateBinSources(binLines, { stockIndex: binStock.index, binsByWarehouse, warehouseNames }),
    [binLines, binStock.index, binsByWarehouse, warehouseNames])

  const stats = useMemo(() => {
    if (resolved.length === 0) return null
    let ready = 0, blocked = 0, alreadyImported = 0, excludedCount = 0
    let totalReadyMovements = 0, toService = 0, assetReclasses = 0
    const reclassSeen = new Set()   // an asset counts once even if two jobs list it
    for (const r of resolved) {
      if (excluded.has(r.idx)) { excludedCount++; continue }
      if (r.rowStatus === 'already-imported') { alreadyImported++; continue }
      if (r.rowStatus === 'ready') {
        const lineCount = r.lines.filter(l => l.status === 'ready' && l.sku && l.qty > 0).length
        if (lineCount > 0) { ready++; totalReadyMovements += lineCount; if (r.serviceRedirect) toService++ }
        else blocked++
      } else {
        blocked++
      }
      if (r.rowStatus === 'ready' && r.serviceRedirect && !backOptOut.has(r.dedupKey)) {
        for (const a of backAssets[r.dedupKey] || []) {
          if (!reclassSeen.has(a.id)) { reclassSeen.add(a.id); assetReclasses++ }
        }
      }
    }
    return { total: resolved.length, ready, blocked, excludedCount, alreadyImported, totalReadyMovements, toService, assetReclasses }
  }, [resolved, excluded, backAssets, backOptOut])

  async function handleApply() {
    setError('')
    setSubmitting(true)
    try {
      const movements = []
      // One reclass per asset, whatever job(s) list it — a second payload
      // for the same unit would move it twice (the in-DB cap only sees rows
      // that already exist, not this batch).
      const reclassed = new Set()
      for (const r of resolved) {
        if (excluded.has(r.idx)) continue
        if (r.rowStatus !== 'ready') continue
        // Backward fix-job check: assets the asset report already booked to
        // the grant bucket for this job's account → reclass to Service in
        // the same atomic batch (all-or-nothing with the job's own lines).
        if (r.serviceRedirect && r.destBucketId && !backOptOut.has(r.dedupKey)) {
          for (const a of backAssets[r.dedupKey] || []) {
            if (reclassed.has(a.id)) continue
            reclassed.add(a.id)
            movements.push(buildReclassPayload(a, {
              toBucketId: r.destBucketId, phaseId: r.phaseId || null,
              quantity: (Number(a.quantity) || 0) - (a.alreadyReclassed || 0),
              reason: `fix job (${r.jobTypeRaw} ${r.date}) — asset booked as install before the job was reported`,
              userId: currentUser?.id, alreadyReclassed: a.alreadyReclassed || 0,
            }))
          }
        }
        // Machine-readable bypass mark: the location the material actually
        // came from when it wasn't the completer's own truck. Same token the
        // asset importer writes; parsed by movementSourceOverride /
        // movementBypassedTruck.
        for (const line of r.lines) {
          if (line.status !== 'ready' || !line.sku || line.qty <= 0) continue
          const fromId = binAlloc.get(binLineKey(r.idx, line))?.locationId || r.sourceLocId
          const srcName = r.sourceIsMapped
            ? sourceLocations.find(l => l.id === fromId)?.name
            : null
          const notePieces = [
            `Sonar fiber-jobs: ${r.jobTypeRaw}`,
            r.address,
            line.columnName + ': ' + line.valueText,
            srcName && `[src:${srcName}]`,
            // Once applied, a human-chosen destination is indistinguishable
            // from a mapped one — it's just stock sitting in a bucket. This is
            // the only durable record that someone picked it by hand.
            r.phaseOverridden && `dest: manual → ${r.phaseProjectName} / ${r.phaseName}`,
            // Why this fix-job material sits in the Service ledger and not
            // the grant one it was tagged for.
            r.serviceRedirect && `dest: service (${r.jobTypeRaw}) → ${r.phaseProjectName} / ${r.phaseName}`,
            `[sonar_jobs:${r.dedupKey}]`,
          ].filter(Boolean)
          movements.push({
            movement_type: 'transfer',
            part_id: line.sku,
            quantity: line.qty,
            unit: (parts.find(p => p.id === line.sku)?.unit) || 'ea',
            from_location_id: fromId,
            to_location_id: r.destBucketId,
            notes: notePieces.join(' · '),
            created_by: currentUser?.id,
            // Real job date (completion) so reports/Sage date by when the
            // work happened, not the import day. r.date is 'YYYY-MM-DD' —
            // interpreted as Denver midnight, never the importing browser's
            // timezone.
            occurred_at: denverNaiveToIso(r.date),
            phase_id: r.phaseId || null,
            // A mapped/overridden source means the completer wasn't the
            // carrier — don't attribute consumption to them.
            consumed_by_user_id: r.sourceIsMapped ? null : (r.userId || null),
            // Account join key for the combined per-account report (also in
            // the [sonar_jobs:] marker; the column keeps both families
            // symmetric).
            sonar_account_id: r.account || null,
          })
        }
      }
      if (movements.length === 0) {
        setError('Nothing ready to apply'); setSubmitting(false); return
      }
      // DELIBERATELY atomic (default mode, NOT chunk:true): this writes the
      // consumption ledger, and the [sonar_jobs:] markers are per-JOB while
      // one job expands to N movement lines — a partial write would leave a
      // job's marker present with some lines missing, so a later retry
      // would skip the whole job and silently under-count materials. The
      // in-session marker set also never refreshes mid-CSV, so partial +
      // re-apply could equally double-book. All-or-nothing sidesteps both:
      // failure writes nothing, re-apply is always safe.
      //
      // Warn first: these deduct from crew trucks, and a truck that never got
      // its load recorded goes straight negative on import.
      if (!(await confirmNegativeStock(movements))) return
      await recordMovementsBatch(movements)
      await queue.markApplied(movements.length)
      // Clear local state so the apply button can't re-fire against the
      // same dataset even if the parent's close callback misbehaves.
      csv.clear()
      queue.clearActive()
      setCrewMap({})
      setPendingProjectMap({})
      setExcluded(new Set())
      setRowMaterialOverride({})
      setRowPhase({})
      if (onApplied) onApplied(movements.length)
    } catch (e) {
      console.error('Apply failed:', e)
      setError(e.message || String(e))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    // Backdrop tap does NOT dismiss — prevents mid-edit data loss. Cancel button below.
    <div className="overlay open">
      <div className="overlay-sheet" style={{ maxWidth: 1080, maxHeight: '92vh', display: 'flex', flexDirection: 'column' }}>
        <div style={{ fontWeight: 'var(--fw-black)', fontSize: 'var(--fs-lg)', marginBottom: 4, display: 'flex', alignItems: 'center', gap: 8 }}>
          <Icon name="download" size={19} /> Sonar fiber jobs import
        </div>
        <div style={{ fontSize: 'var(--fs-sm)', color: 'var(--muted)', marginBottom: 14 }}>
          Each row is a fiber install / drop / fix. Materials are parsed from the descriptive
          columns via the persistent value map; one row produces 0–N movements.
        </div>

        {/* File picker */}
        <div style={{
          marginBottom: 12, padding: 10,
          background: 'var(--surface2)', borderRadius: 'var(--r-sm)',
          display: 'flex', alignItems: 'center', gap: 10,
        }}>
          <label style={{
            display: 'inline-block', padding: '6px 12px',
            background: 'var(--orange)', color: 'white',
            borderRadius: 'var(--r-sm)', cursor: 'pointer',
            fontSize: 13, fontWeight: 700, flexShrink: 0,
          }}>
            {csvRows ? 'Choose a different file' : 'Choose fiber jobs CSV'}
            <input
              type="file" accept=".csv,text/csv"
              onChange={e => {
                const f = e.target.files?.[0]
                if (!f) return
                queue.clearActive()  // manual upload wipes any prior pending-id linkage
                handleFile(f)
              }}
              style={{ display: 'none' }}
            />
          </label>
          {fileName && (
            <div style={{ fontSize: 12, color: 'var(--muted)', flex: 1, minWidth: 0, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
              {fileName}
            </div>
          )}
        </div>

        {/* Which header the customer name is being read from. Printed because
            the material-column filter is allow-by-default: if detection ever
            grabbed a real material column, its materials would silently never
            become movements. Seeing "Customer column: box used" here makes
            that failure obvious before anything is applied. */}
        {csvRows && (
          <div style={{ fontSize: 11, color: 'var(--hint)', marginTop: -6, marginBottom: 10 }}>
            {customerColumn
              ? <>Customer column: <strong>{customerColumn}</strong> — shown per job, never treated as a material.</>
              : <>No customer-name column in this export — jobs show address only.</>}
          </div>
        )}

        {/* Pending deliveries (fiber_jobs only) */}
        <PendingImportsPanel queue={queue} disabled={parsing || submitting} />

        {/* Processed audit */}
        <ProcessedImportsPanel queue={queue} label="fiber-jobs" />

        {parsing && <div style={{ padding: 16, color: 'var(--muted)', textAlign: 'center' }}>Parsing…</div>}

        {error && (
          <div style={{ padding: '8px 12px', marginBottom: 10, background: 'var(--danger-bg)', color: 'var(--danger-fg)', borderRadius: 'var(--r-sm)', fontSize: 13, fontWeight: 600 }}>
            {error}
          </div>
        )}

        <div style={{ flex: 1, overflowY: 'auto', minHeight: 0 }}>
          {/* Value mappings needed — first import sets these */}
          {valueMappingsNeeded.length > 0 && (
            <Section title={`Value mappings needed (${valueMappingsNeeded.length})`} accent="var(--purple)"
              subtitle="Each unique (column, value) combo needs a SKU + qty mode mapping. Saved once → auto-resolves every future import.">
              {valueMappingsNeeded.map(({ columnName, valueText }) => (
                <ValueMapRow
                  key={`${columnName}::${valueText}`}
                  columnName={columnName}
                  valueText={valueText}
                  parts={parts}
                  materialColumns={materialColumns}
                  rowCount={resolved.filter(r => r.lines.some(l => l.columnName === columnName && l.valueText === valueText)).length}
                  onSave={fields => handleValueMapChange(columnName, valueText, fields)}
                />
              ))}
            </Section>
          )}

          {/* Saved mappings for values in THIS file — editable in place.
              Keyed on the persisted values so a successful change remounts the
              row with fresh state; otherwise ValueMapRow's useState would keep
              serving the pre-edit SKU/mode it was initialised with. */}
          {valueMappingsSaved.length > 0 && (
            <Section title={`Value mappings already set (${valueMappingsSaved.length})`} accent="var(--gray)"
              subtitle="Every mapped value in this file. Change the SKU or qty mode to correct a wrong pick, or remove it to start over — changes apply to future imports, not to movements already applied.">
              {valueMappingsSaved.map(({ columnName, valueText, existing }) => (
                <ValueMapRow
                  key={`${columnName}::${valueText}::${existing.sku}::${existing.qty_mode}::${existing.pair_column}`}
                  columnName={columnName}
                  valueText={valueText}
                  parts={parts}
                  materialColumns={materialColumns}
                  rowCount={resolved.filter(r => r.lines.some(l => l.columnName === columnName && l.valueText === valueText)).length}
                  existing={existing}
                  onSave={fields => handleValueMapChange(columnName, valueText, fields)}
                  onRemove={() => handleValueMapRemove(columnName, valueText)}
                />
              ))}
            </Section>
          )}

          {/* Crew mappings */}
          {uniqueUsernames.length > 0 && (
            <Section title="Crew (User | Username → FiberLog user)" accent="var(--teal)"
              subtitle="Auto-matched by exact username. When the completer isn't the carrier, map them to the location the stock came off — any warehouse, shared trailer, or truck. That pick persists. Contractor drops are routed by job type instead (Job type sources below).">
              {uniqueUsernames.map(uname => {
                const uid = crewMap[uname]
                const mappedLocId = effectiveSourceMap.get(uname.toUpperCase())
                const mappedLocName = mappedLocId ? (sourceLocations.find(l => l.id === mappedLocId)?.name || null) : null
                const homeLoc = uid ? homeLocFor(uid) : null
                const status = mappedLocId
                  ? { tag: `source${mappedLocName ? `: ${mappedLocName}` : ''}`, color: 'var(--teal-dk)' }
                  : !uid ? { tag: 'unmatched', color: 'var(--amber)' }
                  : !homeLoc ? { tag: 'no truck', color: 'var(--red)' }
                  : { tag: 'matched', color: 'var(--teal-dk)' }
                const n = resolved.filter(r => r.username === uname).length
                return (
                  <MappingRow key={uname} primary={uname} secondary={`${n} row${n === 1 ? '' : 's'}`} status={status}>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                      <select
                        value={uid || ''}
                        onChange={e => setCrewMap(prev => ({ ...prev, [uname]: e.target.value }))}
                        style={selectStyle()}
                      >
                        <option value="">— pick crew —</option>
                        {crewUsers.map(u => (
                          <option key={u.id} value={u.id}>
                            {u.name}{u.crew_type ? ` (${crewTypeLabel(u.crew_type)})` : ''}{(trucksByUser[u.id] || homeLocFor(u.id)) ? '' : ' — no truck!'}
                          </option>
                        ))}
                      </select>
                      <SourceLocationSelect
                        locations={sourceLocations}
                        value={mappedLocId}
                        onChange={v => handleSourceLocationChange(uname, v || null)}
                        placeholder="…or pull from a location (persists)"
                        style={{ ...selectStyle(), fontSize: 11, color: 'var(--muted)' }}
                      />
                    </div>
                  </MappingRow>
                )
              })}
            </Section>
          )}

          {/* Job type → source (outranks the username source above) */}
          {uniqueJobTypes.length > 0 && (
            <Section title="Job type sources" accent="var(--teal)"
              subtitle="Optional. When a job type says whose stock went in (R&S Contractor Drop → Contractor - RNS, CornerStone Contractor Drop → Cornerstone Construction), map it here. It outranks the username source and persists. Leave blank to use the crew/username source.">
              {uniqueJobTypes.map(jt => {
                const mappedLocId = effectiveSourceMap.get(jobTypeSourceKey(jt)) || null
                const mappedLocName = mappedLocId ? (sourceLocations.find(l => l.id === mappedLocId)?.name || null) : null
                const status = mappedLocId
                  ? { tag: `source${mappedLocName ? `: ${mappedLocName}` : ''}`, color: 'var(--teal-dk)' }
                  : { tag: 'by crew', color: 'var(--muted)' }
                const n = resolved.filter(r => (r.jobTypeRaw || '').trim() === jt).length
                return (
                  <MappingRow key={jt} primary={jt} secondary={`${n} row${n === 1 ? '' : 's'}`} status={status}>
                    <SourceLocationSelect
                      locations={sourceLocations}
                      value={mappedLocId}
                      onChange={v => handleJobTypeSourceChange(jt, v || null)}
                      placeholder="— use crew / username source —"
                      style={selectStyle()}
                    />
                  </MappingRow>
                )
              })}
            </Section>
          )}

          {/* Project mappings (reuses sonar_project_phase_map) */}
          {uniqueProjects.length > 0 && (
            <Section title="Project mappings" accent="var(--purple)"
              subtitle="Reuses the same Project → phase map as the asset-consumption report.">
              {uniqueProjects.map(project => {
                const up = project.toUpperCase()
                const picked = effectiveProjectMap.get(up) || ''
                const pickedPhase = picked ? phases.find(p => p.id === picked) : null
                const status = picked
                  ? pickedPhase?.bucket_id
                    ? { tag: 'mapped', color: 'var(--purple)' }
                    : { tag: 'phase has no bucket', color: 'var(--red)' }
                  : { tag: 'needs mapping', color: 'var(--amber)' }
                const n = resolved.filter(r => r.sonarProject.toUpperCase() === up).length
                return (
                  <MappingRow key={project} primary={project} secondary={`${n} row${n === 1 ? '' : 's'}`} status={status}>
                    <select
                      value={picked}
                      onChange={e => handleProjectPhaseChange(project, e.target.value)}
                      style={selectStyle()}
                    >
                      <option value="">— pick phase —</option>
                      {phases.map(p => (
                        <option key={p.id} value={p.id}>
                          {p.project_name} / {p.name}{!p.bucket_id ? ' (no bucket)' : ''}
                        </option>
                      ))}
                    </select>
                  </MappingRow>
                )
              })}
            </Section>
          )}

          {/* Jobs preview */}
          {resolved.length > 0 && (
            <>
              <div style={{
                fontSize: 12, fontWeight: 700, color: 'var(--muted)',
                textTransform: 'uppercase', letterSpacing: '.04em',
                marginTop: 16, marginBottom: 6,
                display: 'flex', justifyContent: 'space-between',
              }}>
                <span>Jobs</span>
                {stats && (
                  <span style={{ fontWeight: 500, textTransform: 'none', letterSpacing: 0, color: 'var(--hint)' }}>
                    {stats.ready} ready ({stats.totalReadyMovements} movements) · {stats.blocked} blocked
                    {stats.toService > 0 && <> · <span style={{ color: 'var(--amber)', fontWeight: 700 }}>{stats.toService} fix job{stats.toService === 1 ? '' : 's'} → Service</span></>}
                    {stats.assetReclasses > 0 && <> · <span style={{ color: 'var(--amber)', fontWeight: 700 }}>+{stats.assetReclasses} asset reclass{stats.assetReclasses === 1 ? '' : 'es'}</span></>}
                    {stats.alreadyImported > 0 && <> · {stats.alreadyImported} already imported</>}
                    {stats.excludedCount > 0 && <> · {stats.excludedCount} excluded</>}
                  </span>
                )}
              </div>

              <div style={{ border: '1px solid var(--border)', borderRadius: 'var(--r-sm)', overflow: 'hidden' }}>
                {resolved.map(r => (
                  <JobRow
                    key={r.idx} job={r} parts={parts}
                    isExcluded={excluded.has(r.idx)}
                    onToggleExclude={() => toggleExclude(r.idx)}
                    onSetOverride={(col, patch) => setRowOverride(r.idx, col, patch)}
                    sourceLocations={sourceLocations}
                    rowSourceId={rowSource[r.idx] || ''}
                    onSetSource={locId => setRowSourceLocation(r.idx, locId)}
                    phases={phases}
                    rowPhaseId={rowPhase[r.idx] || ''}
                    onSetPhase={pid => setRowPhaseOverride(r.idx, pid)}
                    backAssets={backAssets[r.dedupKey] || []}
                    backOptedOut={backOptOut.has(r.dedupKey)}
                    onToggleBack={() => setBackOptOut(prev => {
                      const next = new Set(prev)
                      if (next.has(r.dedupKey)) next.delete(r.dedupKey); else next.add(r.dedupKey)
                      return next
                    })}
                    // Gate on the CONDITION, not the status string. The
                    // `|| rowPhase[...]` clause keeps the select mounted after
                    // a successful pick so it stays editable and clearable —
                    // gating purely on status makes a pick permanent until
                    // reload. Being independent of the source blockers also
                    // means a row blocked on BOTH crew and destination shows
                    // both pickers at once, instead of revealing the second
                    // only after the first is fixed.
                    showPhasePicker={!r.destBucketId || !!rowPhase[r.idx]}
                    onAddMaterial={() => addRowMaterial(r.idx)}
                    onSetMaterial={(i, patch) => setRowMaterial(r.idx, i, patch)}
                    onRemoveMaterial={i => removeRowMaterial(r.idx, i)}
                    binAllocFor={line => binAlloc.get(binLineKey(r.idx, line))}
                    onSetBin={(line, locId) => setRowBin(prev => ({ ...prev, [binLineKey(r.idx, line)]: locId }))}
                  />
                ))}
              </div>
            </>
          )}
        </div>

        {binStock.failed && (
          <div style={{ marginTop: 8, fontSize: 11, color: 'var(--amber)', fontWeight: 600 }}>
            ⚠ Couldn't load bin stock — warehouse-sourced lines will deduct from the warehouse (unbinned). Close and reopen to retry.
          </div>
        )}

        {/* Action bar */}
        <div style={{ display: 'flex', gap: 8, marginTop: 12, flexShrink: 0 }}>
          <button className="btn btn-ghost" style={{ flex: 1 }} onClick={onClose} disabled={submitting}>
            {csvRows ? 'Cancel' : 'Close'}
          </button>
          <button
            className="btn btn-primary"
            style={{ flex: 2 }}
            onClick={handleApply}
            disabled={submitting || !stats || stats.totalReadyMovements === 0 || binStock.loading}
            title={binStock.loading ? 'Looking up which bins hold these parts…' : undefined}
          >
            {submitting
              ? 'Applying…'
              : stats && stats.totalReadyMovements > 0
                ? `Apply ${stats.totalReadyMovements} movement${stats.totalReadyMovements === 1 ? '' : 's'}`
                : 'Nothing to apply'}
          </button>
        </div>
      </div>
    </div>
  )
}

// ─── Value-map picker row ──────────────────────────────────────────────
// Doubles as the "needs a mapping" row and the "already mapped, fix it" row.
// When `existing` is passed the fields start from the persisted mapping and
// the button only enables once something actually differs, so an accidental
// re-save can't churn the row. The parent keys this component on the persisted
// values, so a successful change remounts it rather than leaving these useState
// values stale.
function ValueMapRow({ columnName, valueText, parts, materialColumns, rowCount, existing = null, onSave, onRemove }) {
  const [sku, setSku] = useState(existing?.sku || '')
  const [qtyMode, setQtyMode] = useState(existing?.qty_mode || 'fixed_unit')
  const [pairColumn, setPairColumn] = useState(existing?.pair_column || '')
  const [saved, setSaved] = useState(false)
  const [picking, setPicking] = useState(false)
  const pickedPart = sku ? parts.find(p => p.id === sku) : null

  const unchanged = !!existing &&
    (sku || '') === (existing.sku || '') &&
    qtyMode === existing.qty_mode &&
    (pairColumn || '') === (existing.pair_column || '')

  async function save() {
    if (qtyMode !== 'ignore' && !sku) return
    if (qtyMode === 'pair_with_column' && !pairColumn) return
    await onSave({ sku, qtyMode, pairColumn })
    setSaved(true)
  }

  return (
    <>
    {picking && (
      <PartSearch
        activeOnly
        onSelect={p => { setSku(p.id); setSaved(false); setPicking(false) }}
        onClose={() => setPicking(false)}
      />
    )}
    <div style={{
      display: 'grid',
      gridTemplateColumns: '2fr 2fr 1.6fr 1.6fr auto auto',
      gap: 6, alignItems: 'center',
      padding: '6px 8px', marginBottom: 4,
      background: saved ? 'var(--success-bg)' : 'var(--surface2)',
      borderRadius: 6,
    }}>
      <div style={{ minWidth: 0 }}>
        <div style={{ fontSize: 11, color: 'var(--hint)' }}>{columnName}</div>
        <div style={{ fontWeight: 600, fontSize: 12, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{valueText}</div>
        <div style={{ fontSize: 10, color: 'var(--hint)' }}>{rowCount} row{rowCount === 1 ? '' : 's'}</div>
      </div>
      <button
        type="button"
        onClick={() => setPicking(true)}
        disabled={qtyMode === 'ignore'}
        title="Search the catalog for a SKU"
        style={{ ...selectStyle(), textAlign: 'left', cursor: qtyMode === 'ignore' ? 'default' : 'pointer', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', color: sku ? 'var(--text)' : 'var(--muted)', opacity: qtyMode === 'ignore' ? 0.5 : 1 }}
      >
        {pickedPart ? `${pickedPart.name} (${pickedPart.id})` : sku ? sku : '🔍 pick SKU…'}
      </button>
      <select
        value={qtyMode}
        onChange={e => { setQtyMode(e.target.value); setSaved(false) }}
        style={selectStyle()}
      >
        {FIBER_QTY_MODE_OPTIONS.map(o => <option key={o.id} value={o.id}>{o.label}</option>)}
      </select>
      {qtyMode === 'pair_with_column' ? (
        <select value={pairColumn} onChange={e => { setPairColumn(e.target.value); setSaved(false) }} style={selectStyle()}>
          <option value="">— pick paired col —</option>
          {materialColumns.filter(c => c !== columnName).map(c => <option key={c} value={c}>{c}</option>)}
        </select>
      ) : <div />}
      <button
        onClick={save}
        disabled={(qtyMode !== 'ignore' && !sku) || (qtyMode === 'pair_with_column' && !pairColumn) || saved || unchanged}
        className="btn btn-primary"
        style={{ padding: '4px 10px', fontSize: 11 }}
      >
        {saved ? 'Saved' : existing ? 'Update' : 'Save'}
      </button>
      {existing && onRemove ? (
        <button
          type="button"
          title="Remove this mapping — the value goes back to needing one"
          onClick={() => {
            if (window.confirm(`Remove the mapping for "${valueText}"?\n\nIt will show up under "Value mappings needed" again. Movements already applied are unaffected.`)) onRemove()
          }}
          style={{ padding: '4px 8px', fontSize: 11, fontWeight: 600, background: 'transparent', color: 'var(--muted)', border: '1px solid var(--border)', borderRadius: 'var(--r-xs)', cursor: 'pointer' }}
        >
          Remove
        </button>
      ) : <div />}
    </div>
    </>
  )
}

// ─── Job preview row ────────────────────────────────────────────────────
function JobRow({ job, parts, isExcluded, onToggleExclude, onSetOverride, sourceLocations = [], rowSourceId = '', onSetSource, phases = [], rowPhaseId = '', onSetPhase, showPhasePicker = false, onAddMaterial, onSetMaterial, onRemoveMaterial, backAssets = [], backOptedOut = false, onToggleBack, binAllocFor = () => null, onSetBin }) {
  const isReady = job.rowStatus === 'ready'
  const isAlreadyImported = job.rowStatus === 'already-imported'
  // Which line's SKU is being picked via the search overlay:
  // { kind: 'manual', index } | { kind: 'override', columnName }
  const [picking, setPicking] = useState(null)
  return (
    <>
    {picking && (
      <PartSearch
        activeOnly
        onSelect={p => {
          if (picking.kind === 'manual') onSetMaterial(picking.index, { sku: p.id })
          else onSetOverride(picking.columnName, { sku: p.id })
          setPicking(null)
        }}
        onClose={() => setPicking(null)}
      />
    )}
    <div style={{
      padding: '8px 10px', borderBottom: '1px solid var(--border)',
      background: isExcluded ? 'var(--gray-lt)' : isAlreadyImported ? 'var(--gray-lt)' : isReady ? 'transparent' : 'var(--amber-lt)',
      opacity: isExcluded || isAlreadyImported ? 0.55 : 1,
    }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 6 }}>
        {!isAlreadyImported && (
          <input
            type="checkbox"
            checked={!isExcluded}
            onChange={onToggleExclude}
            style={{ marginTop: 1 }}
          />
        )}
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontWeight: 700, fontSize: 12 }}>
            {job.jobTypeRaw} <span style={{ color: 'var(--hint)', fontWeight: 400 }}>· {job.address}</span>
          </div>
          {/* Destination fragment is conditional — a blank-project row used to
              render a bare "→  / ", an arrow pointing at nothing. */}
          <div style={{ fontSize: 10, color: 'var(--hint)' }}>
            {job.date} · {job.userName || job.username}
            {job.account && <> · acct {job.account}</>}
            {' · '}
            {job.phaseOverridden
              ? <span style={{ color: 'var(--purple)' }}>→ {job.phaseProjectName} / {job.phaseName} (manual)</span>
              : job.serviceRedirect
                ? <span style={{ color: 'var(--amber)', fontWeight: 700 }}>{job.sonarProject} → {job.phaseProjectName} / {job.phaseName} (fix job → Service)</span>
              : job.phaseName
                ? <>{job.sonarProject} → {job.phaseProjectName} / {job.phaseName}</>
                : job.sonarProject
                  ? <>{job.sonarProject} <em>— unmapped</em></>
                  : <em>no project tag</em>}
          </div>
          {job.fixWithoutService && (
            <div style={{ fontSize: 10, color: 'var(--amber)', marginTop: 2 }}>
              ⚠ Fix job booking to the {job.grantProjectName} ledger — that project has no Service sibling (Projects → Create Service sibling).
            </div>
          )}
          {/* Backward fix-job check: the asset report already booked these
              units to the grant ledger for this account (it ran before the
              job closed). Ticked by default — untick to leave them. */}
          {job.serviceRedirect && backAssets.length > 0 && (
            <label style={{ display: 'flex', alignItems: 'flex-start', gap: 6, fontSize: 10, color: 'var(--amber)', marginTop: 3, cursor: 'pointer' }}>
              <input type="checkbox" checked={!backOptedOut} onChange={onToggleBack} style={{ marginTop: 1 }} />
              <span>
                Also reclassify {backAssets.length} unit{backAssets.length === 1 ? '' : 's'} already booked to {job.grantProjectName} for this account → Service:
                {' '}{backAssets.map(a => `${a.part?.name || a.part_id}${a.line_note ? ` (${a.line_note.split(' · ')[0]})` : ''} ${String(a.occurred_at || '').slice(0, 10)}`).join('; ')}
              </span>
            </label>
          )}
          {/* Customer name — only present when the Sonar export carries the
              column (see pickFiberCustomerColumn). Full text colour so it
              reads as identity, not metadata. */}
          {job.customer && (
            <div style={{ fontSize: 11, color: 'var(--text)', fontWeight: 600, marginTop: 1 }}>
              {job.customer}
            </div>
          )}
          {/* The crew's own description of the job. Decision support for rows
              that need a pick, so it's skipped on rows already resolved —
              prose on every row would double the list height for no benefit.
              Clamped to 2 lines; full text on hover. */}
          {!isReady && !isAlreadyImported && job.notes && (
            <div title={job.notes} style={{
              fontSize: 10, color: 'var(--muted)', marginTop: 2,
              display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical',
              overflow: 'hidden',
            }}>
              {job.notes}
            </div>
          )}
          {/* Per-row source override — set where the stock came off when the
              completer isn't the carrier; resolves no-crew / no-truck rows. */}
          {!isAlreadyImported && (
            <div style={{ marginTop: 4, display: 'flex', alignItems: 'center', gap: 6 }}>
              <span style={{ fontSize: 10, color: 'var(--hint)' }}>source:</span>
              <SourceLocationSelect
                locations={sourceLocations}
                value={rowSourceId}
                onChange={v => onSetSource(v)}
                placeholder={job.sourceLocId
                  ? (sourceLocations.find(l => l.id === job.sourceLocId)?.name || 'override source…')
                  : '— pick source —'}
                style={{ ...selectStyle(), fontSize: 11, minWidth: 150, color: 'var(--muted)' }}
              />
            </div>
          )}
          {/* Per-row destination override — pick the phase when Sonar left the
              Project column blank, or tagged something not worth a permanent
              mapping. The phase sets BOTH the bucket and the phase_id tag.
              Manual only; nothing is inferred and nothing persists.
              Option rendering is deliberately identical to the Project-mappings
              select above (including the "(no bucket)" suffix) so the two lists
              can't drift. Not filtered by p.status for the same reason.
              Note Gigwave / Fixed Wireless are absent because they have zero
              phases — a data property, not a rule enforced here. */}
          {!isAlreadyImported && showPhasePicker && (
            <div style={{ marginTop: 4, display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              <span style={{ fontSize: 10, color: 'var(--hint)' }}>
                phase{job.sonarProject ? ' (one-off)' : ''}:
              </span>
              <select
                value={rowPhaseId}
                onChange={e => onSetPhase(e.target.value)}
                style={{ ...selectStyle(), fontSize: 11, minWidth: 220, width: 'auto', color: 'var(--muted)' }}
              >
                <option value="">— pick phase —</option>
                {phases.map(p => (
                  <option key={p.id} value={p.id}>
                    {p.project_name} / {p.name}{!p.bucket_id ? ' (no bucket)' : ''}
                  </option>
                ))}
              </select>
              {job.sonarProject && (
                <span style={{ fontSize: 10, color: 'var(--hint)' }}>
                  or map “{job.sonarProject}” above — that one persists
                </span>
              )}
            </div>
          )}
        </div>
        {job.phaseOverridden && <StatusTag tag="manual dest" color="var(--purple)" />}
        <StatusBadge status={job.rowStatus} map={JOB_STATUS_MAP} />
      </div>
      {/* Material lines — always shown for a non-imported job so a job that
          came in with NO materials (contractor jobs / drop fixes) can still
          have one added by hand. */}
      {!isAlreadyImported && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 3, marginLeft: 26 }}>
          {job.lines.filter(l => l.status !== 'ignore').map(line => (
            <div key={line._manual ? `manual-${line._manualIndex}` : line.columnName}>
            <div style={{
              display: 'flex', alignItems: 'center', gap: 8,
              fontSize: 11,
            }}>
              <span style={{ minWidth: 110, color: 'var(--hint)', fontStyle: 'italic' }}>{line.columnName}</span>
              {!line._manual && <span style={{ flex: 1 }}>{line.valueText}</span>}
              {/* Manual line: own SKU + qty + remove, edits rowExtraMaterials. */}
              {line._manual ? (
                <>
                  <button
                    type="button"
                    onClick={() => setPicking({ kind: 'manual', index: line._manualIndex })}
                    title="Search the catalog for a SKU"
                    style={{ ...selectStyle(), flex: 1, maxWidth: 260, textAlign: 'left', cursor: 'pointer', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', color: line.sku ? 'var(--text)' : 'var(--muted)' }}
                  >
                    {line.sku ? `${parts.find(p => p.id === line.sku)?.name || line.sku} (${line.sku})` : '🔍 pick SKU…'}
                  </button>
                  <input
                    type="number" min="0" value={line.qty || ''} placeholder="qty"
                    onChange={e => onSetMaterial(line._manualIndex, { qty: e.target.value })}
                    style={{ width: 60, padding: '3px 6px', fontSize: 11, border: '1px solid var(--border2)', borderRadius: 'var(--r-xs)', background: 'var(--surface2)' }}
                  />
                  <button type="button" onClick={() => onRemoveMaterial(line._manualIndex)} title="Remove this added material"
                    style={{ width: 24, height: 24, padding: 0, background: 'transparent', color: 'var(--muted)', border: '1px solid var(--border)', borderRadius: 'var(--r-xs)', cursor: 'pointer', flexShrink: 0, display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}>
                    <Icon name="x" size={12} />
                  </button>
                </>
              ) : (line.status === 'unmapped' || line.status === 'manual' || (line._edited && line.status === 'ready')) ? (
                <>
                  <button
                    type="button"
                    onClick={() => setPicking({ kind: 'override', columnName: line.columnName })}
                    title="Search the catalog for a SKU"
                    style={{ ...selectStyle(), maxWidth: 200, textAlign: 'left', cursor: 'pointer', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', color: line.sku ? 'var(--text)' : 'var(--muted)' }}
                  >
                    {line.sku ? `${parts.find(p => p.id === line.sku)?.name || line.sku} (${line.sku})` : '🔍 pick SKU…'}
                  </button>
                  <input
                    type="number"
                    value={line.qty || ''}
                    placeholder="qty"
                    onChange={e => onSetOverride(line.columnName, { qty: e.target.value })}
                    style={{ width: 60, padding: '3px 6px', fontSize: 11, border: '1px solid var(--border2)', borderRadius: 'var(--r-xs)', background: 'var(--surface2)' }}
                  />
                  {line.status === 'ready' && (
                    <span title="Ready to apply" style={{ color: 'var(--success-fg)', display: 'inline-flex' }}><Icon name="check" size={13} /></span>
                  )}
                  {/* Skip a compound / non-material cell (e.g. "NID Installed,
                      195 ft conduit") — dismisses the one-cell=one-SKU guess so
                      you can add the real materials below with "Add material".
                      Excluded lines are skipped at apply. */}
                  <button type="button" onClick={() => onSetOverride(line.columnName, { exclude: true })}
                    title="Skip this cell — add the materials individually below"
                    style={{ height: 24, padding: '0 8px', background: 'transparent', color: 'var(--muted)', border: '1px solid var(--border)', borderRadius: 'var(--r-xs)', cursor: 'pointer', flexShrink: 0, fontSize: 10, fontWeight: 600 }}>
                    skip
                  </button>
                </>
              ) : line.status === 'excluded' ? (
                <span style={{ color: 'var(--hint)', textDecoration: 'line-through', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  skipped
                  <button type="button" onClick={() => onSetOverride(line.columnName, { exclude: false })}
                    title="Undo skip" style={{ background: 'transparent', border: 'none', color: 'var(--accent-dk)', cursor: 'pointer', fontSize: 10, fontWeight: 600, textDecoration: 'none', padding: 0 }}>
                    undo
                  </button>
                </span>
              ) : line.status === 'ready' ? (
                <span style={{ fontWeight: 600, color: 'var(--success-fg)' }}>
                  {line.qty} × {parts.find(p => p.id === line.sku)?.name || line.sku}
                </span>
              ) : line.status === 'pair-missing' ? (
                <span style={{ color: 'var(--amber)', display: 'inline-flex', alignItems: 'center', gap: 4 }}><Icon name="alert" size={12} /> {line.reason}</span>
              ) : null}
            </div>
            {/* Warehouse-sourced line -> which bin it comes off. */}
            <div style={{ marginLeft: 118 }}>
              <BinSourceSelect alloc={binAllocFor(line)} onChange={v => onSetBin(line, v)} />
            </div>
            </div>
          ))}
          <button type="button" onClick={onAddMaterial}
            style={{ alignSelf: 'flex-start', marginTop: 2, fontSize: 11, fontWeight: 600, color: 'var(--accent-dk)', background: 'transparent', border: 'none', cursor: 'pointer', padding: '2px 0', display: 'inline-flex', alignItems: 'center', gap: 4 }}>
            <Icon name="plus" size={12} /> Add material
          </button>
          {job.lines.some(l => (l.status === 'unmapped' || l.status === 'manual') && !l._manual) && (
            <div style={{ fontSize: 10, color: 'var(--hint)', marginTop: 1 }}>
              Cell lists several materials? Skip it and add each one here.
            </div>
          )}
        </div>
      )}
    </div>
    </>
  )
}

// ─── Sub-components ─────────────────────────────────────────────────────
// Section / MappingRow / StatusBadge / selectStyle / SourceLocationSelect
// + the webhook panels live in ./importShared (shared with
// SonarImportSheet). Only the sheet-specific bits stay here.

// Status vocabulary for the job rows — this sheet's resolver failure
// modes. Rendered by the shared StatusBadge.
const JOB_STATUS_MAP = {
  ready:             { label: 'ready',           color: 'var(--teal-dk)',  bg: 'var(--teal-lt)' },
  'no-crew':         { label: 'no crew',         color: 'var(--amber)',    bg: 'var(--amber-lt)' },
  'no-truck':        { label: 'no truck',        color: 'var(--red)',      bg: 'var(--red-lt)' },
  // Label states the ACTION — the meta line already carries the diagnosis
  // ("no project tag"). Keep it short: the badge is flexShrink:0 and eats
  // width from the address. Do NOT add a separate "ready-override" status:
  // handleApply and stats both test `=== 'ready'` by string, so a ready-ish
  // sibling would silently drop every overridden row. Overriddenness is a
  // flag (phaseOverridden), never a status.
  'no-project':      { label: 'pick phase',      color: 'var(--amber)',    bg: 'var(--amber-lt)' },
  'project-unmapped':{ label: 'project unmapped',color: 'var(--amber)',    bg: 'var(--amber-lt)' },
  'no-project-bucket':{label: 'no bucket',       color: 'var(--red)',      bg: 'var(--red-lt)' },
  'no-materials':    { label: 'no materials',    color: 'var(--hint)',     bg: 'var(--gray-lt)' },
  'already-imported':{ label: 'already imported',color: 'var(--muted)',    bg: 'var(--gray-lt)' },
}

// Stable per-line key for bin picks: mapped/override lines by column, manual
// "+ Add material" lines by their position in the row's manual list.
function binLineKey(rowIdx, line) {
  return line._manual ? `${rowIdx}::+${line._manualIndex}` : `${rowIdx}::${line.columnName}`
}
