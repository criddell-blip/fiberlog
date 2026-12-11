// Unit tests for the pure logic in lib/inventory.js that the app actually
// runs on money paths:
//   • validateMovement — client mirror of the DB movement_endpoints_valid
//     CHECK; every movement entry point funnels through it.
//   • isExportableMovement / buildSageCsv — the Sage Intacct export builder
//     (what accounting ultimately receives).
// The async DB helpers are deliberately untested here — they're thin
// PostgREST queries with no local logic worth mocking.
import { describe, it, expect } from 'vitest'
import {
  jobTypeSourceKey,
  validateMovement,
  isExportableMovement,
  findCancelledReversalPairs,
  sageExportableMovements,
  buildSageCsv,
  sageWarehouseName,
  sageItemId,
  movementEffectiveDate,
  buildLocationQtyMaps,
  buildCountedAdjustPayloads,
  buildSplitVariancePayloads,
  aggregateDeductions,
  isFiberCustomerColumn,
  pickFiberCustomerColumn,
  isConsumedLocationType,
  locationTypeLabel,
  foldStockSummary,
  foldStockTotalsByPart,
  foldNegativeStockByPart,
  consumptionSource,
  movementAccountId,
  movementSourceOverride,
  movementBypassedTruck,
  consumptionCustomer,
} from './inventory'

// ─── Region buckets are consumed, not on hand ────────────────────────────────
// job_site rows are the per-project consumption ledger. If any rollup ever
// blends them back into "on hand", the Stock/Parts tabs overstate what's on
// the shelf by everything the crews have ever used (Aug 2026).

describe('isConsumedLocationType / locationTypeLabel', () => {
  it('only job_site is consumed', () => {
    expect(isConsumedLocationType('job_site')).toBe(true)
    for (const t of ['warehouse', 'bin', 'truck', 'group', 'vendor', 'scrap', undefined, null]) {
      expect(isConsumedLocationType(t), String(t)).toBe(false)
    }
  })

  it('renders job_site as "Region" and falls back to the raw token', () => {
    expect(locationTypeLabel('job_site')).toBe('Region')
    expect(locationTypeLabel('job_site', { plural: true })).toBe('Regions')
    expect(locationTypeLabel('truck')).toBe('Truck')
    expect(locationTypeLabel('mystery')).toBe('mystery')
    expect(locationTypeLabel(undefined)).toBe('')
  })
})

describe('foldStockSummary', () => {
  const pc = { id: 'SKU-1', name: 'Lag bolt', unit: 'ea', category: 'Hardware', is_active: true }
  const row = (loc, quantity, part = 'SKU-1') => ({ part_id: part, quantity, parts_catalog: { ...pc, id: part, name: part === 'SKU-1' ? 'Lag bolt' : 'Zip tie' }, location: { type: loc } })

  it('keeps region qty out of total and reports it as consumed', () => {
    const [r] = foldStockSummary([row('warehouse', 40), row('truck', 10), row('job_site', 1200)])
    expect(r.total).toBe(50)
    expect(r.consumed).toBe(1200)
    expect(r.locationCount).toBe(2)  // usable spots only
  })

  it('still lists a part that only has consumption history (total 0)', () => {
    const [r] = foldStockSummary([row('job_site', 300)])
    expect(r).toMatchObject({ total: 0, consumed: 300, locationCount: 0 })
  })

  it('treats a missing location join as usable (never silently drops stock)', () => {
    const [r] = foldStockSummary([{ part_id: 'SKU-1', quantity: 7, parts_catalog: pc }])
    expect(r.total).toBe(7)
    expect(r.consumed).toBe(0)
  })

  it('drops zero rows, keeps negatives in total, sorts by name', () => {
    const out = foldStockSummary([row('warehouse', 0), row('truck', -3), row('warehouse', 5, 'SKU-2')])
    expect(out.map(r => r.part_id)).toEqual(['SKU-1', 'SKU-2'])
    expect(out[0].total).toBe(-3)
  })
})

describe('foldStockTotalsByPart', () => {
  it('sums usable locations only', () => {
    const m = foldStockTotalsByPart([
      { part_id: 'A', quantity: 5, location: { type: 'warehouse' } },
      { part_id: 'A', quantity: 2, location: { type: 'bin' } },
      { part_id: 'A', quantity: 900, location: { type: 'job_site' } },
      { part_id: 'B', quantity: 1, location: { type: 'job_site' } },
    ])
    expect(m.get('A')).toBe(7)
    expect(m.has('B')).toBe(false)
  })

  // The Sep 2026 strand case: 40,200 in the Yard bin, −17,036 on the crew
  // group truck, On Hand showed 23,164 and nobody could see why. The totals
  // fold deliberately keeps netting (that IS the honest usable number); the
  // negative fold is what makes the hole visible beside it.
  it('nets negative usable locations into the total', () => {
    const m = foldStockTotalsByPart([
      { part_id: 'STRAND', quantity: 40200, location: { type: 'bin' } },
      { part_id: 'STRAND', quantity: -17036, location: { type: 'group' } },
    ])
    expect(m.get('STRAND')).toBe(23164)
  })
})

describe('foldNegativeStockByPart', () => {
  it('reports the absolute shortfall + count per part, usable locations only', () => {
    const m = foldNegativeStockByPart([
      { part_id: 'STRAND', quantity: 40200, location: { type: 'bin' } },
      { part_id: 'STRAND', quantity: -17036, location: { type: 'group' } },
      { part_id: 'STRAND', quantity: -1, location: { type: 'truck' } },
      { part_id: 'DROP', quantity: -5, location: { type: 'job_site' } },  // region: not stock
      { part_id: 'OK', quantity: 0, location: { type: 'truck' } },        // zero is not negative
      { part_id: 'OK', quantity: 3, location: { type: 'bin' } },
    ])
    expect(m.get('STRAND')).toEqual({ count: 2, qty: 17037 })
    expect(m.has('DROP')).toBe(false)
    expect(m.has('OK')).toBe(false)
  })

  it('is empty when nothing is below zero', () => {
    expect(foldNegativeStockByPart([{ part_id: 'A', quantity: 1, location: { type: 'bin' } }]).size).toBe(0)
    expect(foldNegativeStockByPart(null).size).toBe(0)
  })
})

// ─── buildCountedAdjustPayloads ──────────────────────────────────────────────
// "Counted total" adjust mode (backlog #38) — absolute count → ±delta adjusts.
// These payloads book real stock corrections, so every shape must satisfy
// validateMovement's one-sided adjust rules.

