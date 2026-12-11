// FiberLog inventory API. Operations on inventory_locations, inventory_movements,
// inventory_stock, and parts_catalog. Keeps the inventory module decoupled
// from the rest of supabase.js so we can extract it later if needed.

import { db, searchPartsCatalog, fetchAllRows } from './supabase'
import { isoLocalDate } from './format'

// Re-export so the many existing `import { fetchAllRows } from './inventory'`
// call sites keep working — the implementation moved to supabase.js (#44).
export { fetchAllRows }
import { FOOTAGE_TYPE_VALUES } from './footageTypes'

// Natural / "logical" name compare. Beats plain localeCompare on alnum bin
// labels: "A2" < "A10" instead of "A10" < "A2". Used everywhere bins or
// alphanumeric labels are listed so creating a new bin slots it into the
// expected spot rather than the lexicographic one.
export function compareNamesNatural(a, b) {
  return (a || '').localeCompare(b || '', undefined, { numeric: true, sensitivity: 'base' })
}

// Group locations by their "Aisle N" name prefix for a tidy picker: numbered
// aisles ascending (1,2,…10 via numeric sortKey), then an "Other" group for
// non-aisle bins + warehouses/trucks/buckets. Each item gets `shelfLabel` =
// its name minus the "Aisle N," prefix, so rows under an aisle header read just
// "shelf e2". Tolerates inconsistent bin names ("Aisle 1, E4" vs "…, shelf c1")
// by grouping/sorting on the remainder. Mirrors the cycle-count bin picker.
export function groupLocationsByAisle(locations) {
  const map = new Map()
  for (const loc of locations || []) {
    const name = loc.name || ''
    const m = name.match(/^Aisle\s+(\S+?)\s*[,/]\s*(.*)$/i)
    const key = m ? `aisle-${m[1].toLowerCase()}` : 'other'
    const label = m ? `Aisle ${m[1]}` : 'Other'
    const sortKey = m ? (parseInt(m[1], 10) || 9998) : 9999
    const shelfLabel = m ? (m[2].trim() || name) : (loc.displayLabel || name)
    if (!map.has(key)) map.set(key, { key, label, sortKey, items: [] })
    map.get(key).items.push({ ...loc, shelfLabel })
  }
  const groups = Array.from(map.values())
  for (const g of groups) g.items.sort((a, b) => compareNamesNatural(a.shelfLabel, b.shelfLabel))
  return groups.sort((a, b) => a.sortKey - b.sortKey)
}

// ─── LOCATION TYPES ──────────────────────────────────────────────────────────

// The ONE display map for inventory_locations.type. The DB value for a
// project's consumption bucket is still `job_site` (CHECK-constrained,
// trigger-created by trg_ensure_project_job_site, referenced by RPCs) — the
// owner renamed it "Region" in the UI Aug 2026 because that's what each
// bucket is: one per region project. Render through here; four
// components used to carry their own disagreeing copies ("Job site",
// "Project bucket", "📍 Job site", "Project buckets").
export const LOCATION_TYPE_LABELS = {
  warehouse: 'Warehouse',
  truck:     'Truck',
  group:     'Group',
  job_site:  'Region',
  vendor:    'Vendor',
  scrap:     'Scrap',
  bin:       'Bin',
}

export function locationTypeLabel(type, { plural = false } = {}) {
  const base = LOCATION_TYPE_LABELS[type] || type || ''
  return plural && base ? `${base}s` : base
}

// Region buckets hold CONSUMED material — the permanent ledger of what each
// project used (fed by auto-deduct + the Sonar importers, read by the Sage
// export). Stock that landed there has left the shelf for good, so no
// "on hand" / usable rollup may count it. Every cross-location total in this
// module splits on this predicate; surfaces that show one part's footprint
// render region qty separately as "consumed" rather than hiding it.
export function isConsumedLocationType(type) {
  return type === 'job_site'
}

// ─── LOCATIONS ───────────────────────────────────────────────────────────────

// Get top-level locations (warehouses, trucks, regions, etc.). By default
// excludes bins — bins are queried separately via getBinsForWarehouse so
// the flat location list (used by pickers and pill rows) doesn't get
// flooded once warehouses start having sub-locations.
//
// Backward compatible: callers that pass a bare boolean still work
// (treated as `includeInactive`).
export async function getLocations(opts = {}) {
  if (typeof opts === 'boolean') opts = { includeInactive: opts }
  const { includeInactive = false, includeBins = false } = opts

  let q = db
    .from('inventory_locations')
    .select('*, assigned_user:users!inventory_locations_assigned_to_fkey(id, name, initials, crew_type)')
  if (!includeInactive) q = q.eq('is_active', true)
  if (!includeBins)     q = q.is('parent_location_id', null)
  const { data, error } = await q
  if (error) throw error
  const typeOrder = { warehouse: 0, truck: 1, group: 2, job_site: 3, vendor: 4, scrap: 5, bin: 6 }
  return (data || []).sort((a, b) => {
    const t = (typeOrder[a.type] ?? 9) - (typeOrder[b.type] ?? 9)
    if (t !== 0) return t
    const an = a.assigned_user?.name || a.name || ''
    const bn = b.assigned_user?.name || b.name || ''
    return compareNamesNatural(an, bn)
  })
}

// List bins under a specific warehouse. Empty array if the warehouse has
// no bins yet.
export async function getBinsForWarehouse(warehouseId, { includeInactive = false } = {}) {
  if (!warehouseId) return []
  let q = db
    .from('inventory_locations')
    .select('*')
    .eq('parent_location_id', warehouseId)
    .eq('type', 'bin')
  if (!includeInactive) q = q.eq('is_active', true)
  const { data, error } = await q
  if (error) throw error
  return (data || []).sort((a, b) => compareNamesNatural(a.name, b.name))
}

// ─── Well-known bins ─────────────────────────────────────────────────────────
// Resolved by NAME, not by a flag column — same precedent as the field-return
// quarantine bin. Renaming the bin in the Locations admin silently turns the
// default off (falls back to "pick one"), which is the right failure mode.
export const RECEIVING_BIN_NAME = 'Receiving dock'
export const RETURNS_BIN_NAME   = 'Returns – to test'

// Where a PO delivery should land by default: the active bin named
// RECEIVING_BIN_NAME plus the warehouse that owns it. Fetches the bin rows
// itself (getLocations() excludes bins). Never throws — a missing bin just
// means no default.
export async function getDefaultReceivingLocation() {
  try {
    const { data, error } = await db
      .from('inventory_locations')
      .select('id, name, parent_location_id')
      .eq('type', 'bin')
      .eq('is_active', true)
      .eq('name', RECEIVING_BIN_NAME)
      .limit(1)
    if (error || !data?.length) return null
    const bin = data[0]
    if (!bin.parent_location_id) return null
    return { warehouseId: bin.parent_location_id, binId: bin.id, binName: bin.name }
  } catch {
    return null
  }
}

export async function createLocation({ name, type, assigned_to, notes, parent_location_id }) {
  const payload = {
    name,
    type,
    assigned_to: assigned_to || null,
    notes: notes || null,
  }
  // Only set parent_location_id when relevant — passing null on a non-bin
  // is fine but verbose.
  if (parent_location_id) payload.parent_location_id = parent_location_id

  const { data, error } = await db
    .from('inventory_locations')
    .insert(payload)
    .select('*, assigned_user:users!inventory_locations_assigned_to_fkey(id, name, initials, crew_type)')
    .single()
  if (error) throw error
  return data
}

export async function updateLocation(id, updates) {
  const { data, error } = await db
    .from('inventory_locations')
    .update(updates)
    .eq('id', id)
    .select('*, assigned_user:users!inventory_locations_assigned_to_fkey(id, name, initials, crew_type)')
    .single()
  if (error) throw error
  return data
}

// Back-compat thin wrapper. New flow uses deactivateLocationWithRecovery
// directly to enable the materials-recovery UX. This one stays so any
// caller that just wants the legacy "flip the bit" behavior keeps working.
export async function deactivateLocation(id) {
  return deactivateLocationWithRecovery(id, [], null)
}

// Atomic retire + optional materials recovery. RPC handles owner-only
// gating, source/destination validation, transfer movement inserts, and
// the final is_active=false flip in one transaction.
//
// recoveryItems shape: [{ partId, quantity, unit }]. Empty = retire only.
// destinationLocationId required when recoveryItems.length > 0.
export async function deactivateLocationWithRecovery(locationId, recoveryItems, destinationLocationId) {
  const items = (recoveryItems || []).map(i => ({
    part_id: i.partId,
    quantity: i.quantity,
    unit: i.unit || 'ea',
  }))
  const { data, error } = await db.rpc('deactivate_location_with_recovery', {
    p_location_id: locationId,
    p_recovery_items: items,
    p_destination_location_id: destinationLocationId || null,
  })
  if (error) throw error
  return data
}

// ─── STOCK ───────────────────────────────────────────────────────────────────

// fetchAllRows (the >1,000-row pager) moved to lib/supabase.js — see the #44
// note there. Re-exported above; any full-table read that feeds MOVEMENT
// WRITES (ReconcileSheet's live-stock resolve, orphan sweeps) must page —
// a truncated row reading as "0 on hand" turns into a wrong adjust movement.

export async function getStockByLocation(locationId) {
  // department rides along for the crew sheet's whitelist badges (a part
  // is "not loadable" when crew_type_part_restrictions excludes its
  // department) — see CrewMovementSheet.
  const data = await fetchAllRows(() => db
    .from('inventory_stock')
    .select('quantity, last_movement_at, parts_catalog(id, name, unit, category, material_group, department, is_active)')
    .eq('location_id', locationId)
    .order('part_id'))
  return data
    .filter(r => Number(r.quantity) !== 0)
    .sort((a, b) => (a.parts_catalog?.name || '').localeCompare(b.parts_catalog?.name || ''))
}

// Flat stock snapshot for a small set of locations — {location_id, part_id,
// quantity} rows, optionally narrowed to one part. Backs the per-line source
// truck picker (on-hand per truck for one part) and the submit sheet's
// over-draw warnings (all parts across the involved trucks). Point-in-time
// read, same staleness posture as MyStockView (inventory_stock has no
// realtime publication).
export async function getStockForLocations(locationIds, { partId = null } = {}) {
  const ids = (locationIds || []).filter(Boolean)
  if (ids.length === 0) return []
  let q = db
    .from('inventory_stock')
    .select('location_id, part_id, quantity')
    .in('location_id', ids)
  if (partId) q = q.eq('part_id', partId)
  const { data, error } = await q
  if (error) throw error
  return data || []
}

// Returns ALL active stock grouped by part. Used by the crew "Find a
// part" Load mode. Three parallel flat queries instead of one embedded
// join — PostgREST's nested select() is convenient but joins per row
// and is markedly slower than three lookup-by-key fetches that the
// client merges. Significant savings even on small datasets (~3-5×).
// Filters: active parts only, non-zero qty only. excludeLocationId
// drops the caller's truck (or whatever pull location they're loading
// INTO) so they don't see it as a possible source.
export async function getAllStockGrouped({ excludeLocationId = null, excludeTypes = [] } = {}) {
  const [stockRows, partRows, locRows] = await Promise.all([
    // All three legs page (#44): stock crossed the 1,000-row cap long ago,
    // and the catalog (608 active, Aug 2026) + locations are growing toward
    // it — a silently truncated parts leg would drop SKUs from crew search.
    fetchAllRows(() => db
      .from('inventory_stock')
      .select('part_id, location_id, quantity')
      .order('part_id').order('location_id')),
    fetchAllRows(() => db
      .from('parts_catalog')
      .select('id, name, nickname, attributes, unit, category, material_group, department, refurb_of')
      .eq('is_active', true)
      .order('id')),
    fetchAllRows(() => db
      .from('inventory_locations')
      .select('id, name, type, parent_location_id, assigned_to')
      .eq('is_active', true)
      .order('id')),
  ])

  // Index part + location lookups
  const partById = new Map(partRows.map(p => [p.id, p]))
  const locById = new Map(locRows.map(l => [l.id, l]))
  const parentNameById = new Map(
    locRows.filter(l => l.type === 'warehouse').map(l => [l.id, l.name])
  )

  const byPart = new Map()
  for (const r of stockRows) {
    const qty = Number(r.quantity || 0)
    if (qty <= 0) continue
    const part = partById.get(r.part_id)
    if (!part) continue  // part is inactive or missing
    const loc = locById.get(r.location_id)
    if (!loc) continue  // location is inactive or missing
    if (excludeLocationId && loc.id === excludeLocationId) continue
    if (excludeTypes.includes(loc.type)) continue  // e.g. job_site buckets are not pull sources
    if (!byPart.has(part.id)) {
      byPart.set(part.id, {
        partId: part.id,
        name: part.name,
        nickname: part.nickname || null,
        attributes: part.attributes || {},
        unit: part.unit,
        category: part.category,
        material_group: part.material_group,
        department: part.department,
        refurb_of: part.refurb_of || null,   // crew pickers badge refurbished twins
        locations: [],
        totalQty: 0,
      })
    }
    const entry = byPart.get(part.id)
    const parentName = loc.parent_location_id ? parentNameById.get(loc.parent_location_id) : null
    entry.locations.push({
      locationId: loc.id,
      name: loc.name,
      type: loc.type,
      hasOwner: !!loc.assigned_to,
      parentName,
      // Bin labels show their own name only ("Aisle 4, shelf e2"). The
      // warehouse prefix is redundant — only one warehouse has aisle bins, so
      // the aisle implies it. (Restore `parentName · name` here if a second
      // aisle-bearing warehouse is ever added, for disambiguation.)
      displayLabel: loc.name,
      qty,
    })
    entry.totalQty += qty
  }
  for (const e of byPart.values()) {
    e.locations.sort((a, b) => b.qty - a.qty)
  }
  return Array.from(byPart.values()).sort((a, b) => (a.name || '').localeCompare(b.name || ''))
}

// Per-part location breakdown. Returns where a given SKU has been
// logged (any qty > 0), each row labeled "Warehouse · Bin" when the
// location is a bin, or just the location name otherwise. Matches the
// formatting used by getAllStockGrouped (line 184) so labels are
// consistent across surfaces.
//
// Used by the Parts tab "📍 Locations" drill-in. Cheap enough to
// re-fetch on every overlay open — bypasses caching to keep the
// payload fresh after recent movements.
//
// `totalQty` is USABLE on hand only. Region rows stay in `locations`
// (flagged `isConsumed`) so a reader can still see where a part went, but
// their qty rolls into `consumedQty` instead — see isConsumedLocationType.
//
// `includeZero` keeps the qty ≤ 0 rows too (still excluded from both totals).
// The part-history Balance picker needs them: a bin that's empty TODAY but
// moved this part last month is exactly the place a manager wants to replay.
//
// `includeNegative` keeps the qty < 0 rows (flagged `isNegative`, sorted
// FIRST). A negative truck is the most important line on this list — it means
// more was deducted than was ever loaded, and the Parts tab's On Hand column
// silently nets it against real shelf stock (a −17k crew truck once hid inside
// a 40k yard as "23k in stock"). `negativeQty` is the absolute shortfall across
// usable locations; `totalQty` stays positive-only so the two can be shown
// side by side instead of netted.
export async function getPartLocations(partId, { includeZero = false, includeNegative = false } = {}) {
  if (!partId) return { totalQty: 0, consumedQty: 0, negativeQty: 0, negativeCount: 0, locations: [] }
  const [stockRes, locsRes] = await Promise.all([
    db.from('inventory_stock')
      .select('location_id, quantity, last_movement_at')
      .eq('part_id', partId),
    db.from('inventory_locations')
      .select('id, name, type, parent_location_id, assigned_to, is_active'),
  ])
  if (stockRes.error) throw stockRes.error
  if (locsRes.error) throw locsRes.error

  const locById = new Map((locsRes.data || []).map(l => [l.id, l]))
  const parentNameById = new Map(
    (locsRes.data || []).filter(l => l.type === 'warehouse').map(l => [l.id, l.name])
  )

  let totalQty = 0
  let consumedQty = 0
  let negativeQty = 0
  let negativeCount = 0
  const locations = []
  for (const r of stockRes.data || []) {
    const qty = Number(r.quantity || 0)
    const isNegative = qty < 0
    // Surface only places it's actually located — unless the caller asked
    // to see the holes too.
    if (qty <= 0 && !includeZero && !(isNegative && includeNegative)) continue
    const loc = locById.get(r.location_id)
    if (!loc) continue
    const parentName = loc.parent_location_id ? parentNameById.get(loc.parent_location_id) : null
    const isConsumed = isConsumedLocationType(loc.type)
    if (isNegative && !isConsumed) { negativeQty += -qty; negativeCount += 1 }
    locations.push({
      locationId: loc.id,
      name: loc.name,
      type: loc.type,
      isConsumed,
      isNegative,
      hasOwner: !!loc.assigned_to,
      isActive: !!loc.is_active,
      parentLocationId: loc.parent_location_id || null,
      parentName,
      // Bin name only — warehouse prefix dropped (one aisle-warehouse; aisle implies it).
      displayLabel: loc.name,
      qty,
      lastMovementAt: r.last_movement_at || null,
    })
    if (qty <= 0) continue  // includeZero rows are listed, never summed
    if (isConsumed) consumedQty += qty
    else totalQty += qty
  }
  // Negative holes first (worst first), then usable locations (qty desc),
  // consumed regions after — so a `.slice(0, 3)` summary reads the shelf,
  // not the ledger, and a shortfall is never scrolled past.
  locations.sort((a, b) =>
    (a.isConsumed - b.isConsumed) || (b.isNegative - a.isNegative) || (a.isNegative ? a.qty - b.qty : b.qty - a.qty))
  return { totalQty, consumedQty, negativeQty, negativeCount, locations }
}

// Pure fold behind getStockSummary — one row per part, USABLE on hand in
// `total` and region-consumed qty in `consumed`, never blended. A part with
// nothing left on the shelf but a consumption history still gets a row
// (total 0, consumed > 0): "we used 1,200 and have none" is the honest
// stock picture, and it was listed before too — with the consumed qty
// wrongly shown as on hand. `locationCount` counts usable spots only.
export function foldStockSummary(rows) {
  const byPart = new Map()
  for (const row of rows || []) {
    const qty = Number(row.quantity) || 0
    if (qty === 0) continue
    let cur = byPart.get(row.part_id)
    if (!cur) {
      cur = {
        part_id: row.part_id,
        name: row.parts_catalog?.name || row.part_id,
        unit: row.parts_catalog?.unit || 'ea',
        category: row.parts_catalog?.category || null,
        is_active: row.parts_catalog?.is_active !== false,
        total: 0,
        consumed: 0,
        locationCount: 0,
      }
      byPart.set(row.part_id, cur)
    }
    if (isConsumedLocationType(row.location?.type)) {
      cur.consumed += qty
    } else {
      cur.total += qty
      cur.locationCount++
    }
  }
  return [...byPart.values()].sort((a, b) => a.name.localeCompare(b.name))
}

export async function getStockSummary() {
  // Full-table read — must page. Un-paginated, this truncated at 1,000 of
  // ~1,400 rows and the "all locations" Stock view silently under-counted
  // (root cause of the July 2026 audit's 80-vs-480 mismatch, backlog #29).
  const data = await fetchAllRows(() => db
    .from('inventory_stock')
    .select(`
      part_id, quantity,
      parts_catalog(id, name, unit, category, material_group, is_active),
      location:inventory_locations(type)
    `)
    .order('part_id').order('location_id'))
  return foldStockSummary(data)
}

// ─── SONAR ROUTING ───────────────────────────────────────────────────────────

// Each part has a sonar_routing policy that determines where a Sonar import
// sends its issue/transfer movements. 'ask' = manager picks per row.
export const SONAR_ROUTING_OPTIONS = [
  { id: 'region',  label: 'Region (by city)',   desc: 'Look up customer city → region bucket' },
  { id: 'gigwave', label: 'Always Gigwave',     desc: 'Wireless equipment that always goes to Gigwave' },
  // 'none' is a legacy token; the standalone "None" bucket was retired and
  // Fixed Wireless took over. Kept as-is to avoid a sonar_routing CHECK change.
  { id: 'none',    label: 'Always Fixed Wireless', desc: 'Wireless equipment that always goes to Fixed Wireless' },
  { id: 'ask',     label: 'Ask per row',        desc: 'Manager picks the destination for each row at import time' },
]

// Update a single part's sonar_routing policy. Used by SonarImportSheet's
// per-model picker; persists across imports so the manager only sets each
// SKU once.
export async function setPartSonarRouting(partId, policy) {
  if (!partId) throw new Error('partId required')
  if (!['region','gigwave','none','ask'].includes(policy)) {
    throw new Error(`Invalid sonar_routing: ${policy}`)
  }
  const { error } = await db
    .from('parts_catalog')
    .update({ sonar_routing: policy })
    .eq('id', partId)
  if (error) throw error
}

// Fetch all city → bucket mappings. Returns a Map<city, location_id>.
// city keys are stored case-sensitive but we'll do uppercase lookups
// in the sheet to match Sonar's variable casing.
export async function getSonarCityMap() {
  const { data, error } = await db
    .from('sonar_city_bucket_map')
    .select('city, location_id')
  if (error) throw error
  const m = new Map()
  for (const row of data || []) {
    if (row.city) m.set(row.city.toUpperCase(), row.location_id)
  }
  return m
}

// Upsert a city → bucket mapping.
export async function setSonarCityBucket(city, locationId) {
  if (!city || !locationId) throw new Error('city and locationId required')
  const { error } = await db
    .from('sonar_city_bucket_map')
    .upsert(
      { city: city.toUpperCase(), location_id: locationId },
      { onConflict: 'city' }
    )
  if (error) throw error
}

