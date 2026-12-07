import { z } from "zod"
import { alignmentCoverageSchema, identifierSchema } from "./interface-schemas.mjs"

export const RETRIEVAL_LIMIT = Object.freeze({ DEFAULT: 20, MAX: 100, PAGE_BYTES: 131072, VALUE_BYTES: 32768, PREVIEW_CHARACTERS: 1000 })
export const RESOURCE_KINDS = Object.freeze(["dns-record", "zone-setting", "ruleset", "ruleset-rule", "email-rule"])
export const FACET_CATEGORIES = Object.freeze([
  "Zone", "Zone settings", "DNS records", "DNSSEC", "Email", "Email routes", "Email DNS specification",
  "Rulesets", "Ruleset rules", "Redirects", "Rate limiting", "Zone aliases", "Workers routes",
  "Legacy firewall view", "IP access rules", "Health checks", "Load balancers", "Logpush jobs",
  "Waiting rooms", "Web3 hostnames", "Performance", "Security", "TLS", "Snippets", "TLS inventory",
])
const page = {
  cursor: z.string().min(1).max(2048).optional()
    .describe("Use nextCursor from the preceding page with the same filters, view, and limit. Restart if the revision changed"),
  limit: z.number().int().min(1).max(RETRIEVAL_LIMIT.MAX).default(RETRIEVAL_LIMIT.DEFAULT)
    .describe("Maximum items in this page. The response size limit can shorten it"),
}
const view = {
  view: z.enum(["summary", "full"]).default("summary")
    .describe("Choose compact summaries or bounded details"),
}
const search = z.string().trim().min(1).max(256).optional()
const path = z.array(z.string().max(256)).max(20).default([]).describe("Exact object keys or array indexes inside the selected record; empty selects the record")
export const retrievalInputSchemas = Object.freeze({
  "activity-list": z.strictObject({
    ...page,
    ...view,
    zoneId: identifierSchema.optional().describe("Only activity whose plans involve this exact zone ID"),
    status: z.enum(["pending", "verified", "write-failed", "verification-failed"]).optional()
      .describe("Exact recorded operation status"),
    after: z.iso.datetime({ offset: true }).optional().describe("Exclusive lower bound on activity start time, with timezone"),
    before: z.iso.datetime({ offset: true }).optional().describe("Exclusive upper bound on activity start time, with timezone"),
  }).refine((input) => !input.after || !input.before || Date.parse(input.after) < Date.parse(input.before), "after must precede before"),
  "activity-get": z.strictObject({ id: identifierSchema.describe("Exact activity ID from list_activity"), path }),
  "policy-list": z.strictObject({
    ...page,
    ...view,
    zoneId: identifierSchema.optional().describe("Match policies whose saved group includes this exact zone ID or covers all zones"),
    groupId: identifierSchema.optional().describe("Exact saved Fleet intent group ID"),
    category: search.describe("Exact policy facet category"),
    search: search.describe("Case-insensitive substring of policy ID, name, facet category, key, or label"),
  }),
  "policy-get": z.strictObject({ id: identifierSchema.describe("Exact saved policy ID from list_fleet_policies"), path }),
  "zone-list": z.strictObject({
    ...page,
    name: search.describe("Exact Cloudflare zone name"),
    search: search.describe("Case-insensitive substring of zone ID or name"),
  }),
  "resource-list": z.strictObject({
    ...page,
    ...view,
    kind: z.enum(RESOURCE_KINDS).describe("Select one Cloudflare resource family to read"),
    zoneId: identifierSchema.describe("Exact Cloudflare zone ID from list_zones"),
    id: identifierSchema.optional().describe("Exact ID of the selected resource kind"),
    rulesetId: identifierSchema.optional().describe("Exact parent ruleset ID. Available with kind ruleset-rule"),
    path: path.describe("Exact object keys or array indexes inside the resource. A nonempty path requires an exact id and full view"),
    name: search.describe("Exact resource name"),
    type: search.describe("Exact resource type for a DNS record, ruleset, or ruleset rule"),
    phase: identifierSchema.optional().describe("Exact phase for a ruleset or ruleset rule"),
    search: search.describe("Case-insensitive substring of resource ID, name, type, or phase"),
  })
    .refine((query) => !query.rulesetId || query.kind === "ruleset-rule", "rulesetId requires kind ruleset-rule")
    .refine((query) => !query.phase || ["ruleset", "ruleset-rule"].includes(query.kind), "phase requires a ruleset resource")
    .refine((query) => !query.type || ["dns-record", "ruleset", "ruleset-rule"].includes(query.kind), "type requires a DNS record or ruleset resource")
    .refine((query) => query.path.length === 0 || query.id && query.view === "full", "path requires an exact id and full view"),
  "facet-list": z.strictObject({
    ...page,
    zoneId: identifierSchema.optional().describe("Scope facet discovery to this exact zone ID. Omit for fleet-wide discovery"),
    category: z.enum(FACET_CATEGORIES).describe("Fleet comparison category to read"),
    phase: identifierSchema.optional().describe("Exact ruleset phase to filter within the category"),
    search: search.describe("Case-insensitive substring of the facet key or label"),
  }),
  "facet-inspect": z.strictObject({
    ...page,
    category: z.enum(FACET_CATEGORIES).describe("Exact comparison category from list_facets"),
    key: identifierSchema.describe("Exact normalized facet key from list_facets"),
    phase: identifierSchema.optional().describe("Exact phase from list_facets when the selected facet has one"),
    zoneId: identifierSchema.describe("Exact zone ID whose observed value and effective intent should be explained"),
  }),
})
export const boundedValueSchema = z.strictObject({
  value: z.json().nullable(), truncated: z.boolean(), bytes: z.number().int().nonnegative(),
  digest: z.string(), preview: z.string().nullable(), childCount: z.number().int().nonnegative(), childKeys: z.array(z.string()).max(RETRIEVAL_LIMIT.MAX),
})
const base = {
  accountId: identifierSchema, schemaVersion: z.literal(1), status: z.enum(["ok", "incomplete", "not-found"]),
  freshness: z.strictObject({ source: z.enum(["live", "stored", "live-and-stored"]), readAt: z.string(), revision: z.string(), storedAt: z.string().nullable().optional() }),
  coverage: alignmentCoverageSchema,
  diagnostics: z.strictObject({ requestId: z.string().uuid(), command: z.string(), elapsedMs: z.number().nonnegative(), kind: z.literal("incomplete-inventory") }).optional(),
  scope: z.strictObject({ zoneIds: z.array(z.string()).max(RETRIEVAL_LIMIT.MAX), zoneCount: z.number().int().nonnegative(), zoneIdsTruncated: z.boolean(), surfaceIds: z.array(z.string()), accountSurfaceIds: z.array(z.string()), phases: z.array(z.string()), membership: z.literal("account"), resource: z.strictObject({ kind: z.enum(RESOURCE_KINDS), id: z.string().nullable(), rulesetId: z.string().nullable() }).optional() }).optional(),
}
const pageOutput = {
  total: z.number().int().nonnegative(), returned: z.number().int().nonnegative(), nextCursor: z.string().nullable(),
  limit: z.number().int().positive(), pageLimited: z.boolean(), valueTruncated: z.boolean(),
}
export const activitySummarySchema = z.strictObject({
  id: identifierSchema, title: z.string(), status: z.string(), startedAt: z.string(), completedAt: z.string().nullable(), validatedAt: z.string(),
  zoneIds: z.array(z.string()), zoneNames: z.array(z.string()), workers: z.array(z.string()), targetsTruncated: z.boolean(), summaryTruncated: z.boolean(), planCount: z.number().int().nonnegative(),
  execution: z.json().nullable(), verificationCount: z.number().int().nonnegative(), undoOf: z.string().nullable(),
  undo: z.strictObject({ recordedAvailable: z.boolean(), reason: z.string(), requiresLivePlan: z.literal(true) }), error: z.string().nullable(), detail: boundedValueSchema.optional(),
})
export const policySummarySchema = z.strictObject({
  id: identifierSchema, name: z.string(), groupId: identifierSchema, facet: z.strictObject({ category: z.string(), key: z.string(), label: z.string().optional(), phase: z.string().optional() }),
  presence: z.string(), valueConstraint: z.string(), expected: boundedValueSchema, acknowledgementCount: z.number().int().nonnegative(), detail: boundedValueSchema.optional(),
})
const facetSchema = z.strictObject({ category: z.string(), key: z.string(), label: z.string(), phase: z.string().nullable() })
export const retrievalOutputSchemas = Object.freeze({
  "activity-list": z.strictObject({ ...base, ...pageOutput, items: z.array(activitySummarySchema) }),
  "activity-get": z.strictObject({ ...base, id: identifierSchema, path, summary: activitySummarySchema.nullable(), detail: boundedValueSchema.nullable() }),
  "policy-list": z.strictObject({ ...base, ...pageOutput, items: z.array(policySummarySchema) }),
  "policy-get": z.strictObject({ ...base, id: identifierSchema, path, summary: policySummarySchema.nullable(), detail: boundedValueSchema.nullable(), group: boundedValueSchema.nullable() }),
  "zone-list": z.strictObject({ ...base, ...pageOutput, items: z.array(z.strictObject({ id: identifierSchema, name: z.string(), status: z.string().nullable(), paused: z.boolean(), plan: z.string().nullable() })) }),
  "resource-list": z.strictObject({ ...base, ...pageOutput, kind: z.enum(RESOURCE_KINDS), items: z.array(z.strictObject({ id: z.string(), zoneId: identifierSchema, kind: z.enum(RESOURCE_KINDS), name: z.string(), type: z.string().nullable(), phase: z.string().nullable(), rulesetId: z.string().nullable(), capabilities: z.array(z.string()), detail: boundedValueSchema.optional() })) }),
  "facet-list": z.strictObject({ ...base, ...pageOutput, items: z.array(facetSchema.extend({ capabilities: z.array(z.string()), observedZones: z.number().int().nonnegative() })) }),
  "facet-inspect": z.strictObject({ ...base, ...pageOutput, facet: facetSchema, zoneId: identifierSchema, zoneName: z.string(), observed: z.strictObject({ status: z.enum(["present", "absent", "unknown"]), comparison: boundedValueSchema.nullable(), inspection: boundedValueSchema.nullable() }), capabilities: z.array(z.string()), actions: boundedValueSchema.nullable(), intent: z.strictObject({ revision: z.string(), status: z.string(), reason: z.string().nullable(), conflictKinds: z.array(z.string()), acknowledgementCount: z.number().int().nonnegative() }), items: z.array(z.strictObject({ policy: policySummarySchema, effective: z.boolean(), targeted: z.boolean(), overriddenBy: z.array(z.string()), status: z.string().nullable().describe("Effective observed policy result; unresolved when the facet is unavailable, unknown when required reads are incomplete"), reason: z.string().nullable(), acknowledgements: boundedValueSchema })) }),
})

export function parseRetrievalInput(kind, input) {
  if (!Object.hasOwn(retrievalInputSchemas, kind)) throw new TypeError("Unsupported Fleet retrieval operation")
  const parsed = retrievalInputSchemas[kind].safeParse(input)
  if (!parsed.success) throw new TypeError(`Invalid ${kind} query: ${parsed.error.issues.map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`).join("; ")}`)
  return parsed.data
}