describe('buildCountedAdjustPayloads', () => {
  const LOC = 'loc-1'

  it('books a positive delta as a to-only adjust that passes validateMovement', () => {
    const { payloads, skipped } = buildCountedAdjustPayloads(
      [{ part_id: 'P1', unit: 'ea', counted: 10 }], { P1: 7 }, LOC, { createdBy: 'u1' })
    expect(skipped).toBe(0)
    expect(payloads).toHaveLength(1)
    const p = payloads[0]
    expect(p.movement_type).toBe('adjust')
    expect(p.quantity).toBe(3)
    expect(p.to_location_id).toBe(LOC)
    expect(p.from_location_id).toBeUndefined()
    expect(p.created_by).toBe('u1')
    expect(() => validateMovement(p)).not.toThrow()
  })

  it('books a negative delta as a from-only adjust with abs quantity', () => {
    const { payloads } = buildCountedAdjustPayloads(
      [{ part_id: 'P1', unit: 'ft', counted: 2 }], { P1: 9 }, LOC)
    const p = payloads[0]
    expect(p.quantity).toBe(7)
    expect(p.from_location_id).toBe(LOC)
    expect(p.to_location_id).toBeUndefined()
    expect(p.unit).toBe('ft')
    expect(() => validateMovement(p)).not.toThrow()
  })

  it('treats a part missing from the system map as system 0 (zero rows are dropped upstream)', () => {
    const { payloads } = buildCountedAdjustPayloads(
      [{ part_id: 'P-absent', counted: 4 }], {}, LOC)
    expect(payloads[0].quantity).toBe(4)
    expect(payloads[0].to_location_id).toBe(LOC)
  })

  it('handles a NEGATIVE system qty (over-drawn location): counted 2 vs sys -3 books +5', () => {
    const { payloads } = buildCountedAdjustPayloads(
      [{ part_id: 'P1', counted: 2 }], { P1: -3 }, LOC)
    expect(payloads[0].quantity).toBe(5)
    expect(payloads[0].to_location_id).toBe(LOC)
    expect(payloads[0].notes).toContain('system had -3')
  })

  it('skips matching counts and reports them (all-match → empty payloads)', () => {
    const { payloads, skipped } = buildCountedAdjustPayloads(
      [{ part_id: 'P1', counted: 5 }, { part_id: 'P2', counted: 0 }],
      { P1: 5 }, LOC)  // P2 absent = 0, counted 0 → match
    expect(payloads).toHaveLength(0)
    expect(skipped).toBe(2)
  })

  it('accepts a Map for systemQtyByPartId', () => {
    const { payloads } = buildCountedAdjustPayloads(
      [{ part_id: 'P1', counted: 1 }], new Map([['P1', 6]]), LOC)
    expect(payloads[0].quantity).toBe(5)
    expect(payloads[0].from_location_id).toBe(LOC)
  })

  it('writes the self-documenting Reconcile-style note with the noteBase prefix', () => {
    const { payloads } = buildCountedAdjustPayloads(
      [{ part_id: 'P1', counted: 8 }], { P1: 3 }, LOC, { noteBase: 'Spot count 2026-08-25' })
    expect(payloads[0].notes).toBe('Spot count 2026-08-25 — counted 8, system had 3')
  })

  it('rejects a negative or non-numeric counted value', () => {
    expect(() => buildCountedAdjustPayloads([{ part_id: 'P1', counted: -1 }], {}, LOC)).toThrow(/zero or more/)
    expect(() => buildCountedAdjustPayloads([{ part_id: 'P1', counted: 'x' }], {}, LOC)).toThrow(/zero or more/)
  })

  it('rejects a missing counted location', () => {
    expect(() => buildCountedAdjustPayloads([{ part_id: 'P1', counted: 1 }], {}, null)).toThrow(/counted location/)
  })
})

// ─── buildLocationQtyMaps ────────────────────────────────────────────────────
// Feeds the part-aware location pickers ("has this part · N on hand").

describe('buildLocationQtyMaps', () => {
  it('keys top-level locations under their own id in both maps', () => {
    const { byId, byTop } = buildLocationQtyMaps([
      { locationId: 'WH', parentLocationId: null, qty: 10 },
    ])
    expect(byId.get('WH')).toBe(10)
    expect(byTop.get('WH')).toBe(10)
  })

  it('rolls a bin up to its parent in byTop but keeps its own id in byId', () => {
    const { byId, byTop } = buildLocationQtyMaps([
      { locationId: 'BIN1', parentLocationId: 'WH', qty: 24 },
      { locationId: 'WH', parentLocationId: null, qty: 6 },
    ])
    expect(byId.get('BIN1')).toBe(24)
    expect(byId.get('WH')).toBe(6)          // warehouse-own (unbinned) stays separate
    expect(byTop.get('WH')).toBe(30)        // own + bin rollup
    expect(byTop.has('BIN1')).toBe(false)
  })

  it('sums duplicate locationIds (multi-part callers)', () => {
    const { byId } = buildLocationQtyMaps([
      { locationId: 'TRUCK', parentLocationId: null, qty: 3 },
      { locationId: 'TRUCK', parentLocationId: null, qty: 4 },
    ])
    expect(byId.get('TRUCK')).toBe(7)
  })

  it('drops zero, negative, and non-numeric quantities', () => {
    const { byId, byTop } = buildLocationQtyMaps([
      { locationId: 'A', parentLocationId: null, qty: 0 },
      { locationId: 'B', parentLocationId: null, qty: -48 },  // negative-stock truck
      { locationId: 'C', parentLocationId: null, qty: 'nope' },
      { locationId: 'D', parentLocationId: null, qty: 2 },
    ])
    expect(byId.size).toBe(1)
    expect(byTop.size).toBe(1)
    expect(byId.get('D')).toBe(2)
  })

  it('tolerates empty and null input', () => {
    expect(buildLocationQtyMaps([]).byId.size).toBe(0)
    expect(buildLocationQtyMaps(null).byTop.size).toBe(0)
  })
})

// ─── validateMovement ────────────────────────────────────────────────────────

describe('validateMovement', () => {
  const ok = (movement_type, from_location_id, to_location_id) =>
    expect(() => validateMovement({ movement_type, from_location_id, to_location_id }))
      .not.toThrow()
  const bad = (movement_type, from_location_id, to_location_id, msgRe) =>
    expect(() => validateMovement({ movement_type, from_location_id, to_location_id }))
      .toThrow(msgRe)

  it('rejects unknown movement types', () => {
    bad('teleport', 'L1', 'L2', /Unknown movement type "teleport"/)
    bad(undefined, 'L1', 'L2', /Unknown movement type/)
  })

  it('receive: to-only', () => {
    ok('receive', null, 'WH')
    bad('receive', 'WH', null, /Receive needs a destination/)
    bad('receive', 'A', 'B', /Receive needs a destination/)
    bad('receive', null, null, /Receive needs a destination/)
  })

  it('issue: from-only', () => {
    ok('issue', 'TRUCK', null)
    bad('issue', null, 'WH', /Issue needs a source/)
    bad('issue', 'A', 'B', /Issue needs a source/)
    bad('issue', null, null, /Issue needs a source/)
  })

  it('scrap: from-only', () => {
    ok('scrap', 'TRUCK', null)
    bad('scrap', null, 'WH', /Scrap needs a source/)
    bad('scrap', 'A', 'B', /Scrap needs a source/)
    bad('scrap', null, null, /Scrap needs a source/)
  })

  it('transfer: both endpoints, and they must differ', () => {
    ok('transfer', 'WH', 'TRUCK')
    bad('transfer', 'WH', null, /Transfer needs both/)
    bad('transfer', null, 'TRUCK', /Transfer needs both/)
    bad('transfer', null, null, /Transfer needs both/)
    bad('transfer', 'SAME', 'SAME', /must be different/)
  })

  it('return: both endpoints, and they must differ', () => {
    ok('return', 'TRUCK', 'WH')
    bad('return', 'TRUCK', null, /Return needs both/)
    bad('return', null, 'WH', /Return needs both/)
    bad('return', null, null, /Return needs both/)
    bad('return', 'SAME', 'SAME', /must be different/)
  })

  it('adjust: exactly one side (positive → to-only, negative → from-only)', () => {
    ok('adjust', null, 'WH')   // positive adjustment
    ok('adjust', 'WH', null)   // negative adjustment
    bad('adjust', 'A', 'B', /one-sided/)
    bad('adjust', null, null, /either a source .* or destination/)
  })
})