// Clear a city → bucket mapping (revert to "needs manual pick").
export async function clearSonarCityBucket(city) {
  if (!city) return
  const { error } = await db
    .from('sonar_city_bucket_map')
    .delete()
    .eq('city', city.toUpperCase())
  if (error) throw error
}

// Sonar Project → FiberLog phase map. Sonar's install report tags each
// row with a project (Center Creek, Cold Springs, etc.); these are
// sub-regions of the FiberLog regional projects. We map them to phases
// under those regional projects so:
//   • Materials still land in the regional inventory bucket (no bucket
//     explosion in the picker)
//   • Each movement carries phase_id for per-cost-center Sage export
//
// Bucket resolution happens at apply-time: phase.project_id → look up
// the project's job_site bucket.
export async function getSonarProjectMap() {
  const { data, error } = await db
    .from('sonar_project_phase_map')
    .select('project, phase_id')
  if (error) throw error
  const m = new Map()
  for (const row of data || []) {
    if (row.project) m.set(row.project.toUpperCase(), row.phase_id)
  }
  return m
}

export async function setSonarProjectPhase(project, phaseId) {
  if (!project || !phaseId) throw new Error('project and phaseId required')
  const { error } = await db
    .from('sonar_project_phase_map')
    .upsert(
      { project: project.toUpperCase(), phase_id: phaseId },
      { onConflict: 'project' }
    )
  if (error) throw error
}

export async function clearSonarProjectPhase(project) {
  if (!project) return
  const { error } = await db
    .from('sonar_project_phase_map')
    .delete()
    .eq('project', project.toUpperCase())
  if (error) throw error
}

// Sonar source → FiberLog location map. Used for Previous Inventory
// Location values that aren't crew members — most commonly "Warehouse" —
// so when a tech grabs equipment without first logging the truck loadout
// in Sonar, the resulting install row still routes correctly (warehouse →
// project bucket) instead of silently failing as 'no-crew'. Picks persist
// so the manager configures once per source string, forever.
export async function getSonarSourceLocationMap() {
  const { data, error } = await db
    .from('sonar_source_location_map')
    .select('sonar_source, location_id')
  if (error) throw error
  const m = new Map()
  for (const row of data || []) {
    if (row.sonar_source) m.set(row.sonar_source.toUpperCase(), row.location_id)
  }
  return m
}

export async function setSonarSourceLocation(sonarSource, locationId) {
  if (!sonarSource || !locationId) throw new Error('sonarSource and locationId required')
  const { error } = await db
    .from('sonar_source_location_map')
    .upsert(
      { sonar_source: sonarSource.toUpperCase(), location_id: locationId },
      { onConflict: 'sonar_source' }
    )
  if (error) throw error
}

// Fiber-jobs: a Sonar JOB TYPE can name the source bucket too (Dec 2026 —
// "Fiber Contractor Drop" was split into "R&S Contractor Drop" and
// "CornerStone Contractor Drop" so the job type says which contractor's
// stock went in; the completer, cparisi, enters both and can't tell them
// apart). Stored in the same sonar_source_location_map under a prefixed key
// so it can never collide with a username or a "Previous Inventory
// Location" value. Case- and whitespace-insensitive.
export const JOB_TYPE_SOURCE_PREFIX = 'JOBTYPE:'
export function jobTypeSourceKey(jobTypeRaw) {
  const t = String(jobTypeRaw || '').trim().replace(/\s+/g, ' ').toUpperCase()
  return t ? JOB_TYPE_SOURCE_PREFIX + t : ''
}

export async function clearSonarSourceLocation(sonarSource) {
  if (!sonarSource) return
  const { error } = await db
    .from('sonar_source_location_map')
    .delete()
    .eq('sonar_source', sonarSource.toUpperCase())
  if (error) throw error
}

// Bulk-create phases and seed the Sonar project map in one pass. Each
// item: { sonarProject: string, projectId: uuid, phaseName: string }.
// For each, creates a phase under projectId (auto-incrementing
// sequence_order against existing phases) and upserts sonar_project_phase_map.
// Returns { created: number, skipped: number, errors: [{sonarProject, message}] }.
export async function bulkCreateSonarPhases(items) {
  if (!Array.isArray(items) || items.length === 0) return { created: 0, skipped: 0, errors: [] }
  // Fetch current max sequence_order per project once, in bulk
  const projectIds = [...new Set(items.map(i => i.projectId).filter(Boolean))]
  const seqByProject = new Map()
  for (const pid of projectIds) {
    const { data } = await db
      .from('phases')
      .select('sequence_order')
      .eq('project_id', pid)
      .order('sequence_order', { ascending: false })
      .limit(1)
    seqByProject.set(pid, (data?.[0]?.sequence_order || 0))
  }

  let created = 0
  let skipped = 0
  const errors = []
  for (const item of items) {
    if (!item.projectId || !item.phaseName) { skipped++; continue }
    // Skip if a phase with the same name already exists under that project
    const { data: existing } = await db
      .from('phases')
      .select('id')
      .eq('project_id', item.projectId)
      .ilike('name', item.phaseName.trim())
      .maybeSingle()
    let phaseId = existing?.id || null
    if (!phaseId) {
      const nextSeq = (seqByProject.get(item.projectId) || 0) + 1
      seqByProject.set(item.projectId, nextSeq)
      const { data, error } = await db
        .from('phases')
        .insert({
          project_id: item.projectId,
          name: item.phaseName.trim(),
          sequence_order: nextSeq,
        })
        .select('id')
        .single()
      if (error) { errors.push({ sonarProject: item.sonarProject, message: error.message }); continue }
      phaseId = data.id
      created++
    } else {
      skipped++
    }
    // Always set/refresh the map entry
    if (item.sonarProject && phaseId) {
      const { error: mapErr } = await db
        .from('sonar_project_phase_map')
        .upsert(
          { project: item.sonarProject.toUpperCase(), phase_id: phaseId },
          { onConflict: 'project' }
        )
      if (mapErr) errors.push({ sonarProject: item.sonarProject, message: 'phase created but map upsert failed: ' + mapErr.message })
    }
  }
  return { created, skipped, errors }
}

// Phases enriched with their parent project + the project's job_site
// bucket — used by the SonarImportSheet picker (one dropdown for both
// mapping AND bucket resolution).
export async function getPhasesWithBuckets() {
  const { data, error } = await db
    .from('phases')
    .select(`
      id, name, project_id, status, sequence_order,
      project:projects(id, name, service_for_project_id)
    `)
    .order('name')
  if (error) throw error
  // sequence_order + project.service_for_project_id feed lib/serviceRouting
  // (fix-job redirect to a project's Service sibling) — keep them selected.
  // Fetch buckets per project in one shot
  const { data: buckets, error: bErr } = await db
    .from('inventory_locations')
    .select('id, project_id')
    .eq('type', 'job_site')
    .eq('is_active', true)
    .not('project_id', 'is', null)
  if (bErr) throw bErr
  const bucketByProject = new Map()
  for (const b of buckets || []) bucketByProject.set(b.project_id, b.id)
  return (data || []).map(ph => ({
    ...ph,
    project_name: ph.project?.name || '',
    bucket_id: bucketByProject.get(ph.project_id) || null,
  }))
}

// ─── Sonar pending-imports queue ──────────────────────────────────────────
// Rows are inserted by the sonar-webhook edge function (daily Sonar push).
// Manager reviews + applies them via SonarImportSheet — same UI as a
// manual CSV upload, but with the CSV pre-loaded from the pending row.

// List pending webhook deliveries, newest first. Includes status='discarded'
// rows so the manager can see auto-discarded deliveries (e.g. unzip
// failures) without digging in the DB. Filter by report_type to scope
// to one report ('asset_consumption' or 'fiber_jobs').
export async function getPendingSonarImports({ includeProcessed = false, limit = 30, reportType = null } = {}) {
  let q = db.from('sonar_pending_imports')
    .select('id, received_at, filename, parsed_row_count, status, error_message, applied_at, applied_movement_count, discarded_at, discard_reason, report_type')
    .order('received_at', { ascending: false })
    .limit(limit)
  if (!includeProcessed) q = q.eq('status', 'pending')
  if (reportType) q = q.eq('report_type', reportType)
  const { data, error } = await q
  if (error) throw error
  return data || []
}

// Recently processed (imported OR discarded) deliveries — the audit
// trail behind the pending queue. Doesn't include the raw_csv to keep
// the list lightweight; the table grows but each row is tiny without it.
export async function getProcessedSonarImports({ limit = 30, reportType = null } = {}) {
  let q = db.from('sonar_pending_imports')
    .select('id, received_at, filename, parsed_row_count, status, error_message, applied_at, applied_movement_count, discarded_at, discard_reason, report_type')
    .in('status', ['imported', 'discarded'])
    .order('received_at', { ascending: false })
    .limit(limit)
  if (reportType) q = q.eq('report_type', reportType)
  const { data, error } = await q
  if (error) throw error
  return data || []
}

// Raw CSVs of one report family received since a date — pending AND already
// processed. The asset-consumption importer builds its per-account job index
// from the fiber-jobs deliveries this returns (lib/sonarJobIndex), so an ONT
// can be matched to the Drop Fix / Fiber Fix job it was assigned on. Daily
// deliveries are a few KB each. Only WEBHOOK deliveries live here — a
// fiber-jobs CSV uploaded by hand never enters this table and is invisible
// to the index (its jobs are still matched once the webhook copy arrives).
export async function getSonarRawCsvs({ reportType, sinceReceived }) {
  let q = db.from('sonar_pending_imports')
    .select('id, received_at, filename, raw_csv')
    .eq('report_type', reportType)
    .not('raw_csv', 'is', null)
    .order('received_at', { ascending: true })
  if (sinceReceived) q = q.gte('received_at', sinceReceived)
  const { data, error } = await q
  if (error) throw error
  return data || []
}

// Fetch a single pending import's full raw_csv. Separate from the list
// query so we don't ship the CSV blob for every row in the queue.
export async function getPendingSonarImport(id) {
  const { data, error } = await db
    .from('sonar_pending_imports')
    .select('*')
    .eq('id', id)
    .single()
  if (error) throw error
  return data
}

// Mark a pending import as imported after the manager applies its
// movements. movementCount is the actual number of transfers created
// (may be less than parsed_row_count if rows were excluded/unmapped).
export async function markSonarPendingImportApplied(id, { movementCount, userId }) {
  if (!id) throw new Error('id required')
  const { error } = await db
    .from('sonar_pending_imports')
    .update({
      status: 'imported',
      applied_at: new Date().toISOString(),
      applied_by: userId || null,
      applied_movement_count: movementCount || 0,
    })
    .eq('id', id)
    .eq('status', 'pending')  // guard against double-applying via stale UI
  if (error) throw error
}

// Soft-discard a pending import — manager judged it not worth importing
// (test fire, duplicate, etc). Stays in the table for audit.
export async function discardSonarPendingImport(id, { reason, userId }) {
  if (!id) throw new Error('id required')
  const { error } = await db
    .from('sonar_pending_imports')
    .update({
      status: 'discarded',
      discarded_at: new Date().toISOString(),
      discarded_by: userId || null,
      discard_reason: reason || 'Discarded by manager',
    })
    .eq('id', id)
    .eq('status', 'pending')
  if (error) throw error
}

// Undo a discard — put the delivery back in the pending queue. Safe because
// discard is soft (raw_csv is kept) and nothing was written to inventory;
// if any of its rows were imported via another delivery, the importer's
// already-imported markers flag them on Review. Only flips status='discarded'
// rows, never an imported one.
export async function restoreSonarPendingImport(id) {
  if (!id) throw new Error('id required')
  const { data, error } = await db
    .from('sonar_pending_imports')
    .update({
      status: 'pending',
      discarded_at: null,
      discarded_by: null,
      discard_reason: null,
    })
    .eq('id', id)
    .eq('status', 'discarded')
    .select('id')
  if (error) throw error
  // supabase-js returns no error when RLS or the status guard matched 0 rows.
  if (!data || data.length === 0) throw new Error('Delivery was not restored (already restored, or no permission)')
}

// Cheap per-location summary: how many distinct parts and total units sit
// at each location. One inventory_stock pull, aggregated client-side.
// Returns Map<location_id, { distinctParts, totalUnits }>. Used by the
// Locations tab to badge each card with what's actually inside.
export async function getStockCountsByLocation() {
  // Full-table read — must page past the 1,000-row PostgREST cap.
  const data = await fetchAllRows(() => db
    .from('inventory_stock')
    .select('location_id, quantity')
    .order('part_id').order('location_id'))
  const m = new Map()
  for (const r of data) {
    const qty = Number(r.quantity) || 0
    if (qty === 0) continue
    const cur = m.get(r.location_id) || { distinctParts: 0, totalUnits: 0 }
    cur.distinctParts += 1
    cur.totalUnits += qty
    m.set(r.location_id, cur)
  }
  return m
}

// Pure fold behind getStockTotalsByPart. Region-consumed rows are skipped
// (isConsumedLocationType) — this feeds the Parts tab's "On Hand" column
// and its CSV, both of which mean "what's on a shelf or truck".
export function foldStockTotalsByPart(rows) {
  const totals = new Map()
  for (const row of rows || []) {
    if (isConsumedLocationType(row.location?.type)) continue
    totals.set(row.part_id, (totals.get(row.part_id) || 0) + Number(row.quantity || 0))
  }
  return totals
}

// Pure fold: which parts have a usable location sitting BELOW zero, and by
// how much. Regions are skipped (not stock either way). Returns
// Map<part_id, { count, qty }> — `qty` is the absolute shortfall (a positive
// number) summed across that part's negative locations. The Parts tab flags
// these rows so a truck that's been auto-deducted past empty is visible at a
// glance instead of silently netted into On Hand.
export function foldNegativeStockByPart(rows) {
  const out = new Map()
  for (const row of rows || []) {
    if (isConsumedLocationType(row.location?.type)) continue
    const qty = Number(row.quantity || 0)
    if (qty >= 0) continue
    const cur = out.get(row.part_id) || { count: 0, qty: 0 }
    cur.count += 1
    cur.qty += -qty
    out.set(row.part_id, cur)
  }
  return out
}

async function fetchStockRowsWithLocationType() {
  // Full-table read — must page past the 1,000-row PostgREST cap.
  return fetchAllRows(() => db
    .from('inventory_stock')
    .select('part_id, quantity, location:inventory_locations(type)')
    .order('part_id').order('location_id'))
}

// Get USABLE stock per part across all locations (regions excluded). Used by
// the Parts admin's On Hand column + CSV and to sort drafts by stock volume
// (so high-volume drafts surface first). Returns Map<part_id, totalQty>.
export async function getStockTotalsByPart() {
  return foldStockTotalsByPart(await fetchStockRowsWithLocationType())
}

// Same read, both folds — the Parts tab wants the On Hand number AND the
// per-part negative flag from one table scan. Returns { totals, negatives }.
export async function getStockTotalsAndNegativesByPart() {
  const rows = await fetchStockRowsWithLocationType()
  return { totals: foldStockTotalsByPart(rows), negatives: foldNegativeStockByPart(rows) }
}

// Get stock at a warehouse including all its bins. Returns flat rows with
// the location attached so the UI can show which bin each row came from.
// Used when the Stock tab is scoped to a warehouse and we want the rollup
// view (warehouse-level stock + every bin's stock).
export async function getStockForWarehouseTree(warehouseId) {
  if (!warehouseId) return []
  // Fetch the warehouse itself plus every bin under it
  const { data: locs, error: locsErr } = await db
    .from('inventory_locations')
    .select('id, name, type, parent_location_id')
    .or(`id.eq.${warehouseId},parent_location_id.eq.${warehouseId}`)
  if (locsErr) throw locsErr

  const locIds = (locs || []).map(l => l.id)
  if (locIds.length === 0) return []

  // Paged: the Main Warehouse tree is already ~900 stock rows — an
  // un-paginated read would silently drop rows once it crosses 1,000.
  const stock = await fetchAllRows(() => db
    .from('inventory_stock')
    .select(`
      quantity, last_movement_at, location_id,
      parts_catalog(id, name, unit, category, material_group, is_active),
      location:inventory_locations(id, name, type, parent_location_id)
    `)
    .in('location_id', locIds)
    .order('part_id').order('location_id'))
  return stock.filter(r => Number(r.quantity) !== 0)
}

// Per-location, non-zero stock rows for a set of parts. Used by the import
// "sweep" (deactivate + zero parts not in the file) to (a) show each orphan's
// stock and where it sits and (b) build the balancing adjust movements. The
// `.in('part_id', …)` filter is chunked so a large orphan set can't blow past
// PostgREST's URL length limit.
export async function getStockRowsForParts(partIds) {
  const ids = [...new Set((partIds || []).filter(Boolean))]
  if (ids.length === 0) return []
  const CHUNK = 200
  const out = []
  for (let i = 0; i < ids.length; i += CHUNK) {
    const chunk = ids.slice(i, i + CHUNK)
    // Paged per chunk: 200 widely-dispersed parts could cross PostgREST's
    // 1,000-row cap, and this feeds balancing ADJUST movements — a dropped
    // row would zero the wrong location (same class as backlog #29).
    const data = await fetchAllRows(() => db
      .from('inventory_stock')
      .select(`
        part_id, location_id, quantity,
        location:inventory_locations(id, name, type, parent_location_id)
      `)
      .in('part_id', chunk)
      .order('part_id').order('location_id'))
    for (const r of data) {
      if (Number(r.quantity) !== 0) out.push(r)
    }
  }
  return out
}

// Fold per-location stock entries into the two maps the part-aware pickers
// need. `byId` is exact-location on-hand (bins and top-levels each under
// their own id). `byTop` rolls bins up into their parent warehouse so a
// warehouse surfaces in the "has this part" group even when only one of its
// bins holds stock — the rollup can't come from binsByWarehouse because bins
// lazy-load only after the warehouse is selected. Entries for the same
// location sum (multi-part callers pass one entry per part per location).
// qty ≤ 0 is dropped: getStockRowsForParts returns non-zero rows that can be
// NEGATIVE, and a negative-stock truck must not land in "has this part".
export function buildLocationQtyMaps(entries) {
  const byId = new Map()
  const byTop = new Map()
  for (const e of entries || []) {
    const qty = Number(e.qty) || 0
    if (qty <= 0) continue
    byId.set(e.locationId, (byId.get(e.locationId) || 0) + qty)
    const topId = e.parentLocationId || e.locationId
    byTop.set(topId, (byTop.get(topId) || 0) + qty)
  }
  return { byId, byTop }
}

// ─── MOVEMENTS ───────────────────────────────────────────────────────────────

// Movement-type rules. Mirrors the DB's movement_endpoints_valid CHECK
// constraint so we fail fast in the client with a friendly message instead
// of a generic Postgres CHECK error after the round-trip. Also validates
// the type itself, which the DB enum constraint covers separately.
//
// Throws Error with a human-readable message; returns nothing on success.
export function validateMovement({ movement_type, from_location_id, to_location_id }) {
  const TYPES = ['receive', 'transfer', 'return', 'issue', 'scrap', 'adjust']
  if (!TYPES.includes(movement_type)) {
    throw new Error(`Unknown movement type "${movement_type}"`)
  }

  const hasFrom = !!from_location_id
  const hasTo   = !!to_location_id

  switch (movement_type) {
    case 'receive':
      if (hasFrom || !hasTo) throw new Error('Receive needs a destination location and no source')
      break
    case 'issue':
      if (!hasFrom || hasTo) throw new Error('Issue needs a source location and no destination')
      break
    case 'scrap':
      if (!hasFrom || hasTo) throw new Error('Scrap needs a source location and no destination')
      break
    case 'transfer':
      if (!hasFrom || !hasTo)             throw new Error('Transfer needs both source and destination')
      if (from_location_id === to_location_id) throw new Error('Transfer source and destination must be different')
      break
    case 'return':
      if (!hasFrom || !hasTo)             throw new Error('Return needs both source and destination')
      if (from_location_id === to_location_id) throw new Error('Return source and destination must be different')
      break
    case 'adjust':
      if (hasFrom && hasTo)  throw new Error('Adjust must be one-sided (positive: destination only; negative: source only)')
      if (!hasFrom && !hasTo) throw new Error('Adjust needs either a source (negative) or destination (positive)')
      break
  }
}

// "Counted total" adjust mode (backlog #38): the manager at the shelf enters
// the ABSOLUTE count they see; we book the ±delta as one-sided adjusts.
// Pure so the payload math (which decides real stock corrections) is testable.
//
//   lines            [{ part_id, unit, counted }] — counted is the absolute number seen
//   systemQtyByPartId map/object of part_id → system qty AT the counted location.
//                    MUST come from a read that keeps negative rows (e.g.
//                    getStockRowsForParts filtered to the location) — a part
//                    absent from the map reads as system 0, which is also how
//                    zero-qty rows arrive (the stock readers drop them).
//   locationId       the counted location (warehouse-level or bin)
//   opts.noteBase    prefix for the self-documenting note ("Spot count 2026-08-25")
//   opts.createdBy   stamped on every payload (RLS requires it)
//
// Returns { payloads, skipped }: delta>0 → to-only adjust, delta<0 → from-only
// with abs qty (validateMovement's one-sided rules), delta=0 → skipped++.
export function buildCountedAdjustPayloads(lines, systemQtyByPartId, locationId, { noteBase = 'Spot count', createdBy = null } = {}) {
  if (!locationId) throw new Error('Counted-total adjust needs the counted location')
  const sysOf = partId => {
    const v = systemQtyByPartId instanceof Map ? systemQtyByPartId.get(partId) : systemQtyByPartId?.[partId]
    return Number(v ?? 0)
  }
  const payloads = []
  let skipped = 0
  for (const line of lines || []) {
    const counted = Number(line.counted)
    if (isNaN(counted) || counted < 0) throw new Error(`${line.part_id}: counted quantity must be zero or more`)
    const sys = sysOf(line.part_id)
    const delta = counted - sys
    if (delta === 0) { skipped++; continue }
    const payload = {
      movement_type: 'adjust',
      part_id: line.part_id,
      quantity: Math.abs(delta),
      unit: line.unit || 'ea',
      notes: `${noteBase} — counted ${counted}, system had ${sys}`,
      created_by: createdBy,
    }
    if (delta > 0) payload.to_location_id = locationId
    else payload.from_location_id = locationId
    payloads.push(payload)
  }
  return { payloads, skipped }
}