// ─── Sage export: fixtures ───────────────────────────────────────────────────

const WAREHOUSE = { id: 'wh1', name: 'Main Warehouse', type: 'warehouse', parent_location_id: null }
const WAREHOUSE2 = { id: 'wh2', name: 'North Warehouse', type: 'warehouse', parent_location_id: null }
const BIN_A = { id: 'binA', name: 'A-01', type: 'bin', parent_location_id: 'wh1' }
const BIN_B = { id: 'binB', name: 'B-02', type: 'bin', parent_location_id: 'wh1' }
const BIN_OTHER = { id: 'binC', name: 'C-01', type: 'bin', parent_location_id: 'wh2' }
const TRUCK1 = { id: 'tr1', name: 'Francisco Molina', type: 'truck', parent_location_id: null }
const TRUCK2 = { id: 'tr2', name: 'Edgar Molina', type: 'truck', parent_location_id: null }
// A shared group is a truck for every consumption purpose (crews load from it,
// auto-deduct draws from it) — the export filter must treat it identically.
const GROUP = { id: 'grp1', name: 'Contractor - RNS', type: 'group', parent_location_id: null }
const BUCKET = { id: 'js1', name: 'Heber', type: 'job_site', parent_location_id: null, project_id: 'p1' }

const PART = { id: 'SKU-1', name: 'Lag Bolt', unit: 'ea', department: 'Hardware' }

let seq = 0
function mv(overrides = {}) {
  seq++
  return {
    id: `00000000-0000-0000-0000-${String(seq).padStart(12, '0')}`,
    movement_type: 'transfer',
    quantity: 5,
    unit: 'ea',
    unit_cost: null,
    notes: '',
    created_at: '2026-06-15T10:30:00.000Z',
    occurred_at: null,
    submission_id: null,
    part: PART,
    from_location: TRUCK1,
    to_location: BUCKET,
    phase: null,
    ...overrides,
  }
}

// Minimal quoted-field-aware CSV line parser for assertions.
function parseCsvLine(line) {
  const out = []
  let cur = ''
  let inQ = false
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    if (inQ) {
      if (c === '"' && line[i + 1] === '"') { cur += '"'; i++ }
      else if (c === '"') inQ = false
      else cur += c
    } else if (c === '"') inQ = true
    else if (c === ',') { out.push(cur); cur = '' }
    else cur += c
  }
  out.push(cur)
  return out
}

const HEADERS = [
  'TRANSACTIONTYPE', 'DATE', 'REFERENCENO', 'LINE', 'ITEMID', 'ITEMDESC',
  'QUANTITY', 'UNIT', 'PRICE', 'FROM_WAREHOUSE', 'FROM_BIN', 'TO_WAREHOUSE', 'TO_BIN',
  'PROJECTID', 'CLASSID', 'DEPARTMENTID', 'VENDORID', 'MEMO',
  'FIBERLOG_MOVEMENT_ID',
]
const col = name => HEADERS.indexOf(name)

function csvRows(csv) {
  return csv.split('\n').slice(1).map(parseCsvLine)
}

// ─── isExportableMovement ────────────────────────────────────────────────────

describe('isExportableMovement', () => {
  it('always excludes adjust (FiberLog-internal count corrections)', () => {
    expect(isExportableMovement(mv({ movement_type: 'adjust', from_location: null, to_location: WAREHOUSE }))).toBe(false)
    expect(isExportableMovement(mv({ movement_type: 'adjust', from_location: WAREHOUSE, to_location: null }))).toBe(false)
  })

  it('always excludes staging → staging handoffs (truck ↔ truck, truck ↔ group)', () => {
    expect(isExportableMovement(mv({ from_location: TRUCK1, to_location: TRUCK2 }))).toBe(false)
    expect(isExportableMovement(mv({ from_location: TRUCK1, to_location: GROUP }))).toBe(false)
    expect(isExportableMovement(mv({ from_location: GROUP, to_location: TRUCK1 }))).toBe(false)
    // Even when staging traffic is opted back in — a handoff is never Sage's business.
    expect(isExportableMovement(mv({ from_location: GROUP, to_location: TRUCK1 }), { includeStaging: true })).toBe(false)
  })

  it('excludes movements that never leave a warehouse (bin↔bin, bin↔parent)', () => {
    expect(isExportableMovement(mv({ from_location: BIN_A, to_location: BIN_B }))).toBe(false)
    expect(isExportableMovement(mv({ from_location: WAREHOUSE, to_location: BIN_A }))).toBe(false)
    expect(isExportableMovement(mv({ from_location: BIN_A, to_location: WAREHOUSE }))).toBe(false)
  })

  it('keeps inter-warehouse transfers (different parent warehouses)', () => {
    expect(isExportableMovement(mv({ from_location: WAREHOUSE, to_location: WAREHOUSE2 }))).toBe(true)
    expect(isExportableMovement(mv({ from_location: BIN_A, to_location: BIN_OTHER }))).toBe(true)
  })

  // POs are received straight into Sage and only then entered here, so Sage
  // already carries the purchase — exporting it again double-counts it.
  it('always excludes receives (Sage books purchases from the PO)', () => {
    const recv = mv({ movement_type: 'receive', from_location: null, to_location: WAREHOUSE })
    expect(isExportableMovement(recv)).toBe(false)
    expect(isExportableMovement(recv, { includeStaging: true })).toBe(false)
    // Into a bin rather than warehouse level — same answer.
    expect(isExportableMovement(mv({ movement_type: 'receive', from_location: null, to_location: BIN_A }))).toBe(false)
  })

  // The 660 BoxHero opening-stock rows are receives. Before the receive guard
  // they were exportable, so any range covering Jun 3 2026 would have pushed
  // ~430k units into Sage as purchases. This is the guard against that.
  it('excludes the one-time BoxHero seed receives', () => {
    expect(isExportableMovement(mv({
      movement_type: 'receive',
      from_location: null,
      to_location: WAREHOUSE,
      notes: 'BoxHero seed · Warehouse',
    }))).toBe(false)
  })

  // A field return is a used unit booked onto its refurbished twin (Sage
  // UB…_R). No PO / AP invoice exists, so it's the one receive Sage can only
  // learn about from us — but only when accounting has opted in.
  it('exports a field_return receive ONLY with includeFieldReturns; never purchases/found/seed', () => {
    const fr = mv({ movement_type: 'receive', receipt_kind: 'field_return', from_location: null, to_location: BIN_A })
    expect(isExportableMovement(fr)).toBe(false)
    expect(isExportableMovement(fr, { includeFieldReturns: true })).toBe(true)
    expect(isExportableMovement(fr, { includeFieldReturns: true, includeStaging: true })).toBe(true)
    for (const kind of ['purchase', 'found', 'seed', null]) {
      const r = mv({ movement_type: 'receive', receipt_kind: kind, from_location: null, to_location: WAREHOUSE })
      expect(isExportableMovement(r, { includeFieldReturns: true })).toBe(false)
    }
    const rows = csvRows(buildSageCsv([fr, mv({ movement_type: 'receive', receipt_kind: 'purchase', from_location: null, to_location: WAREHOUSE })], { includeFieldReturns: true }))
    expect(rows).toHaveLength(1)
    expect(rows[0][col('TRANSACTIONTYPE')]).toBe('Inventory Receipt')
    expect(rows[0][col('VENDORID')]).toBe('')
  })

  it('keeps consumption transfers, issues, and scraps — from trucks AND groups', () => {
    expect(isExportableMovement(mv({ from_location: TRUCK1, to_location: BUCKET }))).toBe(true)
    expect(isExportableMovement(mv({ from_location: GROUP, to_location: BUCKET }))).toBe(true)
    // issue/scrap have no destination — the old strict branch's unconditional
    // `toType !== 'job_site'` test used to drop these. Regression guard.
    expect(isExportableMovement(mv({ movement_type: 'issue', from_location: TRUCK1, to_location: null }))).toBe(true)
    expect(isExportableMovement(mv({ movement_type: 'scrap', from_location: TRUCK1, to_location: null }))).toBe(true)
    expect(isExportableMovement(mv({ movement_type: 'scrap', from_location: GROUP, to_location: null }))).toBe(true)
  })

  // The Sep 2026 owner report: "consumption is showing any transaction from a
  // location to a group". Loads and returns are staging, never consumption —
  // and a group is staging exactly like a truck.
  it('drops crew loads and returns by default — truck and group alike — keeps auto-deduct', () => {
    const cases = [
      mv({ from_location: WAREHOUSE, to_location: TRUCK1 }),                      // load
      mv({ from_location: BIN_A, to_location: TRUCK1 }),                          // load from bin
      mv({ from_location: BIN_A, to_location: GROUP }),                           // load into a group (the reported leak)
      mv({ from_location: WAREHOUSE, to_location: GROUP }),
      mv({ movement_type: 'return', from_location: TRUCK1, to_location: WAREHOUSE }),
      mv({ movement_type: 'return', from_location: GROUP, to_location: BIN_A }),
      mv({ from_location: GROUP, to_location: WAREHOUSE }),                       // unload booked as transfer
      mv({ from_location: TRUCK1, to_location: BIN_A }),
    ]
    for (const c of cases) expect(isExportableMovement(c), JSON.stringify(c)).toBe(false)
    expect(isExportableMovement(mv({ from_location: TRUCK1, to_location: BUCKET }))).toBe(true)
    expect(isExportableMovement(mv({ from_location: GROUP, to_location: BUCKET }))).toBe(true)
    // A consumption reversal (bucket → truck) stays visible to accounting.
    expect(isExportableMovement(mv({ from_location: BUCKET, to_location: GROUP }))).toBe(true)
  })

  it('includeStaging opts loads and returns back in (the pre-Sep-2026 default)', () => {
    const loadout = mv({ from_location: BIN_A, to_location: GROUP })
    const ret = mv({ movement_type: 'return', from_location: TRUCK1, to_location: WAREHOUSE })
    expect(isExportableMovement(loadout, { includeStaging: true })).toBe(true)
    expect(isExportableMovement(ret, { includeStaging: true })).toBe(true)
  })
})

// ─── Cancelled reversal pairs ────────────────────────────────────────────────
// A reversal and the booking it undoes, both headed for the same Sage file,
// are left out together (owner, Sep 2026). Everything short of an exact mirror
// must stay in the file — this is a money path.

describe('findCancelledReversalPairs / sageExportableMovements', () => {
  // Real-uuid ids: the marker regex only accepts a full uuid.
  const pair = (origOver = {}, revOver = {}) => {
    const orig = mv({ quantity: 1, from_location: TRUCK1, to_location: BUCKET, ...origOver })
    const rev = mv({
      quantity: 1, from_location: BUCKET, to_location: TRUCK1,
      notes: `Reversal: duplicate ONT [reversal:${orig.id}]`, ...revOver,
    })
    return { orig, rev }
  }

  it('drops a reversal and its original when both are in the same file', () => {
    const { orig, rev } = pair()
    const other = mv()
    const { rows, cancelledIds } = sageExportableMovements([orig, other, rev])
    expect(rows.map(r => r.id)).toEqual([other.id])
    expect(cancelledIds.sort()).toEqual([orig.id, rev.id].sort())
    const csv = csvRows(buildSageCsv([orig, other, rev]))
    expect(csv).toHaveLength(1)
    expect(csv[0][HEADERS.indexOf('FIBERLOG_MOVEMENT_ID')]).toBe(other.id)
  })

  it('keeps a lone reversal whose original is not in the file (already sent to Sage)', () => {
    const { rev } = pair()
    expect(findCancelledReversalPairs([rev]).size).toBe(0)
    expect(sageExportableMovements([rev]).rows).toHaveLength(1)
  })

  it('keeps both when the original was exported in an earlier batch', () => {
    const { orig, rev } = pair({ exported_at: '2026-08-31T00:00:00Z', export_batch_id: 'batch-1' })
    expect(findCancelledReversalPairs([orig, rev]).size).toBe(0)
  })

  it('still cancels on a re-issue when both rows sit in the same batch', () => {
    const { orig, rev } = pair({ export_batch_id: 'batch-2' }, { export_batch_id: 'batch-2' })
    expect(findCancelledReversalPairs([orig, rev]).size).toBe(2)
  })

  it('keeps both on a partial reversal, a different part, or un-mirrored endpoints', () => {
    const partial = pair({ quantity: 3 }, { quantity: 1 })
    expect(findCancelledReversalPairs([partial.orig, partial.rev]).size).toBe(0)
    const otherPart = pair({}, { part: { ...PART, id: 'SKU-2' } })
    expect(findCancelledReversalPairs([otherPart.orig, otherPart.rev]).size).toBe(0)
    const otherTruck = pair({}, { to_location: TRUCK2 })
    expect(findCancelledReversalPairs([otherTruck.orig, otherTruck.rev]).size).toBe(0)
  })

  it('lets one reversal cancel an original; a second reversal exports', () => {
    const { orig, rev } = pair()
    const rev2 = mv({ quantity: 1, from_location: BUCKET, to_location: TRUCK1, notes: `[reversal:${orig.id}]` })
    const { rows, cancelledIds } = sageExportableMovements([orig, rev, rev2])
    expect(cancelledIds).toHaveLength(2)
    expect(rows.map(r => r.id)).toEqual([rev2.id])
  })

  it('ignores reclass markers and plain notes', () => {
    const orig = mv()
    const reclass = mv({ from_location: BUCKET, to_location: { ...BUCKET, id: 'js2', name: 'Heber - Service' }, notes: `Reclass: fix job [reclass:${orig.id}]` })
    expect(findCancelledReversalPairs([orig, reclass]).size).toBe(0)
    expect(findCancelledReversalPairs([]).size).toBe(0)
    expect(findCancelledReversalPairs(null).size).toBe(0)
  })
})