// Book one count variance (diff = counted − system at `locationId`) as the
// moves it really was. Each split { locationId, qty } is a transfer — gain:
// split → here, loss: here → split — and whatever the splits don't cover is a
// one-sided adjust here. Same rule as resolve_count_resolution's p_splits
// (count review), used by Reconcile so both places book a split identically.
// Throws when the splits add up to more than the difference.
export function buildSplitVariancePayloads({ partId, unit = 'ea', locationId, diff, splits = [], notes = null, createdBy = null }) {
  const d = Number(diff)
  if (!locationId) throw new Error('Variance needs its location')
  if (!d) return []
  // Rounded: SQL sums numerics exactly, JS floats don't (0.1 + 0.2).
  const total = Math.round(splits.reduce((t, s) => t + Number(s.qty), 0) * 1e6) / 1e6
  if (total > Math.abs(d)) throw new Error(`${partId}: the split adds up to ${total} but the difference is only ${Math.abs(d)}`)
  const base = { part_id: partId, unit, notes, created_by: createdBy }
  const payloads = []
  for (const s of splits) {
    const qty = Number(s.qty)
    if (!s.locationId || !(qty > 0)) throw new Error(`${partId}: each split needs a location and a quantity above 0`)
    if (s.locationId === locationId) throw new Error(`${partId}: a split can't point at the counted location itself`)
    payloads.push({
      ...base, movement_type: 'transfer', quantity: qty,
      from_location_id: d > 0 ? s.locationId : locationId,
      to_location_id:   d > 0 ? locationId : s.locationId,
    })
  }
  const rest = Math.round((Math.abs(d) - total) * 1e6) / 1e6
  if (rest > 0) {
    payloads.push({
      ...base, movement_type: 'adjust', quantity: rest,
      from_location_id: d < 0 ? locationId : null,
      to_location_id:   d > 0 ? locationId : null,
    })
  }
  return payloads
}

export async function getRecentMovements({ limit = 100, locationId = null, type = null, partId = null, receiptKind = null } = {}) {
  let q = db
    .from('inventory_movements')
    .select(`
      *,
      part:parts_catalog(id, name, unit),
      from_location:inventory_locations!inventory_movements_from_location_id_fkey(id, name, type),
      to_location:inventory_locations!inventory_movements_to_location_id_fkey(id, name, type),
      created_by_user:users!inventory_movements_created_by_fkey(id, name, initials)
    `)
    .order('created_at', { ascending: false })
    .limit(limit)
  if (type) q = q.eq('movement_type', type)
  if (receiptKind) q = q.eq('receipt_kind', receiptKind)
  if (partId) q = q.eq('part_id', partId)
  if (locationId) {
    q = q.or(`from_location_id.eq.${locationId},to_location_id.eq.${locationId}`)
  }
  const { data, error } = await q
  if (error) throw error
  return data || []
}

// Movement history for ONE part, newest first.
//
// A thin wrapper rather than its own query: getRecentMovements already owns
// the FK-disambiguated join spec (the two location joins are ambiguous without
// the explicit constraint names), and a second copy is how the five-legacy-CSV
// -escapers problem starts. `part_id` + `created_at DESC` matches the existing
// idx_inv_movements_part_created, so this is an index scan.
//
// Capped rather than paged: the busiest part in the ledger has 284 movements
// and the median is 7, so a cap plus a "showing the most recent N" note beats
// paging UI. Receives are far smaller still (max 4 on any part), which is why
// the panel queries them separately instead of filtering a capped list —
// a created_at cap would silently drop the oldest receipts off a busy part
// and under-report the received total.
export async function getPartMovements(partId, { type = null, limit = 200 } = {}) {
  if (!partId) return []
  return getRecentMovements({ partId, type, limit })
}

export async function recordMovement({
  movement_type, part_id, quantity, unit,
  from_location_id, to_location_id,
  vendor_invoice, unit_cost, notes,
  task_id, submission_id, created_by,
  receipt_kind = null,   // receive rows only; DB trigger defaults to 'purchase'
  sonar_account_id = null,  // Sonar-import rows only (Account | ID)
}) {
  if (!created_by) throw new Error('recordMovement requires created_by')
  if (!part_id) throw new Error('recordMovement requires part_id')
  if (!quantity || Number(quantity) <= 0) throw new Error('quantity must be > 0')
  validateMovement({ movement_type, from_location_id, to_location_id })

  const { data, error } = await db
    .from('inventory_movements')
    .insert({
      movement_type, part_id, quantity: Number(quantity), unit: unit || null,
      from_location_id: from_location_id || null,
      to_location_id: to_location_id || null,
      vendor_invoice: vendor_invoice || null,
      unit_cost: unit_cost == null || unit_cost === '' ? null : Number(unit_cost),
      notes: notes || null,
      task_id: task_id || null,
      submission_id: submission_id || null,
      receipt_kind: receipt_kind || null,
      sonar_account_id: sonar_account_id || null,
      created_by,
    })
    .select(`
      *,
      part:parts_catalog(id, name, unit),
      from_location:inventory_locations!inventory_movements_from_location_id_fkey(id, name, type),
      to_location:inventory_locations!inventory_movements_to_location_id_fkey(id, name, type)
    `)
    .single()
  if (error) throw error
  return data
}

// ─── Negative-stock pre-flight ───────────────────────────────────────────────
// Nothing in the stack stops a movement that takes more than a location holds:
// validateMovement only checks endpoint SHAPE (a transfer has both ends, an
// adjust is one-sided), and the DB trigger just applies the delta. So moving
// 90 units out of a location holding 9 is a legal operation that silently
// leaves -81 behind.
//
// That is not hypothetical — the July 2026 first-time-binning pass drove 92
// warehouse rows negative that way (e.g. Aerial Clamp Kit: bin +90, warehouse
// -81, net 9). Almost none of it was real loss; it was stock misallocated
// between a warehouse and its own bins, which is exactly what makes a
// bin-level CSV disagree with a rolled-up screen.
//
// This is a WARNING, not a block: a genuine correction sometimes has to pass
// through zero, and the crew load path already uses warn-but-allow. Callers
// confirm, then proceed.

// Total deducted per (part, location), keyed `partId|locationId`.
//
// Pure + exported so the summing is tested: a batch routinely hits the same
// pair on several lines (one scan-to-move list, one CSV import), and checking
// each line against on-hand independently would wave through a batch that only
// goes negative in aggregate.
//
// Only the deducting side counts. `receive` has no source, and an `adjust`
// with only a destination is a positive — neither can drive a location down.
export function aggregateDeductions(movements) {
  const out = {}
  for (const m of Array.isArray(movements) ? movements : []) {
    const loc = m?.from_location_id
    const qty = Number(m?.quantity) || 0
    if (!loc || !m?.part_id || qty <= 0) continue
    const key = `${m.part_id}|${loc}`
    out[key] = (out[key] || 0) + qty
  }
  return out
}

// Which (part, location) pairs would a batch drive below zero?
// Returns [{ partId, locationId, partName, locationName, current, delta, after }].
export async function checkNegativeStock(movements) {
  const deductions = new Map(Object.entries(aggregateDeductions(movements)))
  if (deductions.size === 0) return []

  const partIds = [...new Set([...deductions.keys()].map(k => k.split('|')[0]))]
  const locIds = [...new Set([...deductions.keys()].map(k => k.split('|')[1]))]

  const { data, error } = await db
    .from('inventory_stock')
    .select('part_id, location_id, quantity, parts_catalog(name), inventory_locations(name)')
    .in('part_id', partIds)
    .in('location_id', locIds)
  if (error) throw error

  const onHand = new Map()
  const names = new Map()
  for (const r of data || []) {
    const key = `${r.part_id}|${r.location_id}`
    onHand.set(key, Number(r.quantity) || 0)
    names.set(key, {
      partName: r.parts_catalog?.name || r.part_id,
      locationName: r.inventory_locations?.name || 'location',
    })
  }

  const out = []
  for (const [key, delta] of deductions) {
    // A pair with no stock row at all reads as 0 on hand — still negative.
    const current = onHand.get(key) || 0
    const after = current - delta
    if (after >= 0) continue
    const [partId, locationId] = key.split('|')
    const n = names.get(key) || {}
    out.push({
      partId, locationId, delta, current, after,
      partName: n.partName || partId,
      locationName: n.locationName || 'location',
    })
  }
  return out
}

// Pre-flight + window.confirm. Returns true to proceed, false to abort.
// Lives here rather than in each sheet so the eight call sites that commit
// movements share one message instead of hand-rolling their own.
export async function confirmNegativeStock(movements) {
  let bad = []
  try {
    bad = await checkNegativeStock(movements)
  } catch (e) {
    // A failed pre-flight must never block a legitimate movement — the check
    // is advisory, so fall through and let the commit proceed.
    console.warn('Negative-stock pre-flight failed:', e)
    return true
  }
  if (bad.length === 0) return true

  const MAX = 8
  const lines = bad.slice(0, MAX).map(b =>
    `• ${b.partName} at ${b.locationName}: ${b.current} on hand − ${b.delta} = ${b.after}`)
  if (bad.length > MAX) lines.push(`…and ${bad.length - MAX} more`)

  return window.confirm(
    `This takes more than ${bad.length === 1 ? 'that location holds' : 'those locations hold'}:\n\n` +
    lines.join('\n') +
    `\n\nStock will go negative, which usually means the count is wrong or the ` +
    `material is in a different bin. Continue anyway?`
  )
}

// Batch insert of inventory movements.
//
// Default (`chunk: false`) — EXACT legacy behavior: validate every row up
// front (throw on the first bad one, before any network round trip), then
// one atomic insert. All-or-nothing; returns the inserted rows' ids.
//
// `chunk: true` — the chunked-insert-with-single-row-fallback loop that
// used to be copy-pasted at the call sites (BulkMoveSheet /
// InventoryImportSheet) for large imports. Inserts `chunkSize` rows at a
// time; when a chunk fails (validation OR insert), each of its rows is
// retried individually so one bad row can't sink its neighbors. Never
// throws for row-level failures — returns `{ inserted, errors }` where
// errors is [{ movement, message }]. NOT atomic: earlier chunks stay
// written if a later one fails (movements are append-only — callers that
// need all-or-nothing must use the default mode). `onProgress({ done,
// total, inserted, errors })` fires after each chunk for progress UIs.
export async function recordMovementsBatch(movements, { chunk = false, chunkSize = 100, onProgress } = {}) {
  if (!Array.isArray(movements) || movements.length === 0) {
    return chunk ? { inserted: [], errors: [] } : []
  }

  // Validate a row. Throwing here rather than after the round trip avoids
  // wasting a network insert that the DB would have rejected anyway.
  const validate = (m, i) => {
    if (!m.created_by) throw new Error(`row ${i}: created_by required`)
    if (!m.part_id) throw new Error(`row ${i}: part_id required`)
    if (!m.quantity || Number(m.quantity) <= 0) throw new Error(`row ${i}: quantity must be > 0`)
    try {
      validateMovement(m)
    } catch (e) {
      throw new Error(`row ${i}: ${e.message}`)
    }
  }

  const toPayload = m => ({
    movement_type: m.movement_type,
    part_id: m.part_id,
    quantity: Number(m.quantity),
    unit: m.unit || null,
    from_location_id: m.from_location_id || null,
    to_location_id: m.to_location_id || null,
    vendor_invoice: m.vendor_invoice || null,
    unit_cost: m.unit_cost == null || m.unit_cost === '' ? null : Number(m.unit_cost),
    notes: m.notes || null,
    task_id: m.task_id || null,
    submission_id: m.submission_id || null,
    // Cost-center tag + crew attribution. The Sonar / fiber-jobs importers
    // stamp these on each row (for Sage per-phase rollups + "by consumer"
    // reporting); without forwarding them here they'd silently write NULL.
    phase_id: m.phase_id || null,
    consumed_by_user_id: m.consumed_by_user_id || null,
    // Real work date (job completion) for imported rows. Non-import callers
    // omit it → NULL → reports/Sage COALESCE(occurred_at, created_at).
    occurred_at: m.occurred_at || null,
    // Why stock arrived — receive rows only (Receive PO sets purchase /
    // field_return; the DB trigger defaults a bare receive to purchase and
    // blanks it on every other type). See RECEIPT_KINDS.
    receipt_kind: m.receipt_kind || null,
    // Sonar Account | ID — both Sonar importers stamp it so Reports can
    // join the asset + fiber-jobs families per account.
    sonar_account_id: m.sonar_account_id || null,
    // Per-unit asset tag / serial (Sonar asset importer). Same column the
    // approve_submission RPC fills for infra passdown tags; nullable and
    // outside the immutable guard.
    line_note: m.line_note || null,
    // Region→Region reclass provenance (buildReclassPayload). Nullable,
    // outside the immutable guard.
    reclass_of: m.reclass_of || null,
    created_by: m.created_by,
  })

  if (!chunk) {
    movements.forEach(validate)
    const { data, error } = await db.from('inventory_movements').insert(movements.map(toPayload)).select('id')
    if (error) throw error
    return data || []
  }

  const insertRows = async rows => {
    const { data, error } = await db.from('inventory_movements').insert(rows.map(toPayload)).select('id')
    if (error) throw error
    return data || []
  }

  const inserted = []
  const errors = []
  for (let i = 0; i < movements.length; i += chunkSize) {
    const slice = movements.slice(i, i + chunkSize)
    try {
      slice.forEach(validate)
      inserted.push(...await insertRows(slice))
    } catch {
      // Chunk failed — isolate the bad row(s) by retrying one at a time.
      // Real overall index in the message so the manager can find the row.
      for (let j = 0; j < slice.length; j++) {
        const m = slice[j]
        try {
          validate(m, i + j)
          inserted.push(...await insertRows([m]))
        } catch (rowErr) {
          errors.push({ movement: m, message: rowErr.message })
        }
      }
    }
    onProgress?.({
      done: Math.min(i + slice.length, movements.length),
      total: movements.length,
      inserted: inserted.length,
      errors,
    })
  }
  return { inserted, errors }
}

// ─── CREW SELF-SERVICE ──────────────────────────────────────────────────────

// Resolve the caller's effective pull location — the place inventory
// auto-deducts from on submission approval, and the destination for
// Load / source for Return.
//
// Resolution order:
//   1. users.default_pull_location_id  — explicit shared-trailer assignment
//   2. The user's personal truck       — legacy default (auto-created)
//
// Returns the inventory_locations row plus a synthesized `_isShared` bool
// so the UI can adapt copy ("What's on your truck" vs "What's at Grady's
// Trailer · shared"). Returns null if the caller has neither.
export async function getMyTruck() {
  const { data: { session } } = await db.auth.getSession()
  if (!session?.user?.id) return null
  const userId = session.user.id

  // Step 1: explicit pull-location assignment
  const { data: userRow, error: userErr } = await db
    .from('users')
    .select('default_pull_location_id')
    .eq('id', userId)
    .maybeSingle()
  if (userErr) throw userErr

  if (userRow?.default_pull_location_id) {
    const { data: loc, error: locErr } = await db
      .from('inventory_locations')
      .select('*')
      .eq('id', userRow.default_pull_location_id)
      .maybeSingle()
    if (locErr) throw locErr
    if (loc) return { ...loc, _isShared: loc.assigned_to !== userId }
  }

  // Step 2: fall back to personal truck
  const { data, error } = await db
    .from('inventory_locations')
    .select('*')
    .eq('assigned_to', userId)
    .eq('type', 'truck')
    .eq('is_active', true)
    .order('created_at', { ascending: true })
    .limit(1)
    .maybeSingle()
  if (error) throw error
  if (!data) return null
  return { ...data, _isShared: false }
}

// Bulk-assign N users to a shared pull location. Atomic per-user:
// transfers personal-truck stock to the new location, sets the assignment,
// deactivates the personal truck. Returns { assigned, skipped, transfers }.
// Used by AdminUsersView's bulk-assign action.
export async function bulkAssignPullLocation({ userIds, locationId }) {
  const { data, error } = await db.rpc('bulk_assign_pull_location', {
    p_user_ids: userIds,
    p_location_id: locationId,
  })
  if (error) throw error
  return data
}

// ─── Group location membership ────────────────────────────────────────
// A group location's "members" are the users whose default_pull_location_id
// points at it (so getMyTruck resolves the group as their My-Stock). Adding
// a member reuses bulkAssignPullLocation (consolidates their personal-truck
// stock into the group + retires that truck — shared-truck semantics).

// Members of one group location.
export async function getGroupMembers(locationId) {
  if (!locationId) return []
  const { data, error } = await db
    .from('users')
    .select('id, name, initials, crew_type, is_active')
    .eq('default_pull_location_id', locationId)
    .order('name')
  if (error) throw error
  return data || []
}

// Member counts for many locations at once → Map<location_id, count>.
// Used for the group-row badge in the Locations admin.
export async function getMemberCountsByLocation(locationIds) {
  const ids = (locationIds || []).filter(Boolean)
  if (ids.length === 0) return new Map()
  const { data, error } = await db
    .from('users')
    .select('default_pull_location_id')
    .in('default_pull_location_id', ids)
  if (error) throw error
  const m = new Map()
  for (const r of data || []) {
    m.set(r.default_pull_location_id, (m.get(r.default_pull_location_id) || 0) + 1)
  }
  return m
}

// Remove a user from a group: clear the pointer and make sure they still
// have a personal truck to fall back to (getMyTruck step 2). Stock stays in
// the group — removing someone doesn't extract their share from the pool.
export async function removeUserFromGroup(userId) {
  if (!userId) throw new Error('userId required')
  const { error: uErr } = await db
    .from('users')
    .update({ default_pull_location_id: null })
    .eq('id', userId)
  if (uErr) throw uErr

  const { data: existing, error: tErr } = await db
    .from('inventory_locations')
    .select('id')
    .eq('assigned_to', userId)
    .eq('type', 'truck')
    .eq('is_active', true)
    .limit(1)
  if (tErr) throw tErr
  if (!existing || existing.length === 0) {
    const { data: u } = await db.from('users').select('name').eq('id', userId).maybeSingle()
    const first = (u?.name || 'Crew').split(' ')[0]
    await createLocation({ name: `${first}'s truck`, type: 'truck', assigned_to: userId })
  }
}