// ─── buildSageCsv ────────────────────────────────────────────────────────────

describe('buildSageCsv', () => {
  const MEMO_COL = HEADERS.indexOf('MEMO')

  it('appends [no-value] to MEMO for depreciated parts, preserving existing notes', () => {
    const csv = buildSageCsv([mv({ part: { ...PART, is_depreciated: true }, notes: 'field pull' })])
    expect(parseCsvLine(csv.split('\n')[1])[MEMO_COL]).toBe('field pull [no-value]')
  })

  it('emits [no-value] even when notes is null (the marker must never be dropped)', () => {
    const csv = buildSageCsv([mv({ part: { ...PART, is_depreciated: true }, notes: null })])
    expect(parseCsvLine(csv.split('\n')[1])[MEMO_COL]).toBe('[no-value]')
  })

  it('leaves MEMO untouched for non-depreciated parts (back-compat, incl. vendor-prefixed notes)', () => {
    const csv = buildSageCsv([mv({ notes: 'Vendor: Graybar' })])
    expect(parseCsvLine(csv.split('\n')[1])[MEMO_COL]).toBe('Vendor: Graybar')
  })

  it('emits the 19 Sage columns in the documented order', () => {
    const csv = buildSageCsv([mv()])
    expect(csv.split('\n')[0]).toBe(HEADERS.join(','))
    expect(parseCsvLine(csv.split('\n')[1])).toHaveLength(19)
  })

  it('maps movement types to Sage transaction types', () => {
    // No receive row here — receives are filtered before the type map is
    // consulted, so 'Inventory Receipt' is unreachable by design. The
    // truck → warehouse return is staging, so it only reaches the type map
    // with includeStaging on.
    const rows = csvRows(buildSageCsv([
      mv({ movement_type: 'transfer', from_location: TRUCK1, to_location: BUCKET }),
      mv({ movement_type: 'return', from_location: TRUCK1, to_location: WAREHOUSE }),
      mv({ movement_type: 'issue', from_location: TRUCK1, to_location: null }),
      mv({ movement_type: 'scrap', from_location: TRUCK1, to_location: null }),
    ], { includeStaging: true }))
    expect(rows.map(r => r[col('TRANSACTIONTYPE')])).toEqual([
      'Inventory Transfer',
      'Inventory Transfer', // return also exports as a transfer
      'Inventory Issue',
      'Inventory Adjustment', // scrap
    ])
  })

  it('writes the parent warehouse for a bin endpoint (loads to a truck, moves to an outside location)', () => {
    const binA = { ...BIN_A, parent_name: 'Main Warehouse' }
    const binOther = { ...BIN_OTHER, parent_name: 'North Warehouse' }
    const vendor = { id: 'v1', name: 'Corning RMA', type: 'vendor', parent_location_id: null }
    const rows = csvRows(buildSageCsv([
      mv({ movement_type: 'transfer', from_location: binA, to_location: TRUCK1 }),
      mv({ movement_type: 'transfer', from_location: binA, to_location: vendor }),
      mv({ movement_type: 'transfer', from_location: binA, to_location: binOther }),
    ], { includeStaging: true }))
    expect(rows.map(r => [r[col('FROM_WAREHOUSE')], r[col('FROM_BIN')], r[col('TO_WAREHOUSE')], r[col('TO_BIN')]])).toEqual([
      ['Main Warehouse', 'A-01', 'Francisco Molina', ''],
      ['Main Warehouse', 'A-01', 'Corning RMA', ''],
      ['Main Warehouse', 'A-01', 'North Warehouse', 'C-01'],
    ])
    // Header row carries the new column in the same position the rows use.
    expect(buildSageCsv([]).split(',')).toEqual(HEADERS)
  })

  it('sageWarehouseName: bin → parent name, else own name, blank when unknown', () => {
    expect(sageWarehouseName({ ...BIN_A, parent_name: 'Main Warehouse' })).toBe('Main Warehouse')
    expect(sageWarehouseName(BIN_A)).toBe('')
    expect(sageWarehouseName(TRUCK1)).toBe('Francisco Molina')
    expect(sageWarehouseName(null)).toBe('')
  })

  it('emits no row at all for a receive, and does not consume a LINE number', () => {
    const rows = csvRows(buildSageCsv([
      mv({ movement_type: 'receive', from_location: null, to_location: WAREHOUSE }),
      mv({ movement_type: 'transfer', from_location: TRUCK1, to_location: BUCKET }),
    ]))
    expect(rows).toHaveLength(1)
    expect(rows[0][col('TRANSACTIONTYPE')]).toBe('Inventory Transfer')
    // LINE restarts at 1 — the skipped receive must not leave a gap.
    expect(rows[0][col('LINE')]).toBe('1')
  })

  it('dates by the effective work date: occurred_at wins over created_at, YYYY-MM-DD', () => {
    const rows = csvRows(buildSageCsv([
      mv({ occurred_at: '2026-06-01T08:00:00.000Z', created_at: '2026-07-02T12:00:00.000Z' }),
      mv({ occurred_at: null, created_at: '2026-06-15T10:30:00.000Z' }),
    ]))
    expect(rows[0][col('DATE')]).toBe('2026-06-01')
    expect(rows[1][col('DATE')]).toBe('2026-06-15')
  })

  it('numbers LINE over included rows only (exclusions leave no gap)', () => {
    const rows = csvRows(buildSageCsv([
      mv({ from_location: TRUCK1, to_location: BUCKET }),
      mv({ from_location: TRUCK1, to_location: TRUCK2 }), // excluded
      mv({ movement_type: 'adjust', from_location: null, to_location: WAREHOUSE }), // excluded
      mv({ from_location: TRUCK1, to_location: BUCKET }),
    ]))
    expect(rows).toHaveLength(2)
    expect(rows.map(r => r[col('LINE')])).toEqual(['1', '2'])
  })

  it('builds REFERENCENO from submission when present, movement id otherwise', () => {
    const rows = csvRows(buildSageCsv([
      mv({ submission_id: 'abcdef12-3456-7890-aaaa-bbbbbbbbbbbb' }),
      mv({ id: '12345678-dead-beef-0000-000000000000', submission_id: null }),
    ]))
    expect(rows[0][col('REFERENCENO')]).toBe('SUB-abcdef12')
    expect(rows[1][col('REFERENCENO')]).toBe('MV-12345678')
  })

  it('fills item, qty, unit and falls back to the part unit', () => {
    const rows = csvRows(buildSageCsv([
      mv({ quantity: 7, unit: 'ft' }),
      mv({ unit: null, part: { ...PART, unit: 'lb' } }),
      mv({ unit: null, part: { ...PART, unit: null } }),
    ]))
    expect(rows[0][col('ITEMID')]).toBe('SKU-1')
    expect(rows[0][col('ITEMDESC')]).toBe('Lag Bolt')
    expect(rows[0][col('QUANTITY')]).toBe('7')
    expect(rows[0][col('UNIT')]).toBe('ft')
    expect(rows[1][col('UNIT')]).toBe('lb')
    expect(rows[2][col('UNIT')]).toBe('ea') // final fallback
  })

  // ITEMID is what Sage keys on. The catalog's sage_id is a cross-reference
  // ADDED next to the SKU (the SKU stays the FiberLog key); when it's absent
  // the SKU still ships so an unmapped part is visible rather than dropped.
  it('ITEMID prefers the part sage_id and falls back to the SKU', () => {
    const rows = csvRows(buildSageCsv([
      mv({ part: { ...PART, sage_id: 'UB000042' } }),
      mv({ part: { ...PART, sage_id: null } }),
      mv({ part: { ...PART, sage_id: '' } }),
    ]))
    expect(rows[0][col('ITEMID')]).toBe('UB000042')
    expect(rows[0][col('ITEMDESC')]).toBe('Lag Bolt') // description unchanged
    expect(rows[1][col('ITEMID')]).toBe('SKU-1')
    expect(rows[2][col('ITEMID')]).toBe('SKU-1')
    expect(sageItemId({ id: 'SKU-9', sage_id: 'UB000001' })).toBe('UB000001')
    expect(sageItemId({ id: 'SKU-9' })).toBe('SKU-9')
    expect(sageItemId(null)).toBe('')
  })

  it('is bin-aware on the destination: TO_WAREHOUSE blank, TO_BIN set', () => {
    const rows = csvRows(buildSageCsv([
      mv({ from_location: WAREHOUSE2, to_location: BIN_A }),
    ]))
    expect(rows[0][col('TO_WAREHOUSE')]).toBe('')
    expect(rows[0][col('TO_BIN')]).toBe('A-01')
    expect(rows[0][col('FROM_WAREHOUSE')]).toBe('North Warehouse')
  })

  it('derives PROJECTID/CLASSID from the phase, falling back to the job_site bucket', () => {
    const phased = mv({
      phase: { id: 'ph1', name: 'Phase 2', project_id: 'p1', project: { id: 'p1', name: 'Heber' } },
      to_location: WAREHOUSE2, from_location: WAREHOUSE,
    })
    const bucketed = mv({ phase: null, from_location: TRUCK1, to_location: BUCKET })
    const neither = mv({ phase: null, from_location: WAREHOUSE, to_location: WAREHOUSE2 })
    const rows = csvRows(buildSageCsv([phased, bucketed, neither]))
    expect(rows[0][col('PROJECTID')]).toBe('Heber')
    expect(rows[0][col('CLASSID')]).toBe('Phase 2')
    expect(rows[1][col('PROJECTID')]).toBe('Heber') // bucket name fallback
    expect(rows[1][col('CLASSID')]).toBe('')
    expect(rows[2][col('PROJECTID')]).toBe('')
  })

  // VENDORID is retained only to keep the 19-column layout (and Sage's saved
  // import mapping) stable. Vendors attach exclusively to receives, and those
  // no longer export, so it can never be populated. Asserted so nobody
  // "restores" the parse and starts emitting vendors again.
  it('leaves VENDORID blank — vendors only exist on receives, which never export', () => {
    const rows = csvRows(buildSageCsv([
      mv({ notes: 'Vendor: Graybar' }),                                   // transfer
      mv({ movement_type: 'issue', from_location: TRUCK1, to_location: null, notes: 'Vendor: Graybar | inv 123' }),
    ]))
    expect(rows).toHaveLength(2)
    expect(rows.map(r => r[col('VENDORID')])).toEqual(['', ''])
  })

  // PRICE is dormant-by-DATA, not dead-by-code: unit_cost is type-agnostic and
  // simply happens to be null on every non-receive today. Guards against
  // someone "tidying" it to a hardcoded '' alongside VENDORID — it starts
  // working again for free the day a transfer carries a cost.
  it('still emits PRICE when a non-receive carries a unit_cost', () => {
    const rows = csvRows(buildSageCsv([
      mv({ unit_cost: 3.5, from_location: TRUCK1, to_location: BUCKET }),
    ]))
    expect(rows[0][col('PRICE')]).toBe('3.5')
  })

  it('CSV-escapes fields containing commas and quotes', () => {
    const rows = csvRows(buildSageCsv([
      mv({
        notes: 'auto-deduct: 5x "Lag Bolt", approved',
        part: { ...PART, name: 'Bolt, Machine 1/2' },
      }),
    ]))
    expect(rows[0][col('ITEMDESC')]).toBe('Bolt, Machine 1/2')
    expect(rows[0][col('MEMO')]).toBe('auto-deduct: 5x "Lag Bolt", approved')
    expect(rows[0]).toHaveLength(19) // escaping kept the column count intact
  })

  it('returns a header-only CSV for an empty movement list', () => {
    expect(buildSageCsv([])).toBe(HEADERS.join(','))
  })

  it('forwards opts to the exclusion filter (includeStaging)', () => {
    const loadout = mv({ from_location: WAREHOUSE, to_location: TRUCK1 })
    expect(csvRows(buildSageCsv([loadout]))).toHaveLength(0)
    expect(csvRows(buildSageCsv([loadout], { includeStaging: true }))).toHaveLength(1)
  })
})

// ─── movementEffectiveDate ───────────────────────────────────────────────────

describe('movementEffectiveDate', () => {
  it('prefers occurred_at, falls back to created_at, then null', () => {
    expect(movementEffectiveDate({ occurred_at: 'A', created_at: 'B' })).toBe('A')
    expect(movementEffectiveDate({ occurred_at: null, created_at: 'B' })).toBe('B')
    expect(movementEffectiveDate({})).toBe(null)
    expect(movementEffectiveDate(null)).toBe(null)
  })
})

describe('aggregateDeductions (negative-stock pre-flight)', () => {
  const mv = (part_id, from_location_id, quantity, extra = {}) =>
    ({ part_id, from_location_id, quantity, ...extra })

  it('sums several lines that hit the SAME part+location', () => {
    // The case that matters: each line alone may be affordable while the
    // batch as a whole overdraws the location.
    const out = aggregateDeductions([
      mv('P1', 'L1', 5),
      mv('P1', 'L1', 7),
      mv('P1', 'L2', 3),
    ])
    expect(out).toEqual({ 'P1|L1': 12, 'P1|L2': 3 })
  })

  it('ignores rows with no source — receives and positive adjusts', () => {
    expect(aggregateDeductions([
      { part_id: 'P1', to_location_id: 'L1', quantity: 50 },            // receive
      { part_id: 'P1', from_location_id: null, quantity: 10 },          // positive adjust
    ])).toEqual({})
  })

  it('ignores non-positive and unparseable quantities', () => {
    expect(aggregateDeductions([
      mv('P1', 'L1', 0),
      mv('P1', 'L1', -5),
      mv('P1', 'L1', null),
      mv('P1', 'L1', 'abc'),
    ])).toEqual({})
  })

  it('coerces numeric strings, as the sheets hand them over', () => {
    expect(aggregateDeductions([mv('P1', 'L1', '90'), mv('P1', 'L1', '9')]))
      .toEqual({ 'P1|L1': 99 })
  })

  it('skips rows missing a part id', () => {
    expect(aggregateDeductions([{ from_location_id: 'L1', quantity: 5 }])).toEqual({})
  })

  it('keeps different parts at one location apart', () => {
    expect(aggregateDeductions([mv('P1', 'L1', 2), mv('P2', 'L1', 3)]))
      .toEqual({ 'P1|L1': 2, 'P2|L1': 3 })
  })

  it('survives empty/missing input', () => {
    expect(aggregateDeductions([])).toEqual({})
    expect(aggregateDeductions(undefined)).toEqual({})
    expect(aggregateDeductions([null, undefined])).toEqual({})
  })
})