// Build + download an audit-format CSV scoped to one location. Same row
// shape as InventoryAuditTab's cross-location export so the resulting
// file imports cleanly into the existing Reconcile sheet flow.
// Triggered from the LocationDetailPanel's Export CSV button.
export async function exportLocationStockCSV(location) {
  // Match the headers/format from InventoryAuditTab.buildAuditCsv
  const HEADERS = [
    'SKU', 'Sage ID', 'Name', 'Category', 'Department', 'Material Group', 'Unit',
    'Location', 'Bin', 'Expected Qty', 'Actual Qty', 'Variance',
    'Last Movement', 'Notes',
  ]
  const csvField = v => {
    if (v == null) return ''
    const s = String(v)
    if (s.includes(',') || s.includes('"') || s.includes('\n')) {
      return '"' + s.replace(/"/g, '""') + '"'
    }
    return s
  }

  const isWarehouse = location.type === 'warehouse'
  const isBin = location.type === 'bin'

  // For a warehouse export, expand the scope to include the warehouse
  // itself (unbinned stock) AND every bin under it. Without this, binned
  // stock — which lives at location_id = bin_id, not warehouse_id — is
  // silently excluded from the CSV and the Bin column comes out empty.
  let bins = []
  if (isWarehouse) {
    bins = await getBinsForWarehouse(location.id)
  }
  const locationIds = isWarehouse
    ? [location.id, ...bins.map(b => b.id)]
    : [location.id]

  // Lookup for per-row Bin column labeling. For a warehouse export each
  // row's location_id will be either the warehouse (unbinned) or one of
  // its bins; we need both in the map.
  const locById = new Map()
  locById.set(location.id, location)
  for (const b of bins) locById.set(b.id, b)

  // Get stock at all scope-relevant locations. inventory_stock.last_movement_at
  // already tracks the last touch per (part, location) — use it directly
  // instead of a separate movements round trip. Paged: a warehouse-tree
  // scope can exceed the 1,000-row PostgREST cap.
  const stock = await fetchAllRows(() => db
    .from('inventory_stock')
    .select('location_id, part_id, quantity, last_movement_at, parts_catalog (id, name, sage_id, category, department, material_group, unit)')
    .in('location_id', locationIds)
    .order('part_id').order('location_id'))

  // Resolve parent warehouse name for a bin-only export so the Location
  // column reads as the warehouse, not "Aisle 3 B-2".
  let parentName = ''
  if (isBin && location.parent_location_id) {
    const { data: parent } = await db
      .from('inventory_locations')
      .select('name')
      .eq('id', location.parent_location_id)
      .maybeSingle()
    parentName = parent?.name || ''
  }

  // The warehouse name for this export: itself when exporting a warehouse,
  // the parent when exporting a single bin. For non-warehouse/non-bin
  // locations (truck, job_site), it's just the location's own name.
  const warehouseName = isWarehouse ? location.name
                     : isBin        ? parentName
                     : location.name

  // Sort: warehouse-level (unbinned) first, then bins alphabetically;
  // within each group, parts alphabetically. Makes the printed sheet
  // walkable for the person doing the physical audit.
  const sortedStock = (stock || []).slice().sort((a, b) => {
    const al = locById.get(a.location_id)
    const bl = locById.get(b.location_id)
    const aBin = al?.type === 'bin' ? al.name : ''
    const bBin = bl?.type === 'bin' ? bl.name : ''
    if (aBin !== bBin) return aBin.localeCompare(bBin)
    const aName = (a.parts_catalog?.name) || a.part_id || ''
    const bName = (b.parts_catalog?.name) || b.part_id || ''
    return aName.localeCompare(bName)
  })

  const lines = [HEADERS.map(csvField).join(',')]
  sortedStock.forEach((r, idx) => {
    const rowNum = idx + 2  // 1-based + header row
    const pc = r.parts_catalog || {}
    const rowLoc = locById.get(r.location_id)
    // Bin column: bin name if this row's location is a bin; for a
    // bin-only export, every row IS a bin row, so always show its name.
    const rowBinName = rowLoc?.type === 'bin'
      ? rowLoc.name
      : (isBin ? location.name : '')
    const fields = [
      pc.id || r.part_id,
      pc.sage_id || '',
      pc.name || '',
      pc.category || '',
      pc.department || '',
      pc.material_group || '',
      pc.unit || 'ea',
      warehouseName,
      rowBinName,
      Number(r.quantity) || 0,
      '',                          // Actual qty — blank for the counter to fill in
      `=K${rowNum}-J${rowNum}`,    // Variance formula (Excel/Sheets — Actual minus Expected)
      r.last_movement_at ? new Date(r.last_movement_at).toISOString().slice(0, 10) : '',
      '',                          // Notes — blank
    ]
    lines.push(fields.map(csvField).join(','))
  })

  const csv = lines.join('\n')
  const safeName = (location.name || 'location').replace(/[^a-z0-9-_]+/gi, '-').toLowerCase()
  const stamp = isoLocalDate()
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = `fiberlog-audit-${safeName}-${stamp}.csv`
  a.click()
  URL.revokeObjectURL(url)
  return sortedStock.length
}

// Fetch caller's truck + stock at it in one round trip. Stock rows have
// the parts_catalog joined. Returns { truck, stock: [...] } — truck is
// null if the caller has none, in which case stock is [].
export async function getMyTruckStock() {
  const truck = await getMyTruck()
  if (!truck) return { truck: null, stock: [] }
  const stock = await getStockByLocation(truck.id)
  return { truck, stock }
}

// Return the calling user's operation-permission rows. Empty array = the
// caller can do every crew operation (default-allow). Each row in the
// result is `{ operation, allowed, reason, updated_at }`; rows with
// allowed=false are denials the UI should honor. Authoritative check
// is server-side in record_crew_movement; this is just so the UI can
// hide buttons it shouldn't show.
export async function getMyCrewPermissions() {
  const { data: { session } } = await db.auth.getSession()
  if (!session?.user?.id) return []
  const { data, error } = await db
    .from('crew_operation_permissions')
    .select('operation, allowed, reason, updated_at')
    .eq('user_id', session.user.id)
  if (error) throw error
  return data || []
}

// Record a movement on behalf of the calling crew member via the
// public.record_crew_movement RPC. Operation is one of:
//   'load'     warehouse/bucket → my truck   (other = source)
//   'return'   my truck → warehouse          (other = destination)
//   'issue'    my truck → install            (no other)
//   'scrap'    my truck → scrapped           (no other)
//   'transfer' my truck → another crew truck (other = destination)
// The RPC enforces auth, validates the operation, and inserts the
// movement; the existing inventory_stock trigger handles stock math.
export async function recordCrewMovement({
  operation, partId, quantity, otherLocationId,
  unit, notes, vendorInvoice, unitCost, taskId,
  // Load-only: optional destination override. When null/undefined the
  // RPC defaults to the caller's own truck (today's behavior). When set
  // to a non-truck location, the RPC verifies the caller has a row in
  // crew_load_destinations for it (owner bypasses).
  destinationLocationId,
} = {}) {
  if (!operation) throw new Error('operation required')
  if (!partId) throw new Error('partId required')
  if (!quantity || Number(quantity) <= 0) throw new Error('quantity must be > 0')

  const { data, error } = await db.rpc('record_crew_movement', {
    p_operation: operation,
    p_part_id: partId,
    p_quantity: Number(quantity),
    p_other_location_id: otherLocationId || null,
    p_unit: unit || null,
    p_notes: notes || null,
    p_vendor_invoice: vendorInvoice || null,
    p_unit_cost: unitCost == null || unitCost === '' ? null : Number(unitCost),
    p_task_id: taskId || null,
    p_destination_location_id: destinationLocationId || null,
  })
  if (error) throw error
  return data
}

// Allowed-destination helpers (per-user crew_load_destinations table).
// The crew picker uses getMyAllowedLoadDestinations; the Users admin
// uses get/setCrewLoadDestinations.

// Returns the caller's allowed Load destinations: own truck (always)
// plus whitelist entries. Shape:
//   [{ id, name, type, parentName, isOwnTruck }]
// Own truck is always the first entry. Empty whitelist → length 1.
export async function getMyAllowedLoadDestinations() {
  const { data: { session } } = await db.auth.getSession()
  if (!session?.user?.id) return []
  const userId = session.user.id

  // Resolve the caller's "home" load target via getMyTruck — that honors
  // users.default_pull_location_id, so a member of a shared group location
  // gets the group as their primary destination (not just a personal truck).
  // Plus the whitelist row IDs and all active locations (for name/parent
  // resolution). Flat queries — cheaper/more robust than an embedded join.
  const [home, wlRes, locsRes] = await Promise.all([
    getMyTruck(),
    db.from('crew_load_destinations')
      .select('location_id')
      .eq('user_id', userId),
    db.from('inventory_locations')
      .select('id, name, type, parent_location_id, is_active')
      .eq('is_active', true),
  ])
  if (wlRes.error) throw wlRes.error
  if (locsRes.error) throw locsRes.error

  const locById = new Map((locsRes.data || []).map(l => [l.id, l]))
  const parentNameById = new Map(
    (locsRes.data || []).filter(l => l.type === 'warehouse').map(l => [l.id, l.name])
  )

  const out = []
  if (home) {
    out.push({
      id: home.id, name: home.name, type: home.type,
      parentName: null, isOwnTruck: true,
    })
  }
  for (const row of wlRes.data || []) {
    if (home && row.location_id === home.id) continue  // de-dup
    const loc = locById.get(row.location_id)
    if (!loc) continue  // inactive or deleted; skip
    out.push({
      id: loc.id, name: loc.name, type: loc.type,
      parentName: loc.type === 'bin' ? parentNameById.get(loc.parent_location_id) || null : null,
      isOwnTruck: false,
    })
  }
  return out
}

// Owner / staff: returns a user's whitelist with location details.
export async function getCrewLoadDestinations(userId) {
  if (!userId) return []
  const { data, error } = await db
    .from('crew_load_destinations')
    .select('location_id')
    .eq('user_id', userId)
  if (error) throw error
  const ids = (data || []).map(r => r.location_id)
  if (ids.length === 0) return []
  const { data: locs } = await db
    .from('inventory_locations')
    .select('id, name, type, parent_location_id, is_active, assigned_to')
    .in('id', ids)
  return locs || []
}

// Owner-only (RLS enforced server-side). Replaces a user's whitelist
// atomically: delete all existing rows, insert the new set. Pass an
// empty array to clear the whitelist (revert to truck-only).
export async function setCrewLoadDestinations(userId, locationIds, { grantedBy = null, notes = null } = {}) {
  if (!userId) throw new Error('userId required')
  const ids = Array.from(new Set((locationIds || []).filter(Boolean)))

  // Atomic replace: delete existing, then insert (best-effort — Postgres
  // can't transact two REST calls, but the second failing leaves the user
  // with no rows which matches today's "truck-only" default. Reasonable
  // failure mode.)
  const del = await db.from('crew_load_destinations').delete().eq('user_id', userId)
  if (del.error) throw del.error
  if (ids.length === 0) return 0

  const rows = ids.map(location_id => ({
    user_id: userId, location_id,
    granted_by: grantedBy, notes,
  }))
  const ins = await db.from('crew_load_destinations').insert(rows)
  if (ins.error) throw ins.error
  return ids.length
}

// ─── PARTS CATALOG ──────────────────────────────────────────────────────────

export async function getPartsCatalogIndex() {
  // Paged (#44): this index feeds the CSV importer's SKU matching — a
  // silently truncated read would mint duplicate drafts for existing SKUs.
  const data = await fetchAllRows(() => db
    .from('parts_catalog')
    .select('id, name, unit, category, material_group, is_active')
    .order('id'))
  const byId = new Map()
  const byName = new Map()
  for (const p of data || []) {
    byId.set(p.id, p)
    if (p.name) byName.set(p.name.trim().toLowerCase(), p)
  }
  return { byId, byName, all: data || [] }
}

// Get all parts with full metadata. Filtering and search happen in the UI.
// Paged: the catalog (~890 rows incl. drafts, July 2026) is close to
// PostgREST's 1000-row response cap, and an unpaged read would silently drop
// the alphabetical tail — the Parts tab and the catalog export would both
// ship incomplete without anything looking wrong. `(name, id)` order gives
// fetchAllRows the unique tiebreaker its contract requires.
export async function getAllParts() {
  return fetchAllRows(() => db
    .from('parts_catalog')
    .select('*')
    .order('name', { ascending: true })
    .order('id', { ascending: true }))
}

// Build a category string in the same `Department / Material Group` pattern
// that's already used in parts_catalog.
function buildCategory(department, materialGroup) {
  const d = (department || '').trim()
  const m = (materialGroup || '').trim()
  if (d && m) return `${d} / ${m}`
  if (d) return d
  if (m) return m
  return 'Uncategorized'
}

// Update a part's editable metadata. Auto-rebuilds `category` whenever
// department or material_group changes.
export async function updatePart(id, updates) {
  let category
  if ('department' in updates || 'material_group' in updates) {
    const { data: cur, error: fetchErr } = await db
      .from('parts_catalog')
      .select('department, material_group')
      .eq('id', id)
      .single()
    if (fetchErr) throw fetchErr
    const dept = 'department' in updates ? updates.department : cur.department
    const matgrp = 'material_group' in updates ? updates.material_group : cur.material_group
    category = buildCategory(dept, matgrp)
  }

  const payload = { ...updates }
  if (category !== undefined) payload.category = category

  const { data, error } = await db
    .from('parts_catalog')
    .update(payload)
    .eq('id', id)
    .select('*')
    .single()
  if (error) throw error
  return data
}

// Bulk-update many parts with the SAME partial update. Handles category
// recomputation correctly:
//   - If both department and material_group are set in updates, every row
//     gets the same category (single bulk UPDATE).
//   - If only one is set, we fetch each row's current sibling value so
//     each part gets its own correct category (per-row UPDATE).
//   - If neither, single bulk UPDATE with payload as-is.
//
// Returns { updated, errors } where errors is per-row { id, message }.
export async function updatePartsBatch(ids, updates) {
  if (!Array.isArray(ids) || ids.length === 0) return { updated: [], errors: [] }

  const hasDept = 'department' in updates
  const hasMatGrp = 'material_group' in updates

  // Path 1: both dept + matgrp present, OR neither present → single bulk UPDATE
  if ((hasDept && hasMatGrp) || (!hasDept && !hasMatGrp)) {
    const payload = { ...updates }
    if (hasDept && hasMatGrp) {
      payload.category = buildCategory(updates.department, updates.material_group)
    }
    const { data, error } = await db
      .from('parts_catalog')
      .update(payload)
      .in('id', ids)
      .select('id')
    if (error) throw error
    return { updated: data || [], errors: [] }
  }

  // Path 2: only one of dept/matgrp — need per-row category recompute
  const { data: current, error: fetchErr } = await db
    .from('parts_catalog')
    .select('id, department, material_group')
    .in('id', ids)
  if (fetchErr) throw fetchErr

  const updated = []
  const errors = []
  for (const row of current || []) {
    const dept   = hasDept   ? updates.department    : row.department
    const matgrp = hasMatGrp ? updates.material_group : row.material_group
    const payload = { ...updates, category: buildCategory(dept, matgrp) }
    const { data, error } = await db
      .from('parts_catalog')
      .update(payload)
      .eq('id', row.id)
      .select('id')
      .maybeSingle()
    if (error) errors.push({ id: row.id, message: error.message })
    else if (data) updated.push(data)
  }
  return { updated, errors }
}

// Insert a single part. Used by the Receive PO flow when the manager
// types a part the catalog hasn't seen before. Defaults to is_active=true
// since this is a real-world receive (the part exists, you're holding it).
// `category` is recomputed from department + material_group so it stays
// consistent with the rest of the catalog.
//
// `created_via` is the provenance stamp: { source, detail?, by? } stored in
// attributes.created_via so a draft sitting in the Parts tab months later
// still says which flow minted it and who was driving. created_at (DB
// default) covers the when.
export async function createPart({ id, name, unit, department, material_group, barcode, sage_id, refurb_of = null, is_depreciated = false, is_active = true, created_via = null, attributes = null }) {
  if (!id || !String(id).trim()) throw new Error('Part SKU is required')
  if (!name || !String(name).trim()) throw new Error('Part name is required')
  const cleanId = String(id).trim()
  const cleanName = String(name).trim()
  const dept = department && String(department).trim() ? String(department).trim() : null
  const matGrp = material_group && String(material_group).trim() ? String(material_group).trim() : null

  const payload = {
    id: cleanId,
    name: cleanName,
    unit: unit && String(unit).trim() ? String(unit).trim() : 'ea',
    department: dept,
    material_group: matGrp,
    category: buildCategory(dept, matGrp),
    barcode: barcode && String(barcode).trim() ? String(barcode).trim() : null,
    // Sage Intacct Item ID — an extra cross-reference, never a substitute for the SKU.
    sage_id: sage_id && String(sage_id).trim() ? String(sage_id).trim().toUpperCase() : null,
    refurb_of: refurb_of || null,
    // No-value flag (backlog #37) — recovered/used gear the Sage export
    // marks [no-value] so accounting doesn't book it as new inventory value.
    is_depreciated: !!is_depreciated,
    is_active,
  }
  // Owner-defined attribute values answered on the create form, plus the
  // system creation stamp. Both live in the same bag, so build it once here
  // rather than letting a caller overwrite one with the other.
  if (created_via || (attributes && Object.keys(attributes).length > 0)) {
    payload.attributes = { ...(attributes || {}) }
    if (created_via) payload.attributes.created_via = created_via
  }

  const { data, error } = await db
    .from('parts_catalog')
    .insert(payload)
    .select()
  if (error) throw error
  return Array.isArray(data) && data.length > 0 ? data[0] : null
}

// Hard-delete a DRAFT part created by mistake. Guards:
//   - only drafts (is_active=false) — the .eq below makes the delete a no-op
//     for active parts even if the UI check is bypassed;
//   - any FK reference (movements, stock, log entries, assemblies, …) blocks
//     the delete at the DB level (23503) — that's the "it has history, retire
//     it instead" case, surfaced as a friendly error.
export async function deleteDraftPart(partId) {
  if (!partId) throw new Error('Part SKU is required')
  // assembly_parts is the ONE referencing table with ON DELETE CASCADE —
  // deleting the part would silently strip it out of assembly kits instead
  // of blocking. Pre-check and refuse so no kit is quietly edited.
  const { data: asmRows, error: asmErr } = await db
    .from('assembly_parts')
    .select('assembly_id')
    .eq('part_id', partId)
    .limit(1)
  if (asmErr) throw asmErr
  if (asmRows && asmRows.length > 0) {
    throw new Error('This draft is used in an assembly kit — remove it from the assembly first, then delete.')
  }
  const { data, error } = await db
    .from('parts_catalog')
    .delete()
    .eq('id', partId)
    .eq('is_active', false)
    .select('id')
  if (error) {
    if (error.code === '23503') {
      throw new Error('This draft has history (movements, stock, or log entries reference it) — it can\'t be deleted. Leave it as a draft or activate and retire it.')
    }
    throw error
  }
  if (!Array.isArray(data) || data.length === 0) {
    throw new Error('Nothing deleted — the part is active (only drafts can be deleted) or already gone.')
  }
  return data[0]
}

// Stamp provenance onto an already-created part (e.g. the draft that
// approve_intake_request materializes server-side — the RPC writes the new
// part_id back onto the request, and the queue stamps it right after).
// Read-merge-write is fine here: the part is seconds old and nothing else
// writes attributes concurrently.
export async function stampPartCreatedVia(partId, created_via) {
  if (!partId || !created_via) return
  const { data, error } = await db
    .from('parts_catalog')
    .select('attributes')
    .eq('id', partId)
    .maybeSingle()
  if (error) throw error
  if (!data) return
  const attrs = { ...(data.attributes || {}) }
  if (attrs.created_via) return  // never overwrite an existing stamp
  attrs.created_via = created_via
  const { error: upErr } = await db
    .from('parts_catalog')
    .update({ attributes: attrs })
    .eq('id', partId)
  if (upErr) throw upErr
}

// Bulk-create draft parts during a CSV import. Each draft gets is_active=false
// so it's marked as needing review.
//
// Strategy: row-by-row inserts so we get per-SKU success/failure visibility.
// Slower than a single batch but completely deterministic — no silent
// "empty success" cases possible.
//
// Returns { created, errors } where errors is an array of { id, message }
// per failed row.
export async function createDraftParts(drafts, { created_via = null } = {}) {
  console.log('[createDraftParts] called with', drafts.length, 'drafts')

  if (!Array.isArray(drafts) || drafts.length === 0) {
    return { created: [], errors: [] }
  }

  const created = []
  const errors = []

  for (const d of drafts) {
    const row = {
      id: d.id,
      name: d.name && d.name.trim() ? d.name.trim() : d.id,
      unit: d.unit && d.unit.trim() ? d.unit.trim() : 'ea',
      is_active: false,
      barcode: d.barcode || null,
      department: d.department || null,
      item_type: d.item_type || null,
      material_group: d.material_group || null,
      category: buildCategory(d.department, d.material_group),
      sage_id: d.sage_id || null,
    }
    if (created_via) row.attributes = { created_via }
    const { data, error } = await db
      .from('parts_catalog')
      .insert(row)
      .select('id')
      .maybeSingle()
    if (error) {
      console.warn('[createDraftParts] failed for', d.id, error.message)
      errors.push({ id: d.id, message: error.message })
    } else if (data) {
      created.push(data)
    } else {
      console.warn('[createDraftParts] empty result for', d.id)
      errors.push({ id: d.id, message: 'Insert returned no row (possible RLS/visibility issue)' })
    }
  }

  console.log('[createDraftParts] completed:', created.length, 'created,', errors.length, 'errors')
  return { created, errors }
}

export async function searchInventoryParts(query) {
  if (!query || query.length < 2) return []
  return searchPartsCatalog(query, {
    cols: 'id, name, nickname, unit, category, material_group, is_active',
    limit: 20,
  })
}

// ─── PART ATTRIBUTE DEFINITIONS ──────────────────────────────────────────────
// The owner-defined registry behind parts_catalog.attributes. The pure rules
// (scoping, coercion, validation, merging) live in lib/partAttributes.js —
// this is only the data access. See migration 20260910120000.

// Ordered for display. Callers that render forms filter to is_active
// themselves via defsForPart(); the admin view wants the retired ones too.
export async function getPartAttributeDefs() {
  const { data, error } = await db
    .from('part_attribute_defs')
    .select('*')
    .order('sort_order', { ascending: true })
    .order('label', { ascending: true })
  if (error) throw error
  return data || []
}

export async function createPartAttributeDef(def, userId = null) {
  const payload = {
    key: def.key,
    label: def.label,
    input_type: def.input_type || 'text',
    options: def.input_type === 'select' ? (def.options || []) : [],
    required: !!def.required,
    applies_to_departments: def.applies_to_departments || [],
    help_text: def.help_text || null,
    show_on_label: !!def.show_on_label,
    sort_order: Number.isFinite(def.sort_order) ? def.sort_order : 0,
    is_active: def.is_active !== false,
    updated_by: userId,
  }
  const { data, error } = await db
    .from('part_attribute_defs')
    .insert(payload)
    .select('*')
    .single()
  if (error) throw error
  return data
}

// `key` is rejected by trg_pad_key_immutable, so it is never sent — stored
// values on every part are keyed by it.
export async function updatePartAttributeDef(id, updates, userId = null) {
  const payload = { ...updates, updated_by: userId }
  delete payload.key
  delete payload.id
  if (payload.input_type && payload.input_type !== 'select') payload.options = []
  const { data, error } = await db
    .from('part_attribute_defs')
    .update(payload)
    .eq('id', id)
    .select('*')
    .single()
  if (error) throw error
  return data
}

export async function deletePartAttributeDef(id) {
  const { error } = await db.from('part_attribute_defs').delete().eq('id', id)
  if (error) throw error
}

// How many parts already carry a value for this key — shown before a delete
// so the owner knows what they're about to orphan.
//
// Counted client-side rather than with a PostgREST `attributes->>key` filter:
// this runs once, on an admin confirm dialog, and a two-column read of the
// catalog is cheap enough that it isn't worth depending on JSON-path filter
// syntax nothing else in the app exercises. An explicit `false` counts — it's
// an answer, so deleting the definition would still lose it.
export async function countPartsWithAttribute(key) {
  const rows = await fetchAllRows(() => db
    .from('parts_catalog')
    .select('id, attributes')
    .order('id'))
  let n = 0
  for (const r of rows || []) {
    const v = r.attributes && typeof r.attributes === 'object' ? r.attributes[key] : undefined
    if (v === undefined || v === null) continue
    if (typeof v === 'string' && v.trim() === '') continue
    n++
  }
  return n
}

// part_id → attributes bag, for callers holding only SKUs. The label sheet is
// opened from four places and most of them pass a narrow {id, name, unit}
// shape, so "print on SKU label" would otherwise work only from the Parts tab.
export async function getPartAttributesByIds(ids) {
  const out = new Map()
  const unique = [...new Set((ids || []).filter(Boolean))]
  if (unique.length === 0) return out
  // Chunked: a big location's label run can exceed a comfortable URL length.
  const CHUNK = 100
  for (let i = 0; i < unique.length; i += CHUNK) {
    const { data, error } = await db
      .from('parts_catalog')
      .select('id, attributes, department')
      .in('id', unique.slice(i, i + CHUNK))
    if (error) throw error
    for (const r of data || []) {
      out.set(r.id, { attributes: r.attributes || {}, department: r.department || null })
    }
  }
  return out
}

// Set (or clear) one attribute across many parts in a single atomic JSONB
// merge per row — a read-modify-write in JS would lose a concurrent
// created_via stamp. `value` is already coerced by coerceAttrValue().
export async function setPartAttributeBulk(partIds, key, value, { clear = false } = {}) {
  if (!Array.isArray(partIds) || partIds.length === 0) return 0
  const { data, error } = await db.rpc('set_part_attribute', {
    p_part_ids: partIds,
    p_key: key,
    p_value: clear ? null : value,
    p_clear: clear,
  })
  if (error) throw error
  return data || 0
}

// Drop one attribute's stored values from every part. Used when an attribute
// definition is deleted and the owner opts to take the values with it.
export async function purgePartAttribute(key) {
  const { data, error } = await db.rpc('purge_part_attribute', { p_key: key })
  if (error) throw error
  return data || 0
}

// ─── AUDIT ─────────────────────────────────────────────────────────────────────

// Pull stock data for an audit/cycle-count export. Returns one row per
// (location, part) combination that matches the filters, sorted in
// walk-order (location → bin → part name).
//
// Filters:
//   - locationIds: null (= all) OR array of specific location ids to include
//   - partStatus: 'active' | 'draft' | 'all' (default 'active')
//   - stockLevel: 'with' | 'zero_negative' | 'all' (default 'with')
//   - department: optional exact match
//   - materialGroup: optional exact match
//   - staleDays: optional — only rows whose last_movement_at is older than N days
export async function getStockForAudit({
  locationIds = null,
  partStatus = 'active',
  stockLevel = 'with',
  department = null,
  materialGroup = null,
  staleDays = null,
} = {}) {
  // Builder factory: fetchAllRows needs a fresh builder per page, so the
  // filter chain is composed inside it. The old single-shot version had a
  // .limit(20000) "safety ceiling" — but PostgREST clamps any limit to its
  // server-side 1,000-row max, so a cross-warehouse audit was silently
  // truncated once the table crossed 1,000 rows. Paging fixes that; the
  // 20k ceiling survives as fetchAllRows' maxRows.
  const buildQuery = () => {
    let q = db
      .from('inventory_stock')
      .select(`
        quantity, last_movement_at, location_id, part_id,
        parts_catalog!inner(id, name, unit, sage_id, category, department, material_group, item_type, is_active),
        location:inventory_locations!inner(
          id, name, type, parent_location_id,
          assigned_user:users!inventory_locations_assigned_to_fkey(id, name)
        )
      `)

    if (Array.isArray(locationIds) && locationIds.length > 0) {
      q = q.in('location_id', locationIds)
    }

    if (partStatus === 'active') q = q.eq('parts_catalog.is_active', true)
    if (partStatus === 'draft')  q = q.eq('parts_catalog.is_active', false)

    if (department)    q = q.eq('parts_catalog.department', department)
    if (materialGroup) q = q.eq('parts_catalog.material_group', materialGroup)

    if (staleDays != null && Number(staleDays) > 0) {
      const cutoff = new Date()
      cutoff.setDate(cutoff.getDate() - Number(staleDays))
      q = q.lt('last_movement_at', cutoff.toISOString())
    }

    return q.order('location_id').order('part_id')
  }

  const data = await fetchAllRows(buildQuery, { maxRows: 20000 })

  // Stock-level filter happens client-side since it's a numeric comparison
  // on quantity (inventory_stock has rows with zero qty too).
  let rows = data
  if (stockLevel === 'with') {
    rows = rows.filter(r => Number(r.quantity) > 0)
  } else if (stockLevel === 'zero_negative') {
    rows = rows.filter(r => Number(r.quantity) <= 0)
  }

  return rows
}

// Distinct department + material_group values from the catalog. Used by
// the audit tab to populate filter dropdowns.
export async function getPartsCatalogTaxonomy() {
  // Paged (#44) — full-catalog read, 709 rows and growing.
  const data = await fetchAllRows(() => db
    .from('parts_catalog')
    .select('department, material_group')
    .order('id'))
  const depts = new Set()
  const matGroups = new Set()
  for (const p of data || []) {
    if (p.department) depts.add(p.department)
    if (p.material_group) matGroups.add(p.material_group)
  }
  return {
    departments: [...depts].sort(),
    materialGroups: [...matGroups].sort(),
  }
}

// ─── SONAR FIBER-JOBS REPORT ────────────────────────────────────────────
//
// Second Sonar report shape: "All fiber all jobs". Each row is a customer
// job (install / drop / fix) and the consumed materials are buried in
// free-text columns (box used, Drop type/length, Pushable fiber, etc.).
// One row → 0–N transfer movements, parsed via sonar_fiber_value_map.
//
// Parse modes for the mapping table:
//   • fixed_unit         — value present → 1 unit of mapped SKU
//   • length_from_text   — extract first number → qty in unit (typically ft)
//   • pair_with_column   — qty comes from another column in same row
//   • ignore             — skip silently (N/A, na, none, blank)
//   • manual             — surface as 'ask' in per-row preview; no SKU yet

export const FIBER_QTY_MODE_OPTIONS = [
  { id: 'fixed_unit',       label: 'Fixed 1 unit' },
  { id: 'length_from_text', label: 'Length from text (ft)' },
  { id: 'pair_with_column', label: 'Qty from paired column' },
  { id: 'ignore',           label: 'Ignore (no movement)' },
  { id: 'manual',           label: 'Ask per row (manual qty)' },
]

// Values that always mean "nothing was used" — never generate a movement.
const FIBER_NA_VALUES = new Set(['', 'n/a', 'na', 'n/a.', 'none', 'no', '-', '--'])

export function isFiberValueIgnored(v) {
  return FIBER_NA_VALUES.has((v || '').trim().toLowerCase())
}

export async function getFiberValueMap() {
  const { data, error } = await db
    .from('sonar_fiber_value_map')
    .select('column_name, value_text, sku, qty_mode, pair_column, default_qty')
  if (error) throw error
  // Keyed by `${column_name}::${value_text}` (case-insensitive on value)
  const m = new Map()
  for (const row of data || []) {
    const key = `${row.column_name}::${(row.value_text || '').toLowerCase()}`
    m.set(key, row)
  }
  return m
}

export async function setFiberValueMap({ columnName, valueText, sku, qtyMode, pairColumn = null, defaultQty = 1 }) {
  if (!columnName || !valueText) throw new Error('columnName and valueText required')
  if (!['fixed_unit', 'length_from_text', 'pair_with_column', 'ignore', 'manual'].includes(qtyMode)) {
    throw new Error(`Invalid qty_mode: ${qtyMode}`)
  }
  if (qtyMode === 'pair_with_column' && !pairColumn) {
    throw new Error('pair_column required for pair_with_column mode')
  }
  const { error } = await db
    .from('sonar_fiber_value_map')
    .upsert(
      {
        column_name: columnName,
        value_text: valueText,
        sku: qtyMode === 'ignore' ? null : sku,
        qty_mode: qtyMode,
        pair_column: qtyMode === 'pair_with_column' ? pairColumn : null,
        default_qty: defaultQty || 1,
      },
      { onConflict: 'column_name,value_text' }
    )
  if (error) throw error
}

export async function clearFiberValueMap({ columnName, valueText }) {
  if (!columnName || !valueText) return
  const { error } = await db
    .from('sonar_fiber_value_map')
    .delete()
    .eq('column_name', columnName)
    .eq('value_text', valueText)
  if (error) throw error
}

// Extract first numeric value from a text. "Pre-termed Drop - 150'" → 150.
// "Pushable Bullet Fiber Cable 75 ft" → 75. Falls back to null.
export function extractFirstNumber(text) {
  if (!text) return null
  const m = /(-?\d+(?:\.\d+)?)/.exec(String(text))
  return m ? parseFloat(m[1]) : null
}

// Parse one fiber-jobs row into 0–N material lines based on the map.
// `row` is a parsed CSV record (object keyed by column name).
// `columnsConsidered` is the set of columns we'll inspect — defaults to
// all keys of the row.
// Returns an array of:
//   { columnName, valueText, sku, qty, qtyMode, status, reason }
// where status is 'ready' | 'ignore' | 'unmapped' | 'manual' | 'pair-missing'.
export function parseFiberRow(row, fiberValueMap, columnsConsidered = null) {
  const cols = columnsConsidered || Object.keys(row || {})
  const out = []
  for (const col of cols) {
    const raw = (row[col] != null ? String(row[col]) : '').trim()
    if (isFiberValueIgnored(raw)) {
      out.push({ columnName: col, valueText: raw, sku: null, qty: 0, qtyMode: 'ignore', status: 'ignore', reason: 'N/A or blank' })
      continue
    }
    const key = `${col}::${raw.toLowerCase()}`
    const map = fiberValueMap?.get(key)
    if (!map) {
      out.push({ columnName: col, valueText: raw, sku: null, qty: 0, qtyMode: null, status: 'unmapped', reason: 'No mapping' })
      continue
    }
    if (map.qty_mode === 'ignore') {
      out.push({ columnName: col, valueText: raw, sku: null, qty: 0, qtyMode: 'ignore', status: 'ignore', reason: 'Mapped to ignore' })
      continue
    }
    let qty = map.default_qty || 1
    if (map.qty_mode === 'fixed_unit') {
      qty = 1
    } else if (map.qty_mode === 'length_from_text') {
      const n = extractFirstNumber(raw)
      if (n == null) {
        out.push({ columnName: col, valueText: raw, sku: map.sku, qty: 0, qtyMode: map.qty_mode, status: 'manual', reason: 'No number in value — enter qty' })
        continue
      }
      qty = n
    } else if (map.qty_mode === 'pair_with_column') {
      const pairRaw = (row[map.pair_column] != null ? String(row[map.pair_column]) : '').trim()
      const n = extractFirstNumber(pairRaw)
      if (n == null) {
        out.push({ columnName: col, valueText: raw, sku: map.sku, qty: 0, qtyMode: map.qty_mode, status: 'pair-missing', reason: `Paired column "${map.pair_column}" had no number` })
        continue
      }
      qty = n
    } else if (map.qty_mode === 'manual') {
      out.push({ columnName: col, valueText: raw, sku: map.sku, qty: 0, qtyMode: map.qty_mode, status: 'manual', reason: 'Manual qty required' })
      continue
    }
    if (qty > 0 && map.sku) {
      out.push({ columnName: col, valueText: raw, sku: map.sku, qty, qtyMode: map.qty_mode, status: 'ready' })
    } else {
      out.push({ columnName: col, valueText: raw, sku: map.sku || null, qty, qtyMode: map.qty_mode, status: 'manual', reason: qty <= 0 ? 'Qty is zero — enter qty' : 'No SKU configured' })
    }
  }
  return out
}

// Columns we know NEVER carry a material (no point checking them).
// Includes the report's identity columns + the "length of flat used"
// column which is only a paired qty source (never its own SKU).
export const FIBER_NON_MATERIAL_COLUMNS = new Set([
  'Job | Address on Completion',
  'Job Type | Name',
  'Job | Completion Notes',
  'Account | ID',
  'User | Username',
  'Job | Completion Date time',
  'Project',
  'length of flat used',  // referenced by Drop type/length pair_with_column
])

// ─── FIBER-JOBS CUSTOMER COLUMN (optional) ───────────────────────────────
//
// The fiber-jobs report carries no customer name today — one is being added
// on the Sonar side and we don't control its final header. Two jobs here:
//   (a) keep it OUT of materialColumns. That filter is allow-by-DEFAULT, so
//       an unrecognised header becomes a presumed material and every distinct
//       customer name would land in "Value mappings needed" demanding a SKU.
//   (b) tell the sheet which header to read the name from.
//
// The two failure directions are wildly asymmetric, so the matching is tuned
// to fail in the loud direction:
//   • MISS a real customer column → it shows up demanding a SKU on the first
//     import. Obvious, self-diagnosing, no data damage.
//   • MATCH a real material column → its materials silently never become
//     movements. That is the exact bug class this whole feature exists to
//     close.
// Hence: exact names first, and a fallback regex anchored on the WHOLE header
// so "Customer" matches but "customer equipment used" does not — the latter is
// the naming convention this report already uses ("other equip used",
// "box used"). The sheet also prints which column it picked, so a bad match is
// visible before anything is applied.
export const FIBER_CUSTOMER_COLUMN_CANDIDATES = [
  'Current Assignee',       // the asset report's equivalent column
  'Account | Name',
  'Account | Full Name',
  'Customer Name',
  'Customer',
  'Assignee',
]

const FIBER_CUSTOMER_COLUMN_RE =
  /^(?:current\s+)?assignee$|^customer(?:\s*\|?\s*(?:full\s+)?name)?$|^account\s*\|?\s*(?:full\s+)?name$/i

// True for ANY header that looks like a customer-name column. Every match is
// excluded from materials, even though only the first is read for display —
// if Sonar ever emits both `Account | Name` and `Current Assignee`, neither
// may leak into the material columns.
//
// Fiber-report specific by design: do NOT reuse this in SonarImportSheet,
// where `Current Assignee` is a hard-REQUIRED column.
export function isFiberCustomerColumn(header) {
  const h = (header || '').trim()
  if (!h || FIBER_NON_MATERIAL_COLUMNS.has(h)) return false
  if (FIBER_CUSTOMER_COLUMN_CANDIDATES.some(c => c.toLowerCase() === h.toLowerCase())) return true
  return FIBER_CUSTOMER_COLUMN_RE.test(h)
}

// The one header the name is read from: candidate-list priority first, then
// the first anchored-regex match in header order. null when the report has no
// customer column at all (every delivery received before Aug 2026).
export function pickFiberCustomerColumn(headers = []) {
  for (const cand of FIBER_CUSTOMER_COLUMN_CANDIDATES) {
    const hit = headers.find(h => (h || '').trim().toLowerCase() === cand.toLowerCase())
    if (hit) return hit
  }
  return headers.find(isFiberCustomerColumn) || null
}

// ─── SAGE INTACCT EXPORT ─────────────────────────────────────────────────
//
// Build a CSV of movements in Sage Intacct's Inventory Transactions
// import format. Prototype: starts with Intacct defaults for transaction
// type names + uses FiberLog names directly as warehouse/project codes.
// We'll layer in a code mapping table once the actual Sage column codes
// are known.
//
// Three-step lifecycle:
//   1. getMovementsForSageExport(...) — fetch movements ready to export
//   2. buildSageCsv(movements) — generate the CSV text
//   3. markMovementsExported(ids, batchId) — stamp exported_at + batch_id
//      so the next export skips them

// Movement type → Sage Intacct transaction type. Defaults; customize per
// company in Sage Settings if these names don't match.
//
// `adjust` (and every `receive` except an opt-in field return) is filtered
// out before this map is consulted (isExportableMovement rules 0a/0b). The
// `receive` entry is LIVE config since Aug 2026: an opt-in field return
// exports as 'Inventory Receipt'. Do NOT delete entries as dead
// config: the lookup below falls back to `|| 'Inventory Adjustment'`, so a
// row that ever slips past the filter — a future refactor, a caller passing
// an unfiltered array — would be silently relabeled, booking a purchase
// receipt into accounting as an inventory adjustment. A correct-but-unreached
// mapping is strictly safer than a missing one.
const SAGE_TRANSACTION_TYPE = {
  receive: 'Inventory Receipt',
  transfer: 'Inventory Transfer',
  return: 'Inventory Transfer',
  issue: 'Inventory Issue',
  scrap: 'Inventory Adjustment',
  adjust: 'Inventory Adjustment',
}

// Fetch movements that haven't been exported yet, joined with everything
// we need to populate the Sage columns. Personal trucks are filtered at
// export-time (see buildSageCsv) — they're FiberLog-internal staging,
// not Sage-relevant.
// PostgREST caps a single response at 1000 rows. Any bulk read that can exceed
// that (the Sage export + the consumption ledger routinely span thousands of
// movements) MUST page or it silently truncates — and because the truncation
// drops the TAIL of the sort order, an ascending-by-date query loses the NEWEST
// rows, i.e. exactly the recent consumption you most need. This helper pages
// through until a short page signals the end. The caller's query MUST carry a
// fully-deterministic order (a unique tiebreaker like id) so rows sharing an
// identical created_at — batch-inserted auto-deduct rows do — can't be skipped
// or repeated across a page boundary.
const PG_PAGE = 1000
async function fetchAllPaged(makeQuery) {
  let from = 0
  const out = []
  for (;;) {
    const { data, error } = await makeQuery().range(from, from + PG_PAGE - 1)
    if (error) throw error
    const rows = data || []
    out.push(...rows)
    if (rows.length < PG_PAGE) break
    from += PG_PAGE
  }
  return out
}

export async function getMovementsForSageExport({ since, until, includeExported = false } = {}) {
  // FK constraints must be referenced by full constraint name (matches
  // the rest of the codebase's PostgREST embed pattern). The column-name
  // shorthand silently broke this query in the first cut — looked like
  // "no movements" because the preflight was rejecting the join.
  //
  // Window by EFFECTIVE (work) date = occurred_at ?? created_at, so a job
  // imported in a later month lands in the correct Sage period. `created_at >=
  // since` is a SAFE lower-bound prefilter (a work-in-range row was imported
  // at/after the work, so created_at >= since too); we intentionally do NOT
  // bound created_at on the upper side (a late import would be dropped). The
  // exact effective-date window is applied in JS below.
  //
  // Paged (see fetchAllPaged): a single period can hold far more than 1000
  // movements, and an unpaged ascending fetch returned only the oldest 1000 —
  // silently dropping every recent (e.g. this-month) consumption row. The
  // (created_at, id) order makes paging exact across identical timestamps.
  const makeQuery = () => {
    let q = db.from('inventory_movements')
      .select(`
        id, movement_type, receipt_kind, quantity, unit, unit_cost, notes, created_at, occurred_at,
        exported_at, export_batch_id, submission_id, task_id, vendor_invoice,
        part:parts_catalog(id, name, unit, department, material_group, category, sage_id, is_depreciated),
        from_location:inventory_locations!inventory_movements_from_location_id_fkey(id, name, type, parent_location_id, project_id),
        to_location:inventory_locations!inventory_movements_to_location_id_fkey(id, name, type, parent_location_id, project_id),
        phase:phases!inventory_movements_phase_id_fkey(id, name, project_id, project:projects(id, name))
      `)
      .order('created_at', { ascending: true })
      .order('id', { ascending: true })
    if (since) q = q.gte('created_at', since)
    if (!includeExported) q = q.is('exported_at', null)
    return q
  }
  const data = await fetchAllPaged(makeQuery)
  await attachBinParentNames(data)
  const sinceT = since ? new Date(since).getTime() : null
  const untilT = until ? new Date(until).getTime() : null
  return (data || []).filter(m => {
    const eff = movementEffectiveDate(m)
    if (!eff) return false
    const t = new Date(eff).getTime()
    if (sinceT != null && t < sinceT) return false
    if (untilT != null && t > untilT) return false
    return true
  })
}

// Movements for the Activity tab's CSV export. Modeled on the Sage fetch
// above — same paging, same (created_at, id) exactness, same hybrid date
// strategy (SQL lower bound on created_at, exact effective-date window in JS
// so a late import isn't dropped) — but deliberately different in what it
// keeps: NO isExportableMovement filter and no exported_at clause. This is
// raw history; the adjusts, truck→truck handoffs and warehouse↔bin shuffles
// that Sage drops are precisely the rows an investigation needs (the July
// 2026 binning mess was invisible in every other export).
//
// maxRows caps a runaway range so a phone can't hang building a giant file —
// same idiom as getStockForAudit. Callers detect the cap by length === maxRows.
export async function getMovementsForActivityExport({ since, until, type = null, receiptKind = null, locationId = null, maxRows = 20000 } = {}) {
  const makeQuery = () => {
    let q = db.from('inventory_movements')
      .select(`
        id, movement_type, receipt_kind, quantity, unit, unit_cost, notes, line_note, created_at, occurred_at,
        submission_id, task_id, vendor_invoice, purchase_request_line_id,
        from_location_id, to_location_id,
        part:parts_catalog(id, name, unit, sage_id),
        from_location:inventory_locations!inventory_movements_from_location_id_fkey(id, name, type),
        to_location:inventory_locations!inventory_movements_to_location_id_fkey(id, name, type),
        created_by_user:users!inventory_movements_created_by_fkey(id, name, initials)
      `)
      .order('created_at', { ascending: true })
      .order('id', { ascending: true })
    if (since) q = q.gte('created_at', since)
    if (type) q = q.eq('movement_type', type)
    if (receiptKind) q = q.eq('receipt_kind', receiptKind)
    if (locationId) q = q.or(`from_location_id.eq.${locationId},to_location_id.eq.${locationId}`)
    return q
  }
  const data = await fetchAllRows(makeQuery, { maxRows })
  const sinceT = since ? new Date(since).getTime() : null
  const untilT = until ? new Date(until).getTime() : null
  return data.filter(m => {
    const eff = movementEffectiveDate(m)
    if (!eff) return false
    const t = new Date(eff).getTime()
    if (sinceT != null && t < sinceT) return false
    if (untilT != null && t > untilT) return false
    return true
  })
}

// Every `adjust` booked in a window, for the Adjustments summary sheet (pure
// aggregation in lib/adjustmentsSummary.js). Dated by created_at — when the
// adjustment was BOOKED is what "what have we adjusted this week" means;
// adjusts don't carry an occurred_at. Locations come back as bare ids and are
// resolved by the caller against a full (bins + inactive) location map, so a
// bin's parent warehouse is available for the roll-up.
export async function getAdjustmentsForSummary({ since, until, maxRows = 20000 } = {}) {
  const makeQuery = () => {
    let q = db.from('inventory_movements')
      .select(`
        id, movement_type, part_id, quantity, unit, notes, created_at, count_run_id,
        purchase_request_line_id, from_location_id, to_location_id,
        part:parts_catalog(id, name, unit),
        created_by_user:users!inventory_movements_created_by_fkey(id, name, initials)
      `)
      .eq('movement_type', 'adjust')
      .order('created_at', { ascending: true })
      .order('id', { ascending: true })
    if (since) q = q.gte('created_at', since)
    if (until) q = q.lte('created_at', until)
    return q
  }
  return fetchAllRows(makeQuery, { maxRows })
}

// ─── CONSUMPTION LEDGER (shared by Reports → Consumption + Sage export) ───────
//
// The SINGLE definition of "material consumed into a project": a `transfer`
// movement that lands in a `job_site` bucket. Both the Reports Consumption view
// and the Sage export read this so their numbers can never disagree.
//
// Dates by REAL WORK DATE via `movementEffectiveDate` = occurred_at ?? created_at.
// occurred_at is the backfilled / importer-stamped job date; same-day crew rows
// leave it NULL and coalesce to created_at. This is what stops a June job
// imported in July from being counted as July. See CLAUDE.md occurred_at note.
//
// Rows are enriched with: project (via the bucket, with phase/site fallbacks),
// part attributes, the consuming user (consumed_by_user_id — partial on Sonar),
// phase, and — for infra auto-deduct rows only — the site (task → site).
//
// `sinceCreated` is a SAFE lower-bound prefilter on created_at: a row whose
// effective (work) date is >= X necessarily has created_at >= X too (import
// happens at/after the work), so this prunes old rows without ever dropping an
// in-range one. The caller applies the exact effective-date window (which needs
// occurred_at ?? created_at and can't be expressed as a single PostgREST filter).
export async function getConsumptionLedger({ sinceCreated = null } = {}) {
  // Paged (see fetchAllPaged): transfers alone can exceed PostgREST's 1000-row
  // cap over a wide window. Unpaged, this newest-first query would silently
  // drop the OLDEST rows — so a long look-back would miss early consumption.
  // Stable (created_at, id) order keeps paging exact across identical timestamps.
  const makeQuery = () => {
    let q = db.from('inventory_movements')
      .select(`
        id, movement_type, quantity, unit, notes, line_note, created_at, occurred_at,
        part_id, consumed_by_user_id, phase_id, task_id, sonar_account_id, reclass_of, to_location_id, from_location_id,
        part:parts_catalog(id, name, unit, sage_id, department, material_group, item_type, boxhero_id),
        from_location:inventory_locations!inventory_movements_from_location_id_fkey(id, name, type, project_id, project:projects(id, name)),
        to_location:inventory_locations!inventory_movements_to_location_id_fkey(id, name, type, project_id, project:projects(id, name)),
        phase:phases!inventory_movements_phase_id_fkey(id, name, project:projects(id, name)),
        consumer:users!inventory_movements_consumed_by_user_id_fkey(id, name, initials, crew_type),
        task:tasks(name, site:sites(name, project:projects(id, name)))
      `)
      .eq('movement_type', 'transfer')
      .order('created_at', { ascending: false })
      .order('id', { ascending: false })
    if (sinceCreated) q = q.gte('created_at', sinceCreated)
    return q
  }
  const data = await fetchAllPaged(makeQuery)
  // Consumption only = landed in a project bucket. movement_type is already
  // transfer; this drops truck↔truck / warehouse↔warehouse staging. Rows that
  // LEFT a bucket (reclass to another Region, or a reversal back to a truck)
  // are kept too — expandConsumptionRow turns them into the negative side.
  return (data || []).filter(m => m.to_location?.type === 'job_site' || m.from_location?.type === 'job_site')
}

// A ledger row as the Consumption report sees it. Material INTO a Region is
// +qty for that project; material OUT of a Region (a reclass to another
// Region, or a reversal back to a truck) is −qty for the project it left.
// A Region→Region reclass therefore yields two rows and the overall total
// is unchanged — only the split between projects moves. `ledgerProject` is
// the project the row counts against (null when the bucket is a legacy
// project-less "Region X").
export function expandConsumptionRow(m) {
  const out = []
  if (m?.to_location?.type === 'job_site') {
    out.push({ ...m, ledgerQty: Number(m.quantity) || 0, ledgerLocation: m.to_location, ledgerProject: m.to_location.project || null, ledgerSide: 'in' })
  }
  if (m?.from_location?.type === 'job_site') {
    out.push({ ...m, ledgerQty: -(Number(m.quantity) || 0), ledgerLocation: m.from_location, ledgerProject: m.from_location.project || null, ledgerSide: 'out' })
  }
  return out
}

// ─── Reclass: move consumption between two Regions after the fact ───────────
// Movements are immutable (prevent_movement_modification), so a reclass is a
// counter-movement: a Region→Region transfer that copies the original's
// identity (part, work date, account, installer, asset tag) and points back
// at it via reclass_of. The stock trigger moves the Region quantities; the
// Consumption report shows −qty / +qty; Sage gets one transfer line whose
// PROJECTID follows the destination phase. Reclassing back is just another
// reclass whose original is the reclass row.
export function buildReclassPayload(original, { toBucketId, toBucketType = 'job_site', phaseId = null, quantity, reason, userId, alreadyReclassed = 0 }) {
  if (!original?.id) throw new Error('Reclass needs the original movement')
  if (original.movement_type !== 'transfer') throw new Error('Only consumption transfers can be reclassed')
  const fromId = original.to_location_id || original.to_location?.id
  if (!fromId || (original.to_location?.type && original.to_location.type !== 'job_site')) {
    throw new Error('Only material sitting in a Region can be reclassed')
  }
  if (!toBucketId) throw new Error('Pick a destination Region')
  if (toBucketId === fromId) throw new Error('Destination is the same Region')
  if (toBucketType !== 'job_site') throw new Error('Reclass destination must be a Region')
  if (!userId) throw new Error('Not signed in')
  const qty = Number(quantity)
  const remaining = (Number(original.quantity) || 0) - (Number(alreadyReclassed) || 0)
  if (!Number.isFinite(qty) || qty <= 0) throw new Error('Quantity must be positive')
  if (qty > remaining) throw new Error(`Only ${remaining} left to reclass on this movement`)
  const why = String(reason || '').trim()
  if (!why) throw new Error('A reason is required')
  return {
    movement_type: 'transfer',
    part_id: original.part_id || original.part?.id,
    quantity: qty,
    unit: original.unit || original.part?.unit || 'ea',
    from_location_id: fromId,
    to_location_id: toBucketId,
    notes: `Reclass: ${why} [reclass:${original.id}]`,
    created_by: userId,
    // Same work date as the original so the correction lands in the month
    // the consumption was reported in (Reports + Sage window by this).
    occurred_at: original.occurred_at || original.created_at || null,
    phase_id: phaseId || null,
    consumed_by_user_id: original.consumed_by_user_id || null,
    sonar_account_id: original.sonar_account_id || null,
    line_note: original.line_note || null,
    reclass_of: original.id,
  }
}

// Walk a reclass chain to the movement that was originally consumed (the
// first row with no reclass_of). Reclassing BACK to a project should carry
// that root's phase tag, not the destination project's first phase.
export async function getReclassChainRoot(movement) {
  let cur = movement
  for (let i = 0; i < 20 && cur?.reclass_of; i++) {
    const { data, error } = await db.from('inventory_movements')
      .select('id, reclass_of, phase_id, phase:phases!inventory_movements_phase_id_fkey(id, name, project_id)')
      .eq('id', cur.reclass_of)
      .maybeSingle()
    if (error) throw error
    if (!data) break
    cur = data
  }
  return cur === movement ? null : cur
}

// Already-reclassed quantity per original movement id: Map<id, qty>.
export async function getReclassChildren(movementIds) {
  const ids = [...new Set((movementIds || []).filter(Boolean))]
  const out = new Map()
  for (let i = 0; i < ids.length; i += 100) {
    const { data, error } = await db.from('inventory_movements')
      .select('reclass_of, quantity')
      .in('reclass_of', ids.slice(i, i + 100))
    if (error) throw error
    for (const r of data || []) out.set(r.reclass_of, (out.get(r.reclass_of) || 0) + (Number(r.quantity) || 0))
  }
  return out
}

// Asset-report units already booked to a grant bucket for a Sonar account
// around a job date — the fiber-jobs importer offers to reclass these when
// the job turns out to be a *Fix (the ONT went out days before the job
// closed, so the asset import couldn't know). Excludes rows already fully
// reclassed. The window is ASSET_JOB_WINDOW inverted (assets from
// job−after … job+before); the caller still has to confirm the Fix is the
// asset's NEAREST job — this is the candidate set, not the decision.
export async function getGrantAssetsForReclass({ accountId, bucketId, jobDate, daysBefore = 7, daysAfter = 2 }) {
  if (!accountId || !bucketId || !jobDate) return []
  const base = new Date(`${String(jobDate).slice(0, 10)}T12:00:00Z`)
  const from = new Date(base); from.setUTCDate(from.getUTCDate() - daysBefore - 1)
  const to = new Date(base); to.setUTCDate(to.getUTCDate() + daysAfter + 1)
  const { data, error } = await db.from('inventory_movements')
    .select('id, part_id, quantity, unit, occurred_at, created_at, consumed_by_user_id, sonar_account_id, line_note, notes, to_location_id, movement_type, part:parts_catalog(id, name, unit)')
    .eq('movement_type', 'transfer')
    .eq('sonar_account_id', String(accountId))
    .eq('to_location_id', bucketId)
    .like('notes', '%[sonar:%')
    .gte('occurred_at', from.toISOString())
    .lte('occurred_at', to.toISOString())
  if (error) throw error
  const rows = data || []
  if (rows.length === 0) return []
  const done = await getReclassChildren(rows.map(r => r.id))
  return rows
    .map(r => ({ ...r, alreadyReclassed: done.get(r.id) || 0 }))
    .filter(r => (Number(r.quantity) || 0) - r.alreadyReclassed > 0)
}

// How many unexported movements are dated BEFORE a Sage window but were
// created inside/after it — back-dated rows (a reclass carries its original's
// work date) that an effective-date export would otherwise never pick up.
export async function countUnexportedBefore({ since }) {
  if (!since) return 0
  // Types the export can carry (receives / adjusts never export, and every
  // work-dated receipt would otherwise inflate the count).
  const { count, error } = await db.from('inventory_movements')
    .select('id', { count: 'exact', head: true })
    .in('movement_type', ['transfer', 'issue', 'scrap'])
    .is('exported_at', null)
    .gte('created_at', since)
    .lt('occurred_at', since)
  if (error) throw error
  return count || 0
}

// Effective work date for a movement: the stamped/backfilled job date if we
// have it, else the insert time. Shared by the Consumption report + Sage export.
export function movementEffectiveDate(m) {
  return m?.occurred_at || m?.created_at || null
}

// Which flow produced a consumption row — for the Source column / filter.
export function consumptionSource(m) {
  if (m?.reclass_of) return 'reclass'
  const n = m?.notes || ''
  if (n.includes('[sonar_jobs:')) return 'fiber-sonar'
  if (n.includes('[sonar:')) return 'field-tech-sonar'
  return 'crew/other'
}

// Sonar Account | ID for a movement. Column first (both importers stamp it
// since Sep 2026); legacy rows fall back to the markers they already carry:
// fiber-jobs embeds the account in its dedup key, and asset rows that used
// the composite fallback key are <acct>-<Date Time>. Pure item-id asset
// markers ([sonar:12345]) have no account — those are covered by the
// raw-CSV backfill script, not this parser.
export function movementAccountId(m) {
  if (m?.sonar_account_id) return m.sonar_account_id
  const n = m?.notes || ''
  let match = /\[sonar_jobs:(\d+)_/.exec(n)
  if (match) return match[1]
  match = /\[sonar:(\d+)-/.exec(n)
  if (match) return match[1]
  return null
}

// The location a Sonar-imported row was sourced from when it did NOT come
// off the completing tech's own truck: the [src:<FiberLog location>] token
// (written by both importers since Sep 2026), or the asset sheet's legacy
// `source: <sonar string>` prose. Null = sourced from the tech's truck.
export function movementSourceOverride(m) {
  const n = m?.notes || ''
  let match = /\[src:([^\]]+)\]/.exec(n)
  if (match) return match[1].trim()
  match = /(?:^|· )source:\s*([^|·\n]+)/.exec(n)
  if (match) return match[1].trim()
  return null
}

// Did this consumption bypass the load-to-truck flow? True when the source
// was a mapped/overridden location rather than the tech's own truck. Legacy
// fiber-jobs rows wrote no source token — for applied import rows there,
// consumed_by_user_id NULL ⇔ mapped source (both apply paths null it exactly
// then), so that heuristic covers the pre-token history. Crew/other rows
// with NULL consumed_by are NOT bypasses (auto-deduct attributes them).
export function movementBypassedTruck(m) {
  if (movementSourceOverride(m)) return true
  return consumptionSource(m) === 'fiber-sonar' && !m?.consumed_by_user_id
}

// Human label for a Sonar consumption row's account: the customer name the
// asset importer writes (3rd note segment, after the date), or the job
// address the fiber-jobs importer writes (2nd segment). Null for crew rows.
export function consumptionCustomer(m) {
  const n = m?.notes || ''
  const segs = n.split(' · ')
  if (n.startsWith('Sonar install')) {
    // Normally [label, date, customer, …]; tolerate a missing date segment.
    return (/^\d{4}-\d{2}-\d{2}/.test(segs[1] || '') ? segs[2] : segs[1]) || null
  }
  if (n.startsWith('Sonar fiber-jobs')) return segs[1] || null
  return null
}

// Decide whether a movement should be included in the export.
//
// The export is a CONSUMPTION record, not a full copy of the ledger. Sage is
// the accounting book; FiberLog is the provenance system ("how it got here and
// where it went"). Where Sage already owns an event, we don't send it.
//
// "Staging" below means a truck-class location: a personal `truck` OR a
// shared `group` (Contractor - RNS, Crew - Construction …, Drop Trailer).
// A group IS a truck for every consumption purpose — it's the pull location
// crews load from and auto-deduct draws from — so the two types are treated
// identically here. (Sep 2026: the filter only knew `truck`, so every
// warehouse → group load — 24k units in Aug alone — exported as if it were
// consumption.)
//
// Always-excluded:
//   • `adjust` — Sage runs its own physical-inventory reconciliation
//   • `receive` — Sage books the purchase from the PO/AP side
//   • staging → staging (internal crew handoffs, truck ↔ group)
//   • warehouse/bin ↔ warehouse/bin under the SAME parent warehouse
//     (internal binning / unbinning / bin rearrangement — these are
//      noise in an accounting export and were the user's flag for the
//      "transfers within the warehouse" bug).
//   • warehouse/bin ↔ staging (crew loads + returns) — staging, not
//     consumption. The follow-up auto-deduct (staging → project bucket)
//     IS consumption and stays. Opt back in with {includeStaging: true}
//     (the old default; flipped Sep 2026 because loads were reaching
//     accounting as consumption).
//
// What always stays in the export:
//   transfer to job_site (consumption), issue/scrap, inter-warehouse
//   transfers (warehouse → warehouse under different parents).
export function isExportableMovement(m, { includeStaging = false, includeFieldReturns = false } = {}) {
  // (0a) Always exclude `adjust` — count corrections are FiberLog-internal
  // bookkeeping (cycle-count reconciliations, audit-CSV variances, manual
  // fixes). They don't represent purchases, consumption, transfers, or
  // scrap, and Sage Intacct runs its own physical-inventory reconciliation
  // — double-correcting in both systems would misstate the books.
  if (m.movement_type === 'adjust') return false

  // (0b) Always exclude `receive`. Purchase orders are received directly
  // into Sage and only then entered here, so Sage already carries the
  // purchase from the AP side — exporting it again double-counts it.
  // FiberLog keeps receives as the provenance record ("how it got here");
  // they're inventory tracking, not accounting output.
  //
  // This also permanently prevents the 660 one-time BoxHero seed rows
  // (opening stock, Jun 3 2026, ~430k units) from being pushed into Sage
  // as purchases by anyone exporting a range that covers them.
  //
  // The ONE exception, opt-in: `receipt_kind = 'field_return'` — a used unit
  // pulled from a customer/site and booked onto its refurbished twin
  // (UB…_R). There is no PO and no AP invoice behind it, so Sage learns of
  // the _R asset only if we tell it. Off by default until accounting says
  // how they want these booked (Aug 2026). Purchases / found / seed never
  // export regardless of the flag.
  if (m.movement_type === 'receive') {
    if (!(includeFieldReturns && m.receipt_kind === 'field_return')) return false
  }

  const fromType = m.from_location?.type
  const toType = m.to_location?.type
  const isStaging = t => t === 'truck' || t === 'group'

  // (1) Always exclude staging → staging (truck/group handoffs).
  if (isStaging(fromType) && isStaging(toType)) return false

  // (2) Always exclude warehouse-internal movements. For a warehouse,
  //     its "hierarchy id" is itself; for a bin it's its parent. When
  //     both endpoints resolve to the same hierarchy id, the move
  //     never left the warehouse — no Sage relevance.
  const isWhOrBin = t => t === 'warehouse' || t === 'bin'
  if (isWhOrBin(fromType) && isWhOrBin(toType)) {
    const fromWh = m.from_location?.type === 'bin'
      ? m.from_location?.parent_location_id
      : m.from_location?.id
    const toWh = m.to_location?.type === 'bin'
      ? m.to_location?.parent_location_id
      : m.to_location?.id
    if (fromWh && toWh && fromWh === toWh) return false
  }

  // (3) Exclude staging traffic: loads (warehouse/bin → truck/group) and
  //     returns/unloads (truck/group → warehouse/bin). Scoped to the two
  //     endpoint-to-endpoint types — an `issue` or `scrap` off a truck has
  //     no destination at all and must stay (the old strict branch dropped
  //     them by testing `toType !== 'job_site'` unconditionally). A
  //     job_site → staging row (a consumption reversal) also stays.
  if (!includeStaging && (m.movement_type === 'transfer' || m.movement_type === 'return')) {
    if (isStaging(fromType) && toType !== 'job_site') return false
    if (isStaging(toType) && fromType !== 'job_site') return false
  }

  return true
}

// The PROJECTID a movement exports with: the phase's parent project, else the
// destination bucket's name — but ONLY for job_site buckets. A truck or
// warehouse destination is NOT a project and must export blank. Exported so
// the SageExportSheet preview renders the SAME value the CSV will write —
// the preview used to fall back to any destination name, showing loadout
// rows as project-attributed while the file wrote blank (Aug 2026 smoke
// audit's must-fix).
export function sageProjectId(m) {
  return m?.phase?.project?.name
    || (m?.to_location?.type === 'job_site' ? (m.to_location.name || '') : '')
}

// The ITEMID a movement exports with: the part's Sage Intacct Item ID when the
// catalog has one, else the FiberLog SKU. The SKU fallback is deliberate — an
// unmapped part still lands in the file (as a SKU accounting won't recognise)
// rather than silently vanishing, so the gap gets noticed and fixed in the
// Parts tab. Exported so the SageExportSheet preview renders the same value.
export function sageItemId(part) {
  return part?.sage_id || part?.id || ''
}

// ─── Cancelled reversal pairs ───────────────────────────────────────────────
// A reversal (`[reversal:<movement id>]` in notes — written by
// scripts/backfill-service-reclass.mjs --reverse) undoes a booking that should
// never have existed, e.g. a duplicate ONT hand-added on a fiber-jobs row the
// asset report had already delivered. When the mistake and its fix would go to
// Sage in the SAME file they are noise: accounting sees a consumption line and
// a nameless transfer back (the reversal's destination is a truck, so it has
// no PROJECTID), and the two only cancel if someone notices. Owner's call
// (Sep 2026): leave both out.
//
// Strict on purpose — anything short of an exact mirror stays in the file:
//   • both rows are in this candidate set and individually exportable;
//   • same part, same quantity, endpoints swapped;
//   • same export state (both unexported, or both in the same batch). If the
//     original already went to Sage in an earlier batch, the reversal MUST
//     export alone — that is the only way Sage learns the unit came back.
// An original can be cancelled by one reversal only; a second one exports.
const REVERSAL_MARKER_RE = /\[reversal:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\]/i

export function findCancelledReversalPairs(movements, opts = {}) {
  const cancelled = new Set()
  const byId = new Map()
  for (const m of movements || []) if (m?.id) byId.set(String(m.id).toLowerCase(), m)
  const partOf = m => m?.part?.id ?? m?.part_id ?? null
  const fromOf = m => m?.from_location?.id ?? m?.from_location_id ?? null
  const toOf = m => m?.to_location?.id ?? m?.to_location_id ?? null
  for (const r of movements || []) {
    const hit = REVERSAL_MARKER_RE.exec(r?.notes || '')
    if (!hit) continue
    const o = byId.get(hit[1].toLowerCase())
    if (!o || o.id === r.id || cancelled.has(o.id) || cancelled.has(r.id)) continue
    if (!isExportableMovement(r, opts) || !isExportableMovement(o, opts)) continue
    if (!partOf(r) || partOf(r) !== partOf(o)) continue
    if (Number(r.quantity) !== Number(o.quantity)) continue
    if (!fromOf(r) || !toOf(r) || fromOf(r) !== toOf(o) || toOf(r) !== fromOf(o)) continue
    if ((r.export_batch_id || null) !== (o.export_batch_id || null)) continue
    cancelled.add(r.id)
    cancelled.add(o.id)
  }
  return cancelled
}

// The ONE decision about what a Sage file contains — the per-row rules plus
// the pair rule above. SageExportSheet's preview and buildSageCsv both go
// through here so the screen can never disagree with the file. `cancelledIds`
// are still stamped exported with the batch (they are settled by it); left
// unexported they would trip the "unexported rows before this window" warning
// on every later export.
export function sageExportableMovements(movements, opts = {}) {
  const cancelled = findCancelledReversalPairs(movements, opts)
  return {
    rows: (movements || []).filter(m => !cancelled.has(m.id) && isExportableMovement(m, opts)),
    cancelledIds: [...cancelled],
  }
}

// The FROM_WAREHOUSE / TO_WAREHOUSE value for one endpoint. A bin is a shelf
// inside a warehouse, not a Sage warehouse, so it reports its PARENT
// warehouse's name (attached as `parent_name` by attachBinParentNames). This
// used to write blank for any bin endpoint — and with stock now bin-first,
// nearly every load to a truck or move to an outside location went to Sage
// with no source warehouse (Dec 2026). Exported so the SageExportSheet
// preview shows the same value the file writes.
export function sageWarehouseName(loc) {
  if (!loc) return ''
  if (loc.type === 'bin') return loc.parent_name || ''
  return loc.name || ''
}

// Resolve each bin endpoint's parent warehouse name in one extra query
// (mutates the rows). A lookup rather than a PostgREST self-embed so it
// doesn't depend on the parent FK's constraint name.
async function attachBinParentNames(rows) {
  const ids = new Set()
  for (const m of rows || []) {
    for (const loc of [m.from_location, m.to_location]) {
      if (loc?.type === 'bin' && loc.parent_location_id) ids.add(loc.parent_location_id)
    }
  }
  if (ids.size === 0) return
  const { data, error } = await db.from('inventory_locations').select('id, name').in('id', [...ids])
  if (error) throw error
  const nameById = new Map((data || []).map(l => [l.id, l.name]))
  for (const m of rows || []) {
    for (const loc of [m.from_location, m.to_location]) {
      if (loc?.type === 'bin') loc.parent_name = nameById.get(loc.parent_location_id) || ''
    }
  }
}

// Build CSV text in Sage Intacct Inventory Transactions format.
// One row per movement. Quote anything with commas/newlines.
export function buildSageCsv(movements, opts = {}) {
  const headers = [
    'TRANSACTIONTYPE',
    'DATE',
    'REFERENCENO',
    'LINE',
    'ITEMID',
    'ITEMDESC',
    'QUANTITY',
    'UNIT',
    'PRICE',
    'FROM_WAREHOUSE',
    'FROM_BIN',
    'TO_WAREHOUSE',
    'TO_BIN',
    'PROJECTID',
    'CLASSID',
    'DEPARTMENTID',
    'VENDORID',
    'MEMO',
    'FIBERLOG_MOVEMENT_ID',
  ]
  const lines = [headers.join(',')]
  let lineIdx = 0
  for (const m of sageExportableMovements(movements, opts).rows) {
    lineIdx++

    // Date by real work date (occurred_at ?? created_at) so a job imported in
    // a later month still lands in the correct Sage period. Same effective-date
    // basis the Consumption report uses. See getConsumptionLedger.
    const eff = movementEffectiveDate(m)
    const date = eff ? String(eff).slice(0, 10) : ''
    const txnType = SAGE_TRANSACTION_TYPE[m.movement_type] || 'Inventory Adjustment'
    const referenceNo = m.submission_id
      ? `SUB-${String(m.submission_id).slice(0, 8)}`
      : `MV-${String(m.id).slice(0, 8)}`

    // Warehouse columns: bin-aware. A bin endpoint reports its parent
    // warehouse (sageWarehouseName) and its own name in FROM_BIN / TO_BIN.
    // Trucks, groups, regions and outside locations report their own name.
    // FROM_BIN was added Dec 2026 (owner wanted the source shelf, not just
    // "Main Warehouse") — 19 columns since.
    const fromName = sageWarehouseName(m.from_location)
    const fromBin = m.from_location?.type === 'bin' ? m.from_location.name : ''
    const toName = sageWarehouseName(m.to_location)
    const toBin = m.to_location?.type === 'bin' ? m.to_location.name : ''

    // PROJECTID + CLASSID — phase tag drives both when present.
    // Phase's parent project becomes PROJECTID; phase name → CLASSID.
    // Fallback: destination bucket's project_id resolves to project name.
    const projectId = sageProjectId(m)
    const classId = m.phase?.name || ''

    // VENDORID is intentionally always blank, and this is NOT a bug to fix.
    // Vendors only ever attach to purchase receives, and those are excluded
    // from the export (see isExportableMovement rule 0b) because Sage books
    // the purchase from the PO. The only receive that can reach here is an
    // opt-in field return, which has no vendor by definition. The column is
    // kept so the column layout — and whatever import mapping Sage has
    // saved against it — stays stable.
    const vendorId = ''

    const row = [
      txnType,
      date,
      referenceNo,
      lineIdx,
      sageItemId(m.part),
      m.part?.name || '',
      m.quantity,
      m.unit || m.part?.unit || 'ea',
      m.unit_cost ?? '',
      fromName,
      fromBin,
      toName,
      toBin,
      projectId,
      classId,
      m.part?.department || '',
      vendorId,
      // Depreciated ("no-value") parts stay in the file but carry a MEMO
      // marker accounting filters on in Sage (backlog #37). Emitted even
      // when notes is null — the marker must never be silently dropped.
      m.part?.is_depreciated
        ? (m.notes ? `${m.notes} [no-value]` : '[no-value]')
        : (m.notes || ''),
      m.id,
    ]
    lines.push(row.map(escapeSageCsvField).join(','))
  }
  return lines.join('\n')
}

function escapeSageCsvField(v) {
  const s = String(v == null ? '' : v)
  if (/[",\n\r]/.test(s)) return '"' + s.replace(/"/g, '""') + '"'
  return s
}

// Stamp a batch of movements as exported. Two writes:
//   1. INSERT a row in inventory_export_batches (parent of the FK from
//      inventory_movements.export_batch_id — must exist before referencing)
//   2. UPDATE each movement's exported_at + export_batch_id
// Returns the inserted batch row so the UI can show batchId + the
// canonical exported_at timestamp.
export async function markMovementsExported(movementIds, { userId = null, notes = null } = {}) {
  if (!Array.isArray(movementIds) || movementIds.length === 0) return null
  const { data: batch, error: bErr } = await db
    .from('inventory_export_batches')
    .insert({
      exported_by: userId,
      movement_count: movementIds.length,
      notes: notes || 'Sage Intacct export',
    })
    .select('id, exported_at, movement_count')
    .single()
  if (bErr) throw bErr

  // Chunk the stamp update. supabase-js puts `.in('id', [...])` into the request
  // URL; a few hundred UUIDs blow past the gateway's URL limit → HTTP 400 (the
  // "bad request" bug when the unexported backlog grew). 100 ids/URL is safe.
  const CHUNK = 100
  let stamped = 0
  for (let i = 0; i < movementIds.length; i += CHUNK) {
    const slice = movementIds.slice(i, i + CHUNK)
    const { error: uErr } = await db
      .from('inventory_movements')
      .update({
        exported_at: batch.exported_at,  // align with the batch's canonical timestamp
        export_batch_id: batch.id,
      })
      .in('id', slice)
    if (uErr) {
      // Partial stamp (backlog #48a): the batch row exists and `stamped`
      // movements carry it, but the rest don't — those unstamped rows would
      // re-export into the NEXT batch, delivering duplicate lines to Sage
      // across two files. Say exactly that, with the recovery path, instead
      // of a bare network error.
      throw new Error(
        `Export batch ${batch.id} was only partially recorded (${stamped} of ` +
        `${movementIds.length} movements stamped): ${uErr.message}. The CSV you ` +
        `downloaded is still complete. To finish the bookkeeping, re-run the same ` +
        `date range with "Include already exported" OFF — that batch will contain ` +
        `exactly the unstamped remainder; deliver it to Sage ONLY if the first ` +
        `file wasn't imported there.`
      )
    }
    stamped += slice.length
  }

  return batch
}

// ─── PURCHASE REQUESTS ───────────────────────────────────────────────────────
//
// FiberLog-originated PRs. Replaces the manual spreadsheet workflow:
// composition + cost-history lookup happens in the app; export is CSV
// (column order matches Utah Broadband's PR template) or a plaintext
// email body for handoff to procurement. Lifecycle: pending → ordered
// → received (or cancelled).

// Most recent unit_cost recorded on a receive movement for this part.
// NULL if the part has never been received through FiberLog.
export async function getLastUnitCost(partId) {
  if (!partId) return null
  const { data, error } = await db
    .from('inventory_movements')
    .select('unit_cost, created_at')
    .eq('movement_type', 'receive')
    .eq('part_id', partId)
    .not('unit_cost', 'is', null)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle()
  if (error) throw error
  return data?.unit_cost != null ? Number(data.unit_cost) : null
}

// Top recent vendor strings parsed from inventory_movements.vendor_invoice
// on receive movements. Receive PO writes vendor info into that column
// (sometimes the bare vendor name, sometimes "Vendor: X · ..." style).
// Returns a deduped list of vendor strings ordered by recency.
export async function getRecentVendors({ limit = 25 } = {}) {
  const { data, error } = await db
    .from('inventory_movements')
    .select('vendor_invoice, created_at')
    .eq('movement_type', 'receive')
    .not('vendor_invoice', 'is', null)
    .order('created_at', { ascending: false })
    .limit(400)  // overscan; we'll dedupe client-side
  if (error) throw error
  const seen = new Set()
  const out = []
  for (const r of data || []) {
    const v = (r.vendor_invoice || '').trim()
    if (!v || seen.has(v)) continue
    seen.add(v)
    out.push(v)
    if (out.length >= limit) break
  }
  return out
}

// Insert a PR + its lines. Allocates pr_number via next_pr_number RPC.
// Returns the inserted PR row joined with its lines.
//
// status='ordered' is the "Create PO" path: the purchase already exists in
// Sage, so the request step is skipped and the row is born ordered with
// Sage's PO number (required — FiberLog never mints PO numbers), ETA, and
// approved_by/at stamped. `vendor` is a header-level convenience: it
// defaults into any line whose own vendor is blank (per-line vendor stays
// the storage — a PR can still span suppliers).
export async function createPurchaseRequest({
  dateRequested = null,
  targetLocationId = null,
  notes = null,
  lines = [],
  createdBy = null,
  status = 'pending',
  poNumber = null,
  expectedAt = null,
  approvedBy = null,
  vendor = null,
} = {}) {
  if (!createdBy) throw new Error('createdBy required')
  if (lines.length === 0) throw new Error('At least one line is required')
  if (status !== 'pending' && status !== 'ordered') {
    throw new Error('New PRs can only be created as pending or ordered')
  }
  const poNum = (poNumber || '').trim() || null
  if (status === 'ordered' && !poNum) {
    throw new Error('A PO needs its Sage PO number')
  }
  const headerVendor = (vendor || '').trim() || null

  // Build + validate the lines payload BEFORE touching the DB (backlog #47a).
  // The checks are pure — validating after the header insert used to orphan a
  // numbered, line-less PR in the list (and burn a pr_number) whenever a line
  // was missing its description or quantity.
  const linesPayload = lines.map((l, i) => ({
    ordered_position: i,
    vendor: ((l.vendor || null) && String(l.vendor).trim()) || headerVendor || null,
    quantity: Number(l.quantity || 0),
    part_id: l.part_id || null,
    item_number: (l.item_number || null) && String(l.item_number).trim() || null,
    description: (l.description || '').trim(),
    project_reason: (l.project_reason || null) && String(l.project_reason).trim() || null,
    unit_cost: l.unit_cost == null || l.unit_cost === '' ? null : Number(l.unit_cost),
    notes: (l.notes || null) && String(l.notes).trim() || null,
  }))
  for (const lp of linesPayload) {
    if (!lp.description) throw new Error('Each line needs a description')
    if (!lp.quantity || lp.quantity <= 0) throw new Error('Each line needs a quantity > 0')
  }

  // Allocate the PR number via the helper function.
  const { data: prNumData, error: prNumErr } = await db.rpc('next_pr_number')
  if (prNumErr) throw prNumErr

  const header = {
    pr_number: prNumData,
    date_requested: dateRequested || isoLocalDate(),  // local, not UTC (#45)
    target_location_id: targetLocationId || null,
    notes: notes || null,
    created_by: createdBy,
  }
  if (status === 'ordered') {
    header.status = 'ordered'
    header.po_number = poNum
    header.expected_at = expectedAt || null
    header.approved_by = approvedBy || createdBy
    header.approved_at = new Date().toISOString()
  }

  const { data: prRow, error: prErr } = await db
    .from('purchase_requests')
    .insert(header)
    .select()
    .single()
  if (prErr) throw prErr

  const { data: insertedLines, error: linesErr } = await db
    .from('purchase_request_lines')
    .insert(linesPayload.map(lp => ({ ...lp, request_id: prRow.id })))
    // Part join so a create-then-export CSV carries the Sage ID too.
    .select('*, part:parts_catalog(id, name, unit, sage_id)')
  if (linesErr) {
    // Don't leave a numbered, line-less header behind — an ordered one would
    // even surface in the Receive-PO "open POs" list. Best-effort rollback.
    await db.from('purchase_requests').delete().eq('id', prRow.id).then(() => {}, () => {})
    throw linesErr
  }

  return { ...prRow, lines: insertedLines || [] }
}

// List PRs with their line counts + totals. Filters by status; defaults
// to "active" set (pending + ordered).
export async function getPurchaseRequests({ statuses = ['pending', 'ordered', 'partial'], limit = 100 } = {}) {
  let q = db
    .from('purchase_requests')
    .select(`
      *,
      created_by_user:users!purchase_requests_created_by_fkey(id, name),
      target_location:inventory_locations!purchase_requests_target_location_id_fkey(id, name, type),
      lines:purchase_request_lines(id, quantity, unit_cost, vendor, received_qty)
    `)
    .order('created_at', { ascending: false })
    .limit(limit)
  if (statuses && statuses.length > 0) q = q.in('status', statuses)
  const { data, error } = await q
  if (error) throw error
  // Compute aggregates client-side so the UI doesn't have to.
  return (data || []).map(pr => {
    const lineCount = pr.lines?.length || 0
    let estTotal = 0
    let outstandingLines = 0
    const vendors = new Set()
    for (const l of pr.lines || []) {
      const qty = Number(l.quantity || 0)
      const uc = l.unit_cost == null ? null : Number(l.unit_cost)
      if (uc != null) estTotal += qty * uc
      if (l.vendor) vendors.add(l.vendor)
      if (qty - Number(l.received_qty || 0) > 0) outstandingLines++
    }
    return {
      ...pr,
      lineCount,
      estTotal,
      outstandingLines,
      vendors: Array.from(vendors),
    }
  })
}

// Full PR detail with lines. Used by the detail/edit sheet.
export async function getPurchaseRequest(prId) {
  if (!prId) return null
  const { data: pr, error: prErr } = await db
    .from('purchase_requests')
    .select(`
      *,
      created_by_user:users!purchase_requests_created_by_fkey(id, name),
      approved_by_user:users!purchase_requests_approved_by_fkey(id, name),
      target_location:inventory_locations!purchase_requests_target_location_id_fkey(id, name, type)
    `)
    .eq('id', prId)
    .maybeSingle()
  if (prErr) throw prErr
  if (!pr) return null
  const { data: lines, error: linesErr } = await db
    .from('purchase_request_lines')
    .select('*, part:parts_catalog(id, name, unit, sage_id)')
    .eq('request_id', prId)
    .order('ordered_position', { ascending: true, nullsFirst: false })
  if (linesErr) throw linesErr

  // Receipt history per line (receives + reversals stamped with the line
  // link since Aug 2026). Powers the "received into <bin>" readout and the
  // reversal's default source. Fail-soft: older receipts predate the link
  // and simply show no history.
  const receiptsByLine = {}
  const lineIds = (lines || []).map(l => l.id)
  if (lineIds.length > 0) {
    const { data: mv } = await db
      .from('inventory_movements')
      .select('id, movement_type, quantity, created_at, notes, from_location:inventory_locations!inventory_movements_from_location_id_fkey(id, name, type), to_location:inventory_locations!inventory_movements_to_location_id_fkey(id, name, type), purchase_request_line_id')
      .in('purchase_request_line_id', lineIds)
      .order('created_at', { ascending: true })
    for (const m of mv || []) {
      ;(receiptsByLine[m.purchase_request_line_id] ||= []).push(m)
    }
  }
  return { ...pr, lines: (lines || []).map(l => ({ ...l, receipts: receiptsByLine[l.id] || [] })) }
}

// Update PR header fields (status, vendor, po, ETA, notes, etc.).
export async function updatePurchaseRequest(prId, fields = {}) {
  if (!prId) throw new Error('prId required')
  const patch = { ...fields }
  // Stamp approved_at when status flips to ordered (procurement got it).
  if (patch.status === 'ordered' && !patch.approved_at) {
    patch.approved_at = new Date().toISOString()
  }
  const { data, error } = await db
    .from('purchase_requests')
    .update(patch)
    .eq('id', prId)
    .select()
    .single()
  if (error) throw error
  return data
}

// Replace a PR's lines. Used by the edit flow.
// Allowed while pending, or while ordered as long as NOTHING has been
// received — a rewrite would clobber received_qty, so that guard is
// load-bearing, not cosmetic. (A wrongly-typed PO is fixable until the
// first receipt, and again after a FULL reversal brings it back to 0.)
//
// Lines that still exist (the caller passes the DB id as `tempId`/`id`) are
// UPDATED in place rather than deleted+reinserted: a reversed-then-edited PO
// has receive + reversal movements linked to those line ids
// (inventory_movements.purchase_request_line_id, ON DELETE SET NULL), and a
// delete would silently strip that provenance. Removed lines are deleted,
// new lines inserted.
export async function replacePurchaseRequestLines(prId, lines = []) {
  if (!prId) throw new Error('prId required')
  if (lines.length === 0) throw new Error('At least one line is required')
  // Fail CLOSED: if this read errors, we must not fall through to the
  // rewrite — that's the received_qty clobber the gate exists for.
  const { data: pr, error: prErr } = await db
    .from('purchase_requests')
    .select('status, lines:purchase_request_lines(id, received_qty)')
    .eq('id', prId)
    .maybeSingle()
  if (prErr) throw prErr
  if (!pr) throw new Error('PR not found')
  const anyReceived = (pr.lines || []).some(l => Number(l.received_qty || 0) > 0)
  const editable = pr.status === 'pending' || (pr.status === 'ordered' && !anyReceived)
  if (!editable) {
    throw new Error('Lines can only be edited while pending, or on an ordered PO before anything is received')
  }
  const existingIds = new Set((pr.lines || []).map(l => l.id))
  const keptIds = new Set()
  const linesPayload = lines.map((l, i) => ({
    _existingId: existingIds.has(l.id || l.tempId) ? (l.id || l.tempId) : null,
    request_id: prId,
    ordered_position: i,
    vendor: (l.vendor || null) && String(l.vendor).trim() || null,
    quantity: Number(l.quantity || 0),
    part_id: l.part_id || null,
    item_number: (l.item_number || null) && String(l.item_number).trim() || null,
    description: (l.description || '').trim(),
    project_reason: (l.project_reason || null) && String(l.project_reason).trim() || null,
    unit_cost: l.unit_cost == null || l.unit_cost === '' ? null : Number(l.unit_cost),
    notes: (l.notes || null) && String(l.notes).trim() || null,
  }))
  for (const lp of linesPayload) {
    if (!lp.description) throw new Error('Each line needs a description')
    if (!lp.quantity || lp.quantity <= 0) throw new Error('Each line needs a quantity > 0')
    if (lp._existingId) {
      if (keptIds.has(lp._existingId)) throw new Error('Duplicate line id in payload')
      keptIds.add(lp._existingId)
    }
  }

  // 1) Drop lines the user removed (received_qty is 0 everywhere here, so the
  //    prl_block_received_delete trigger can't fire).
  const toDelete = [...existingIds].filter(id => !keptIds.has(id))
  if (toDelete.length > 0) {
    const { error: delErr } = await db.from('purchase_request_lines').delete().in('id', toDelete)
    if (delErr) throw delErr
  }
  // 2) Update survivors in place.
  for (const lp of linesPayload) {
    if (!lp._existingId) continue
    const { _existingId, ...fields } = lp
    const { error: upErr } = await db.from('purchase_request_lines').update(fields).eq('id', _existingId)
    if (upErr) throw upErr
  }
  // 3) Insert the new ones.
  const fresh = linesPayload.filter(lp => !lp._existingId).map(({ _existingId, ...fields }) => fields)
  if (fresh.length > 0) {
    const { error: insErr } = await db.from('purchase_request_lines').insert(fresh)
    if (insErr) throw insErr
  }
  const { data, error: readErr } = await db
    .from('purchase_request_lines')
    .select()
    .eq('request_id', prId)
    .order('ordered_position', { ascending: true })
  if (readErr) throw readErr
  return data || []
}

export async function deletePurchaseRequest(prId) {
  if (!prId) throw new Error('prId required')
  // Block delete once any stock has been received against it (backlog #47c) —
  // the receive movements' "Received from PR-x" notes reference this PR, and
  // deleting it would orphan that trail. Cancel keeps the record instead.
  const { data: recv, error: rErr } = await db
    .from('purchase_request_lines')
    .select('id')
    .eq('request_id', prId)
    .gt('received_qty', 0)
    .limit(1)
  if (rErr) throw rErr
  if (recv && recv.length > 0) {
    throw new Error('This PR has received stock — its receipts reference it, so it can\'t be deleted. Set it to Cancelled instead.')
  }
  // A fully REVERSED PR passes the received_qty check (it's back to 0) but its
  // receive + reversal movements still link to its lines
  // (purchase_request_line_id, ON DELETE SET NULL). Deleting would silently
  // strip that provenance, so any movement history also blocks delete.
  const { data: lineRows, error: lErr } = await db
    .from('purchase_request_lines').select('id').eq('request_id', prId)
  if (lErr) throw lErr
  const lineIds = (lineRows || []).map(l => l.id)
  if (lineIds.length > 0) {
    const { data: hist, error: hErr } = await db
      .from('inventory_movements').select('id').in('purchase_request_line_id', lineIds).limit(1)
    if (hErr) throw hErr
    if (hist && hist.length > 0) {
      throw new Error('This PR has receipt history (received then reversed) — it can\'t be deleted. Set it to Cancelled instead.')
    }
  }
  const { error } = await db.from('purchase_requests').delete().eq('id', prId)
  if (error) throw error
}

// Receive a single PR line — books one `receive` movement into the PR's
// target location and advances the line's running `received_qty`. Supports
// partial quantities (receive some now, the rest later) so partial vendor
// deliveries / backorders book accurately.
//
// Freeform lines (no catalog part_id) require the caller to resolve a
// `partId` first — either by linking an existing SKU or creating a new part
// (via createPart). The resolved id is persisted onto the line so it stops
// being freeform.
//
// Backed by the receive_pr_line RPC (backlog #47b): the movement insert,
// received_qty advance, and header-status recompute happen in ONE
// transaction with the line row-locked. The old JS sequence booked the
// movement before advancing the counter — a failure between the two left
// stock received with the line still "outstanding" (re-receiving
// double-booked), and two managers receiving the same line concurrently
// both passed the remaining check. created_by comes from auth.uid()
// server-side; `createdBy` is kept in the signature for call-site
// compatibility but unused.
//
// `toLocationId` optionally lands the stock at a bin inside the PR's target
// warehouse instead of warehouse-level ("unbinned") — the RPC validates it's
// the target itself or a bin whose parent is the target, and rejects
// anything else.
//
// Returns the reloaded PR (header + lines) so the caller can re-render.
export async function receivePurchaseRequestLine({ lineId, partId = null, quantity, createdBy, toLocationId = null } = {}) {  // eslint-disable-line no-unused-vars
  if (!lineId) throw new Error('lineId required')
  const qty = Number(quantity)
  if (!qty || qty <= 0) throw new Error('quantity must be > 0')

  const { data: pr, error } = await db.rpc('receive_pr_line', {
    p_line_id: lineId,
    p_quantity: qty,
    p_part_id: partId || null,
    p_to_location_id: toLocationId || null,
  })
  if (error) throw error
  // RPC returns the header row; reload with lines joined for the sheet.
  return getPurchaseRequest(pr.id)
}

// Reverse (part of) a receipt on a PR line — "credit it back to the PO".
// Atomic RPC `reverse_pr_line_receipt`: books an `adjust` OUT of
// fromLocationId (must be the PR's Deliver-to or a bin under it, with enough
// on hand — the RPC blocks rather than driving a bin negative), lowers the
// line's received_qty, and recomputes the header status (everything back to
// 0 → 'ordered', which re-unlocks the lines). Reason is required — it's the
// audit trail in the movement notes. Sage never sees receives or adjusts, so
// the pair nets to zero there. Returns the reloaded PR.
export async function reversePurchaseRequestLineReceipt({ lineId, quantity, fromLocationId, reason } = {}) {
  if (!lineId) throw new Error('lineId required')
  const qty = Number(quantity)
  if (!qty || qty <= 0) throw new Error('quantity must be > 0')
  if (!fromLocationId) throw new Error('fromLocationId required')
  if (!String(reason || '').trim()) throw new Error('A reason is required')

  const { data: pr, error } = await db.rpc('reverse_pr_line_receipt', {
    p_line_id: lineId,
    p_quantity: qty,
    p_from_location_id: fromLocationId,
    p_reason: String(reason).trim(),
  })
  if (error) throw error
  return getPurchaseRequest(pr.id)
}

// Receive all *remaining* catalog lines on a PR in one shot (the bulk
// convenience action). Loops the per-line receive for every line that has a
// part_id and still has quantity outstanding. Freeform lines can't be
// auto-received (no SKU) — they're returned in `skippedFreeform` so the UI
// can prompt the manager to link/create a part and receive them one-by-one.
//
// Returns: { linesReceived: int, skippedFreeform: array }
export async function markPurchaseRequestReceived(prId, { createdBy, toLocationId = null } = {}) {
  if (!prId) throw new Error('prId required')
  if (!createdBy) throw new Error('createdBy required')

  const pr = await getPurchaseRequest(prId)
  if (!pr) throw new Error('PR not found')
  if (pr.status === 'received') throw new Error('PR is already received')
  if (!pr.target_location_id) {
    throw new Error('PR has no "Deliver to" location set — open the PR and pick one before receiving')
  }

  const skippedFreeform = []
  let linesReceived = 0
  for (const l of pr.lines || []) {
    const remaining = Number(l.quantity || 0) - Number(l.received_qty || 0)
    if (remaining <= 0) continue                         // already fully received
    if (!l.part_id) { skippedFreeform.push(l); continue } // freeform → manual resolve
    // Each call re-reads the line, so looping stays consistent. Status is
    // recomputed inside, so by the last line the PR settles to received.
    await receivePurchaseRequestLine({ lineId: l.id, quantity: remaining, createdBy, toLocationId })
    linesReceived++
  }

  return { linesReceived, skippedFreeform }
}

// Build a CSV that matches Utah Broadband's PR spreadsheet column order
// so purchasing can paste directly into their template.
export function buildPurchaseRequestCsv(pr) {
  const headers = [
    'PR Number', 'Date Requested', 'Deliver To', 'Requested By',
    'Vendor', 'Qty', 'Item #', 'Sage ID', 'Description', 'Project/Reason',
    'Unit Price', 'Line Total',
  ]
  const csvField = v => {
    if (v == null) return ''
    const s = String(v)
    if (s.includes(',') || s.includes('"') || s.includes('\n')) {
      return '"' + s.replace(/"/g, '""') + '"'
    }
    return s
  }
  const deliverTo = pr.target_location?.name || ''
  const requestedBy = pr.created_by_user?.name || ''
  const lines = [headers.map(csvField).join(',')]
  for (const l of pr.lines || []) {
    const qty = Number(l.quantity || 0)
    const uc = l.unit_cost == null ? null : Number(l.unit_cost)
    const lineTotal = uc == null ? '' : (qty * uc).toFixed(2)
    const row = [
      pr.pr_number || '',
      pr.date_requested || '',
      deliverTo,
      requestedBy,
      l.vendor || '',
      qty,
      l.item_number || l.part_id || '',
      l.part?.sage_id || '',
      l.description || '',
      l.project_reason || '',
      uc == null ? '' : uc.toFixed(2),
      lineTotal,
    ]
    lines.push(row.map(csvField).join(','))
  }
  // UTF-8 BOM so Excel reads accented characters / em-dashes correctly.
  return '﻿' + lines.join('\n')
}

// Plaintext email body — manager copies to clipboard and pastes into
// whichever mail client.
export function buildPurchaseRequestEmail(pr) {
  const deliverTo = pr.target_location?.name || '—'
  const requestedBy = pr.created_by_user?.name || '—'
  const dateRequested = pr.date_requested || ''
  const fmt$ = n => n == null ? '—' : '$' + Number(n).toFixed(2)

  let subtotal = 0
  let anyUnknownCost = false
  const lineRows = (pr.lines || []).map(l => {
    const qty = Number(l.quantity || 0)
    const uc = l.unit_cost == null ? null : Number(l.unit_cost)
    const total = uc == null ? null : qty * uc
    if (uc == null) anyUnknownCost = true
    else subtotal += total
    return {
      vendor: l.vendor || '—',
      qty,
      item: l.item_number || l.part_id || '',
      desc: l.description || '',
      reason: l.project_reason || '',
      unit$: fmt$(uc),
      total$: fmt$(total),
    }
  })
  // Pad columns for readable plaintext alignment.
  const widths = {
    vendor: Math.max(8, ...lineRows.map(r => r.vendor.length)),
    qty: Math.max(3, ...lineRows.map(r => String(r.qty).length)),
    item: Math.max(8, ...lineRows.map(r => r.item.length)),
    desc: Math.max(20, ...lineRows.map(r => r.desc.length)),
    reason: Math.max(8, ...lineRows.map(r => r.reason.length)),
    unit$: Math.max(8, ...lineRows.map(r => r.unit$.length)),
    total$: Math.max(10, ...lineRows.map(r => r.total$.length)),
  }
  const pad = (s, w, right = false) => {
    const str = String(s)
    if (str.length >= w) return str
    const padding = ' '.repeat(w - str.length)
    return right ? padding + str : str + padding
  }
  const head = `  ${pad('Vendor', widths.vendor)}  ${pad('Qty', widths.qty, true)}  ${pad('Item #', widths.item)}  ${pad('Description', widths.desc)}  ${pad('Project/Reason', widths.reason)}  ${pad('Unit $', widths.unit$, true)}  ${pad('Line Total', widths.total$, true)}`
  const sep = '  ' + '─'.repeat(head.length - 2)
  const body = lineRows.map(r =>
    `  ${pad(r.vendor, widths.vendor)}  ${pad(r.qty, widths.qty, true)}  ${pad(r.item, widths.item)}  ${pad(r.desc, widths.desc)}  ${pad(r.reason, widths.reason)}  ${pad(r.unit$, widths.unit$, true)}  ${pad(r.total$, widths.total$, true)}`
  ).join('\n')

  return [
    `Purchase Request ${pr.pr_number}`,
    `Date requested: ${dateRequested}`,
    `Deliver to: ${deliverTo}`,
    `Requested by: ${requestedBy}`,
    pr.notes ? `Notes: ${pr.notes}` : '',
    '',
    head,
    sep,
    body,
    sep,
    `${' '.repeat(head.length - widths.total$ - 12)}Subtotal:  ${pad(fmt$(subtotal), widths.total$, true)}`,
    `${' '.repeat(head.length - widths.total$ - 12)}Total:     ${pad(fmt$(subtotal), widths.total$, true)}`,
    anyUnknownCost ? '\nNote: One or more lines have no unit price; fill in before sending.' : '',
  ].filter(Boolean).join('\n')
}

// ─── FOUND-INVENTORY INTAKE REQUESTS (backlog #19) ───────────────────────────
//
// A crew member physically holding a part the system doesn't show files a
// PENDING request — NO stock moves yet. A manager approves it (approve_intake_
// request RPC) which books a `receive` movement into a warehouse and, for parts
// not yet in the catalog, creates a draft part inside the RPC (crew can't write
// parts_catalog or receive/adjust movements — that's why this is gated through
// approval, not record_crew_movement). Reject carries a reason.

// Create a pending intake request. RLS scopes the insert to the caller
// (requested_by = auth.uid()). For a part already in the catalog pass `partId`;
// for one that isn't, pass `isDraft:true` + the draft fields and the part is
// materialized (is_active=false) when the manager approves.
export async function createIntakeRequest({
  partId = null, isDraft = false,
  draftName = null, draftUnit = null, draftDepartment = null, draftMaterialGroup = null,
  quantity, targetLocationId, reason = null, requestedBy = null,
  intakeKind = 'found',   // 'found' | 'field_return' — decides receipt_kind + refurb-twin booking on approval
} = {}) {
  if (!requestedBy) throw new Error('requestedBy required')
  if (!targetLocationId) throw new Error('Pick a destination warehouse')
  if (!['found', 'field_return'].includes(intakeKind)) throw new Error('Bad intake kind')
  const qty = Number(quantity)
  if (!qty || qty <= 0) throw new Error('Quantity must be greater than 0')
  if (!partId && !isDraft) throw new Error('Pick a part or add a new one')
  if (isDraft && !String(draftName || '').trim()) throw new Error('New part needs a name')

  const { data, error } = await db
    .from('inventory_intake_requests')
    .insert({
      part_id: partId || null,
      is_draft: !!isDraft,
      draft_name: isDraft ? String(draftName).trim() : null,
      draft_unit: isDraft ? (String(draftUnit || 'ea').trim() || 'ea') : null,
      draft_department: isDraft ? (String(draftDepartment || '').trim() || null) : null,
      draft_material_group: isDraft ? (String(draftMaterialGroup || '').trim() || null) : null,
      quantity: qty,
      target_location_id: targetLocationId,
      reason: (reason || '').trim() || null,
      requested_by: requestedBy,
      intake_kind: intakeKind,
    })
    .select()
    .single()
  if (error) throw error
  return data
}

// ─── RECEIPT KINDS + REFURB TWINS ────────────────────────────────────────────
// Why stock arrived. Lives on `receive` rows only (DB CHECK). `purchase` is
// the trigger default so every legacy writer is covered; the others are set
// explicitly by their one flow. Keep in sync with the DB CHECK constraint
// (which also still tolerates 'decommission' — never written; site
// decommission is accounting-only and recovered gear is a field return).
export const RECEIPT_KINDS = {
  purchase:     { label: 'Purchase',      short: 'PO',      hint: 'Vendor delivery / purchase order' },
  field_return: { label: 'Field return',  short: 'RETURN',  hint: 'Pulled from a customer or site — booked onto the refurbished twin' },
  found:        { label: 'Found',         short: 'FOUND',   hint: 'Crew-reported found inventory' },
  seed:         { label: 'Seed',          short: 'SEED',    hint: 'One-time BoxHero baseline' },
}
export function receiptKindLabel(kind) {
  return RECEIPT_KINDS[kind]?.label || (kind ? String(kind) : '')
}

// The refurbished twin of a part, if the catalog has one. A twin is a real
// part with `refurb_of = parent.id` and `sage_id = <parent sage_id>_R`;
// field returns book onto it so a used unit never re-enters stock as new.
export function refurbTwinOf(partId, parts) {
  if (!partId || !Array.isArray(parts)) return null
  return parts.find(p => p.refurb_of === partId && p.is_active !== false) || null
}
// Parent SKUs that already have an active refurbished twin — gates the
// "→ Refurb" row buttons so they only show where a conversion can land
// without minting (a few dozen rows at most).
export async function getPartIdsWithRefurbTwin() {
  const { data, error } = await db
    .from('parts_catalog')
    .select('refurb_of')
    .not('refurb_of', 'is', null)
    .eq('is_active', true)
  if (error) throw error
  return new Set((data || []).map(r => r.refurb_of))
}
// The fields createRefurbTwin copies onto the twin. Callers like the
// location stock list only carry a slim parts_catalog join (no sage_id), and
// minting from that would drop the _R Sage ID.
export async function getPartForRefurb(partId) {
  const { data, error } = await db
    .from('parts_catalog')
    .select('id, name, unit, department, material_group, sage_id, refurb_of, is_active')
    .eq('id', partId)
    .maybeSingle()
  if (error) throw error
  return data || null
}
export async function getRefurbTwin(partId) {
  if (!partId) return null
  const { data, error } = await db
    .from('parts_catalog')
    // department / material_group / attributes are here because Receive PO's
    // "edit attrs" panel seeds from whatever this returns and then writes the
    // whole column back — a twin fetched without its attributes bag would have
    // it (created_via stamp included) blanked on the next save.
    .select('id, name, unit, sage_id, refurb_of, is_active, department, material_group, attributes')
    .eq('refurb_of', partId)
    .eq('is_active', true)
    .maybeSingle()
  if (error) throw error
  return data || null
}
// Mint the twin for a parent. SKU = parent + '-R', Sage ID = parent's + '_R'
// (only when the parent has one — accounting creates the _R item, we just
// mirror the convention). Same unit/department/material_group as the parent.
export async function createRefurbTwin(parent, { created_via = null } = {}) {
  if (!parent?.id) throw new Error('Parent part required')
  if (parent.refurb_of) throw new Error(`${parent.id} is already a refurbished twin`)
  return createPart({
    id: `${parent.id}-R`,
    name: `${parent.name} (Refurbished)`,
    unit: parent.unit,
    department: parent.department,
    material_group: parent.material_group,
    sage_id: parent.sage_id ? `${parent.sage_id}_R` : null,
    refurb_of: parent.id,
    is_active: true,
    created_via,
  })
}

// List intake requests (manager queue). Defaults to pending. Joins the
// requester, destination location, and (when set) the catalog part.
export async function getIntakeRequests({ statuses = ['pending'], limit = 200 } = {}) {
  let q = db
    .from('inventory_intake_requests')
    .select(`
      *,
      requested_by_user:users!inventory_intake_requests_requested_by_fkey(id, name, initials),
      reviewed_by_user:users!inventory_intake_requests_reviewed_by_fkey(id, name),
      target_location:inventory_locations!inventory_intake_requests_target_location_id_fkey(id, name, type),
      part:parts_catalog!inventory_intake_requests_part_id_fkey(id, name, unit, is_active)
    `)
    .order('created_at', { ascending: false })
    .limit(limit)
  if (statuses && statuses.length > 0) q = q.in('status', statuses)
  const { data, error } = await q
  if (error) throw error
  return data || []
}

// Approve → books the receive movement (+ creates the draft part if needed),
// transactionally + idempotently inside the RPC. Manager identity comes from
// auth.uid() server-side. Mirrors approveSubmission's wrapper shape.
export async function approveIntakeRequest(id, note = null) {
  const { data, error } = await db.rpc('approve_intake_request', {
    p_request_id: id,
    p_note: note || null,
  })
  if (error) throw error
  return data
}

// Reject with an optional reason. No stock moves.
export async function rejectIntakeRequest(id, note = null) {
  const { data, error } = await db.rpc('reject_intake_request', {
    p_request_id: id,
    p_note: note || null,
  })
  if (error) throw error
  return data
}

// ─── FOOTAGE TYPE → PART MAP ──────────────────────────────────────────────────
//
// Ties a crew footage "type" pick (fiber strand count / conduit size) to the
// canonical parts_catalog SKU that footage should consume. The crew workspace
// resolves the selected fiberCount / conduitSize + footage into an entry_parts
// row at submit; approve_submission then auto-deducts it like any other part.
// Manager-curated (staff write). Mirrors the sonar_fiber_value_map pattern.

// Returns { fiber: { '144ct': { partId, name, unit } }, conduit: { '2"': {…} } }.
export async function getFootageTypePartMap() {
  const { data, error } = await db
    .from('footage_type_part_map')
    .select('kind, type_value, part_id, part:parts_catalog!footage_type_part_map_part_id_fkey(id, name, unit)')
  if (error) throw error
  // Seed every known kind so "no mappings curated yet" reads as {} rather than
  // undefined — the picker and FootageMapSheet both index into these directly.
  const out = Object.fromEntries(Object.keys(FOOTAGE_TYPE_VALUES).map(k => [k, {}]))
  for (const r of data || []) {
    if (!out[r.kind]) out[r.kind] = {}
    out[r.kind][r.type_value] = {
      partId: r.part_id,
      name: r.part?.name || r.part_id,
      unit: r.part?.unit || 'ft',
    }
  }
  return out
}

// Upsert one mapping (kind = 'fiber' | 'conduit' | 'strand'). Staff-only via RLS.
export async function setFootageTypePart(kind, typeValue, partId) {
  const { data: { user } } = await db.auth.getUser()
  const { error } = await db
    .from('footage_type_part_map')
    .upsert(
      { kind, type_value: typeValue, part_id: partId, updated_by: user?.id || null },
      { onConflict: 'kind,type_value' }
    )
  if (error) throw error
}

// Remove a mapping (reverts that type to footage-only, no material).
export async function clearFootageTypePart(kind, typeValue) {
  const { error } = await db
    .from('footage_type_part_map')
    .delete()
    .eq('kind', kind)
    .eq('type_value', typeValue)
  if (error) throw error
}