// ─── fiber-jobs customer column ─────────────────────────────────────────────
// Guards the material-column filter, which is ALLOW-BY-DEFAULT. A false
// positive here silently drops a real material column out of the consumption
// ledger, so the "must NOT match" cases matter more than the matches.

// The fiber-jobs report as it ships today — no customer column.
const FIBER_HEADERS_TODAY = [
  'Job | Address on Completion', 'Job Type | Name', 'Job | Completion Notes',
  'box used', 'Drop type/length', 'length of flat used', 'other equip used',
  'Account | ID', 'User | Username', 'Job | Completion Date time',
  'Pushable fiber', 'Project',
]

describe('pickFiberCustomerColumn', () => {
  it('returns null for the report as it ships today', () => {
    expect(pickFiberCustomerColumn(FIBER_HEADERS_TODAY)).toBe(null)
  })

  it('finds Current Assignee once Sonar adds it', () => {
    expect(pickFiberCustomerColumn([...FIBER_HEADERS_TODAY, 'Current Assignee']))
      .toBe('Current Assignee')
  })

  it('prefers Current Assignee over Customer when both are present', () => {
    expect(pickFiberCustomerColumn(['Customer', 'Current Assignee']))
      .toBe('Current Assignee')
  })

  it('matches case-insensitively and preserves the original header casing', () => {
    expect(pickFiberCustomerColumn([...FIBER_HEADERS_TODAY, 'CURRENT ASSIGNEE']))
      .toBe('CURRENT ASSIGNEE')
  })

  it('handles empty / missing input', () => {
    expect(pickFiberCustomerColumn([])).toBe(null)
    expect(pickFiberCustomerColumn()).toBe(null)
  })
})

describe('isFiberCustomerColumn', () => {
  it('matches the expected customer headers', () => {
    for (const h of ['Current Assignee', 'Assignee', 'Customer', 'Customer Name', 'Account | Name']) {
      expect(isFiberCustomerColumn(h), h).toBe(true)
    }
  })

  // The whole point of anchoring the regex: these are real or plausible
  // material columns in this report's naming style. Matching one would make
  // its materials silently vanish from the ledger.
  it('does NOT match material columns that merely contain a customer-ish word', () => {
    for (const h of ['customer equipment used', 'customer drop installed', 'box used', 'other equip used', 'Pushable fiber']) {
      expect(isFiberCustomerColumn(h), h).toBe(false)
    }
  })

  it('does NOT match known identity columns or empty input', () => {
    for (const h of ['Account | ID', 'Project', 'User | Username', '', '   ', null, undefined]) {
      expect(isFiberCustomerColumn(h), String(h)).toBe(false)
    }
  })
})

// ─── Sonar consumption classifiers ───────────────────────────────────────────
// These decide how the combined per-account report joins the two Sonar import
// families and which rows count as "bypassed the truck" — parse bugs here
// misattribute real consumption, so pin the exact note recipes both importers
// write (SonarImportSheet / FiberJobsImportSheet apply paths).

describe('movementAccountId', () => {
  it('prefers the stamped column over any marker', () => {
    expect(movementAccountId({
      sonar_account_id: '141658',
      notes: 'Sonar fiber-jobs: Fiber Install · 1 MAIN ST · [sonar_jobs:999999_2026-08-27_fiber_install]',
    })).toBe('141658')
  })

  it('parses the account out of a fiber-jobs marker', () => {
    expect(movementAccountId({
      notes: 'Sonar fiber-jobs: Fiber Install · 1 MAIN ST · Drop type/length: 100 · [sonar_jobs:140932_2026-04-29_fiber_install]',
    })).toBe('140932')
  })

  it('parses the account out of a composite asset fallback marker', () => {
    expect(movementAccountId({
      notes: 'Sonar install · 2026-06-24 08:00 · Jane Doe · HEBER · [sonar:9981-2026-06-24 08:00]',
    })).toBe('9981')
  })

  it('returns null for a pure item-id asset marker (no account there)', () => {
    expect(movementAccountId({
      notes: 'Sonar install · 2026-08-27 14:23 · Noah Garland · PARK CITY · [sonar:93178]',
    })).toBeNull()
  })

  it('returns null for crew rows / missing notes', () => {
    expect(movementAccountId({ notes: 'Auto-deduct on approval' })).toBeNull()
    expect(movementAccountId({})).toBeNull()
    expect(movementAccountId(null)).toBeNull()
  })
})

describe('movementSourceOverride / movementBypassedTruck', () => {
  it('reads the [src:] token (both families write it since Sep 2026)', () => {
    const m = { notes: 'Sonar install · 2026-08-27 08:54 · Rhys Louis · PARK CITY · source: Warehouse · [src:Main Warehouse] · Sonar project: Pinebrook → Park City / Pinebrook · [sonar:103179]' }
    expect(movementSourceOverride(m)).toBe('Main Warehouse')
    expect(movementBypassedTruck(m)).toBe(true)
  })

  it('falls back to the asset sheet\'s legacy `source:` prose, stopping at the separator', () => {
    const m = { notes: 'Sonar install · 2026-08-27 08:54 · Rhys Louis · PARK CITY · source: Warehouse · Sonar project: Pinebrook → Park City / Pinebrook · [sonar:103179]' }
    expect(movementSourceOverride(m)).toBe('Warehouse')
    expect(movementBypassedTruck(m)).toBe(true)
  })

  it('legacy fiber-jobs rows: consumed_by NULL means a mapped source', () => {
    const m = {
      notes: 'Sonar fiber-jobs: Fiber Install · 1 MAIN ST · [sonar_jobs:140932_2026-04-29_fiber_install]',
      consumed_by_user_id: null,
    }
    expect(movementSourceOverride(m)).toBeNull()
    expect(movementBypassedTruck(m)).toBe(true)
  })

  it('fiber-jobs rows with an attributed consumer came off their own truck', () => {
    expect(movementBypassedTruck({
      notes: 'Sonar fiber-jobs: Fiber Install · 1 MAIN ST · [sonar_jobs:140932_2026-04-29_fiber_install]',
      consumed_by_user_id: 'user-1',
    })).toBe(false)
  })

  it('crew/other rows with NULL consumed_by are NOT bypasses', () => {
    expect(movementBypassedTruck({ notes: 'Auto-deduct on approval', consumed_by_user_id: null })).toBe(false)
    expect(movementBypassedTruck({})).toBe(false)
  })

  it('asset rows sourced from the tech\'s own truck are not bypasses', () => {
    const m = {
      notes: 'Sonar install · 2026-08-27 14:23 · Noah Garland · PARK CITY · Sonar project: Snyderville → Park City / Snyderville · [sonar:93178]',
      consumed_by_user_id: 'user-1',
    }
    expect(movementSourceOverride(m)).toBeNull()
    expect(movementBypassedTruck(m)).toBe(false)
  })
})

describe('consumptionCustomer', () => {
  it('asset family: customer is the segment after the date', () => {
    expect(consumptionCustomer({
      notes: 'Sonar install · 2026-08-27 14:23 · Noah Garland · PARK CITY · [sonar:93178]',
    })).toBe('Noah Garland')
  })

  it('asset family: tolerates a missing date segment', () => {
    expect(consumptionCustomer({
      notes: 'Sonar install · Noah Garland · PARK CITY · [sonar:93178]',
    })).toBe('Noah Garland')
  })

  it('fiber family: the job address stands in for the customer', () => {
    expect(consumptionCustomer({
      notes: 'Sonar fiber-jobs: Fiber Install · 932 CUTTER LN, PARK CITY, UT 84098 · Drop type/length: 150 · [sonar_jobs:141658_2026-08-27_fiber_install]',
    })).toBe('932 CUTTER LN, PARK CITY, UT 84098')
  })

  it('crew rows have no customer', () => {
    expect(consumptionCustomer({ notes: 'Auto-deduct on approval' })).toBeNull()
    expect(consumptionCustomer({})).toBeNull()
  })
})

describe('consumptionSource (regression pin)', () => {
  it('classifies the three families', () => {
    expect(consumptionSource({ notes: 'x [sonar_jobs:1_2026-01-01_t]' })).toBe('fiber-sonar')
    expect(consumptionSource({ notes: 'x [sonar:123]' })).toBe('field-tech-sonar')
    expect(consumptionSource({ notes: 'Auto-deduct' })).toBe('crew/other')
    expect(consumptionSource({})).toBe('crew/other')
  })
})

// ─── buildSplitVariancePayloads ─────────────────────────────────────────────
// Reconcile's "Split…" booking — must match resolve_count_resolution p_splits.

describe('buildSplitVariancePayloads', () => {
  const base = { partId: 'P1', unit: 'ea', locationId: 'BIN', notes: 'n', createdBy: 'u' }

  it('a loss splits into transfers out + an adjust for the rest', () => {
    const p = buildSplitVariancePayloads({ ...base, diff: -16, splits: [{ locationId: 'JACO', qty: 3 }, { locationId: 'TARYN', qty: '1' }] })
    expect(p).toEqual([
      { part_id: 'P1', unit: 'ea', notes: 'n', created_by: 'u', movement_type: 'transfer', quantity: 3, from_location_id: 'BIN', to_location_id: 'JACO' },
      { part_id: 'P1', unit: 'ea', notes: 'n', created_by: 'u', movement_type: 'transfer', quantity: 1, from_location_id: 'BIN', to_location_id: 'TARYN' },
      { part_id: 'P1', unit: 'ea', notes: 'n', created_by: 'u', movement_type: 'adjust', quantity: 12, from_location_id: 'BIN', to_location_id: null },
    ])
  })

  it('a gain pulls from the splits; fully covered means no adjust', () => {
    const p = buildSplitVariancePayloads({ ...base, diff: 4, splits: [{ locationId: 'A', qty: 4 }] })
    expect(p).toHaveLength(1)
    expect(p[0]).toMatchObject({ movement_type: 'transfer', quantity: 4, from_location_id: 'A', to_location_id: 'BIN' })
  })

  it('no splits = the plain one-sided adjust', () => {
    expect(buildSplitVariancePayloads({ ...base, diff: 5 })).toEqual([
      { part_id: 'P1', unit: 'ea', notes: 'n', created_by: 'u', movement_type: 'adjust', quantity: 5, from_location_id: null, to_location_id: 'BIN' },
    ])
  })

  it('refuses splits over the difference, empty lines, or the counted location itself', () => {
    expect(() => buildSplitVariancePayloads({ ...base, diff: -2, splits: [{ locationId: 'A', qty: 3 }] })).toThrow(/only 2/)
    expect(() => buildSplitVariancePayloads({ ...base, diff: -2, splits: [{ locationId: '', qty: 1 }] })).toThrow(/location and a quantity/)
    expect(() => buildSplitVariancePayloads({ ...base, diff: -2, splits: [{ locationId: 'BIN', qty: 1 }] })).toThrow(/counted location/)
  })

  it('every payload passes validateMovement', () => {
    for (const m of buildSplitVariancePayloads({ ...base, diff: -6, splits: [{ locationId: 'A', qty: 2 }] })) {
      expect(() => validateMovement(m)).not.toThrow()
    }
  })

  it('0.1 + 0.2 covers a 0.3 difference exactly (matches SQL numeric)', () => {
    const p = buildSplitVariancePayloads({ ...base, diff: -0.5, splits: [{ locationId: 'A', qty: 0.1 }, { locationId: 'B', qty: 0.2 }] })
    expect(p.at(-1)).toMatchObject({ movement_type: 'adjust', quantity: 0.2 })
    expect(buildSplitVariancePayloads({ ...base, diff: -0.3, splits: [{ locationId: 'A', qty: 0.1 }, { locationId: 'B', qty: 0.2 }] })).toHaveLength(2)
  })
})

describe('jobTypeSourceKey', () => {
  it('prefixes, uppercases and collapses whitespace so Sonar spelling drift still matches', () => {
    expect(jobTypeSourceKey('R&S Contractor Drop')).toBe('JOBTYPE:R&S CONTRACTOR DROP')
    expect(jobTypeSourceKey('  CornerStone   contractor Drop ')).toBe('JOBTYPE:CORNERSTONE CONTRACTOR DROP')
  })
  it('returns empty for a blank job type (never matches a stored key)', () => {
    expect(jobTypeSourceKey('')).toBe('')
    expect(jobTypeSourceKey(null)).toBe('')
  })
})
