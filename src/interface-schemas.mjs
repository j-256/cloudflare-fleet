import { FACET_INTENT_LIMIT, FACET_INTENT_ZONE_LIMIT, FACET_INTENT_MODE } from "./intent-shortcuts.mjs"
import { z } from "zod"
import { WORKER_NAME_PATTERN, WORKER_FINDING_PATTERN, WORKER_SCHEDULE_KIND } from "./worker-triggers.mjs"

import { INVENTORY_COVERAGE_KIND, INVENTORY_READ_REASON } from "./constants.mjs"
import {
  FLEET_INTENT_EXPECTED_ORIGIN,
  FLEET_INTENT_GROUP_MODE,
  FLEET_INTENT_GROUP_NAME_SOURCE,
  FLEET_INTENT_PRESENCE_CONSTRAINT,
  FLEET_INTENT_SCHEMA_VERSION,
  FLEET_INTENT_VALUE_CONSTRAINT,
  isFleetIntentDocument,
} from "./fleet-intent.mjs"

export const hostedReleaseCheckInputSchema = z.strictObject({
  version: z.string().max(100).regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/).describe("Explicit package version of the operator-selected self-hosting archive"),
  live: z.boolean().optional().describe("Query Cloudflare for the serving deployment and D1 migration state. Omit for local archive and configuration checks"),
  install: z.boolean().optional().describe("Permit a not-yet-created Worker for first-install preflight"),
})
export const hostedReleaseVerifyInputSchema = hostedReleaseCheckInputSchema.pick({ version: true })
export const hostedReleaseCheckOutputSchema = z.looseObject({
  schemaVersion: z.literal(1), requestId: z.string().uuid(), operation: z.enum(["check", "verify"]),
  status: z.enum(["ready", "attention"]), elapsedMs: z.number().nonnegative(), live: z.enum(["requested", "not-requested"]),
  release: z.json().nullable(), target: z.json().nullable(), limitations: z.array(z.string()),
  checks: z.array(z.looseObject({ id: z.string(), status: z.enum(["pass", "fail"]), elapsedMs: z.number().nonnegative(), detail: z.string().optional(), code: z.string().optional() })),
})

export const identifierSchema = z.string().trim().min(1).max(256)
export const digestSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/)
export const HOSTED_TRANSPORT_STAGE = Object.freeze({
  COMMAND: "hosted-command",
  PRE_CONFIRMATION_REPLAN: "pre-confirmation-replan",
})
export const HOSTED_TRANSPORT_REASON = Object.freeze({
  ACCESS_DENIED: "access-denied",
  CANCELLED: "cancelled",
  NETWORK: "network",
  REDIRECT: "redirect",
  TIMEOUT: "timeout",
  UNEXPECTED_RESPONSE: "unexpected-response",
})
export const HOSTED_TRANSPORT_DIAGNOSTIC_KIND = "hosted-transport"
export const commandDiagnosticsSchema = z.strictObject({
  command: z.string().max(64),
  deadlineMs: z.number().int().nonnegative(),
  elapsedMs: z.number().int().nonnegative(),
  error: z.strictObject({
    name: z.enum(["Error", "CloudflareApiError", "TypeError", "RangeError", "AbortError", "TimeoutError"]),
    frames: z.array(z.strictObject({ file: z.string().max(256), line: z.number().int().positive(), column: z.number().int().positive() })).max(8),
  }).optional(),
  kind: z.enum(["command-timeout", "upstream-timeout", "cancelled", "upstream-error", "internal-error"]),
  progress: z.strictObject({
    stage: z.enum(["account-surfaces", "surfaces", "rulesets", "writes", "verification"]),
    completed: z.number().int().nullable(), total: z.number().int().nullable(),
  }).nullable(),
  readOnly: z.boolean(),
  requestId: z.string().uuid().optional(),
  upstream: z.strictObject({
    abortKind: z.enum(["timeout", "cancelled"]).nullable(),
    elapsedMs: z.number().int().nonnegative().nullable(),
    method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"]).nullable(),
    path: z.string().max(1024).nullable(),
    status: z.number().int().nullable(),
  }).nullable(),
})
export const hostedTransportDiagnosticsSchema = z.strictObject({
  attempts: z.number().int().nonnegative(),
  command: z.string().max(64),
  httpStatus: z.number().int().nullable(),
  kind: z.literal(HOSTED_TRANSPORT_DIAGNOSTIC_KIND),
  readOnly: z.boolean(),
  reason: z.enum(Object.values(HOSTED_TRANSPORT_REASON)),
  retried: z.boolean(),
  stage: z.enum(Object.values(HOSTED_TRANSPORT_STAGE)),
})
export const fleetErrorDiagnosticsSchema = z.union([
  commandDiagnosticsSchema,
  hostedTransportDiagnosticsSchema,
])
export const alignmentCoverageSchema = z.strictObject({
  complete: z.boolean(), failureCount: z.number().int().nonnegative(), truncated: z.boolean(),
  failures: z.array(z.strictObject({
    zoneId: identifierSchema.nullable(), zoneName: z.string().nullable(),
    surfaceId: identifierSchema, phase: identifierSchema.optional(), rulesetId: identifierSchema.optional(),
    errorKind: z.enum(["timeout", "cancelled", "read-failed", "not-read"]),
    reasonCode: z.enum(Object.values(INVENTORY_READ_REASON)).optional(),
    status: z.number().int().nullable(),
  })).max(50),
})
export const activityRecoverySchema = z.strictObject({
  activityId: identifierSchema.describe("Exact pending hosted journal ID from list_activity or get_activity"),
  reason: z.string().trim().min(10).max(1000).describe("Record why the interrupted operation must be closed with an unknown outcome"),
  stoppedClientsAndInspectedResources: z.literal(true).describe("Set true after stopping old clients and independently inspecting the affected Cloudflare resources"),
})
const zoneIdsSchema = z.array(identifierSchema).min(1).max(100)
const desiredSchema = z.json().describe("Desired bounded resource definition")
const rulesetTargetSchema = {
  phase: identifierSchema,
  rulesetId: identifierSchema,
  zoneId: identifierSchema,
}
const ruleTargetSchema = {
  ...rulesetTargetSchema,
  ruleId: identifierSchema,
}
export const FLEET_CHANGE_BATCH_LIMIT = 100

export const workerNameSchema = z.string().regex(WORKER_NAME_PATTERN)
export const workerIntentSchema = z.strictObject({
  mode: z.enum(["disabled", "exact", "unmanaged"]),
  crons: z.array(z.string().min(1).max(256)).max(10).default([]),
  owner: z.string().min(1).max(1000).nullable().optional(),
  reconciliation: z.string().min(1).max(1000).nullable().optional(),
})
const exactWorkerName = workerNameSchema.describe("Exact deployed Worker name")
const workerFindingSchema = z.string().max(256).regex(WORKER_FINDING_PATTERN)
  .describe("Supported Worker trigger finding ID from the fleet audit")
const workerInspectionFields = {
  start: z.iso.datetime({ offset: true }).optional().describe("Start of the bounded past log window, with timezone"),
  end: z.iso.datetime({ offset: true }).optional().describe("End of the bounded past log window, with timezone"),
  cursor: identifierSchema.optional().describe("Log continuation cursor from the previous page. Keep the original start and end"),
  limit: z.number().int().min(1).max(200).default(50).describe("Maximum Worker log records requested for evidence"),
  zoneIds: z.array(identifierSchema).max(20).optional().describe("Zone IDs to scope Worker route inspection"),
  logs: z.boolean().default(true).describe("Include invocation evidence. Set false to inspect configuration without querying logs"),
}
export const workerInspectionSchema = z.union([
  z.strictObject({ ...workerInspectionFields, worker: exactWorkerName, findingId: workerFindingSchema.optional() }),
  z.strictObject({ ...workerInspectionFields, worker: exactWorkerName.optional(), findingId: workerFindingSchema }),
]).describe("Provide worker (an exact Worker name) or findingId (a supported Worker trigger finding ID); when both are supplied they must identify the same Worker")
export const workerIntentInputSchema = z.strictObject({
  worker: exactWorkerName,
  intent: workerIntentSchema.describe("Desired Cron schedule mode and set, owning configuration, and reconciliation step"),
  expectedRevision: z.string().max(64).describe("Worker records revision returned by list_worker_incidents"),
})
export const workerHistorySchema = z.strictObject({
  worker: exactWorkerName,
  offset: z.number().int().nonnegative().optional().describe("Zero-based incident offset. Use nextOffset from the previous page"),
  limit: z.number().int().min(1).max(50).optional().describe("Maximum incident records in this page"),
})
export const workerVerificationSchema = z.strictObject({
  worker: exactWorkerName,
  activityId: identifierSchema.describe("Exact verified schedule-change activity ID for this Worker"),
  start: z.iso.datetime({ offset: true }).optional().describe("Requested observation start with timezone. Evidence starts no earlier than the Cron propagation deadline"),
  end: z.iso.datetime({ offset: true }).optional().describe("Observation end with timezone, no later than now. Omit to use the current time"),
  limit: z.number().int().min(1).max(200).optional().describe("Maximum Worker log records requested for evidence"),
  zoneIds: z.array(identifierSchema).max(20).optional().describe("Zone IDs to scope Worker route inspection"),
})

const workerReadSchema = (value) => z.looseObject({
  status: z.enum(["observed", "unknown", "not-requested"]),
  readAt: z.string().optional(),
  reason: z.string().optional(),
  reasonCode: z.string().max(64).optional(),
  httpStatus: z.number().int().nullable().optional(),
  value: value.nullable(),
})
const workerVersionSchema = workerReadSchema(z.looseObject({
  handlers: z.array(identifierSchema).nullable(),
  handlerEvidence: z.union([
    z.strictObject({ status: z.literal("observed"), source: z.enum(["script-handlers", "assets-only-metadata"]) }),
    z.strictObject({ status: z.literal("unknown"), reasonCode: z.enum(["handlers-missing", "handlers-invalid"]), reason: z.string() }),
  ]).optional(),
  bindings: z.array(z.strictObject({ name: identifierSchema.nullable(), type: identifierSchema.nullable() })).max(100),
  links: z.array(z.strictObject({ binding: identifierSchema.nullable(), type: identifierSchema, resource: identifierSchema })).max(100),
  bindingsCoverage: z.enum(["observed", "unknown"]),
  bindingsLimited: z.boolean(),
})).extend({ id: identifierSchema, percentage: z.number().min(0).max(100) })
const workerSampleSchema = z.strictObject({
  id: identifierSchema,
  timestamp: z.string(),
  eventType: z.string(),
  outcome: z.string(),
  version: identifierSchema.nullable(),
  servingVersion: z.boolean().nullable(),
  httpStatus: z.number().int().nullable(),
  cron: z.string().max(256).nullable(),
  cpuTimeMs: z.number().min(0).max(Number.MAX_SAFE_INTEGER).nullable().optional().describe("Observed invocation CPU time in milliseconds; unavailable or invalid values are null, older saved reports may omit it"),
  wallTimeMs: z.number().min(0).max(Number.MAX_SAFE_INTEGER).nullable().optional().describe("Observed invocation wall time in milliseconds, separate from scheduler delay; older saved reports may omit it"),
  truncated: z.boolean(),
})
export const workerReportOutputSchema = z.looseObject({
  accountId: identifierSchema,
  worker: workerNameSchema,
  schemaVersion: z.literal(1),
  status: z.literal("ok"),
  readAt: z.string(),
  summary: z.string(),
  selector: z.looseObject({ worker: workerNameSchema, start: z.string(), end: z.string(), limit: z.number().int().max(200) }),
  assessment: z.looseObject({ findingId: z.string(), status: z.enum(["unknown", "mismatch", "consistent"]), confidence: z.string(), missingChecks: z.array(z.string()), recommendedActions: z.array(z.string()), observations: z.json(), coverage: z.json(), inferredCause: z.string().nullable() }),
  deployment: workerReadSchema(z.json()),
  schedules: workerReadSchema(z.array(z.string())),
  versions: z.array(workerVersionSchema).max(10),
  ingress: workerReadSchema(z.json()),
  logging: workerReadSchema(z.strictObject({
    enabled: z.boolean().nullable().describe("Effective logs enablement: nested logs.enabled takes precedence over legacy observability.enabled; unknown stays null"),
    observabilityEnabled: z.boolean().nullable().optional().describe("Unmodified legacy observability.enabled setting, which may differ from nested logs.enabled"),
    persist: z.boolean().nullable().optional().describe("Explicit logs.persist setting; missing values remain unknown"),
    invocationLogs: z.boolean().nullable(),
    headSamplingRate: z.number().min(0).max(1).nullable().describe("Nested log sampling rate, with legacy fallback only when omitted; missing or invalid values remain null"),
  })),
  domains: workerReadSchema(z.json()),
  routes: z.array(z.json()).max(20),
  logs: workerReadSchema(z.strictObject({
    invocations: z.number().int().nonnegative(),
    groups: z.array(z.strictObject({ eventType: z.string(), outcome: z.string(), version: z.string().nullable(), servingVersion: z.boolean().nullable(), count: z.number().int().positive() })).max(200),
    httpStatuses: z.array(z.strictObject({ status: z.number().int().nullable(), version: z.string().nullable(), servingVersion: z.boolean().nullable(), count: z.number().int().positive() })).max(200),
    samples: z.array(workerSampleSchema).max(200),
    errorSignatures: z.array(z.enum(["missing-scheduled-handler", "missing-fetch-handler"])),
    ignoredRecords: z.number().int().nonnegative(),
    nextCursor: z.string().nullable(),
    limitReached: z.boolean(),
  })),
  limitations: z.array(z.string()),
  intent: workerIntentSchema,
})
export const workerIncidentOutputSchema = z.strictObject({
  id: identifierSchema,
  worker: workerNameSchema,
  findingId: z.string(),
  recordedAt: z.string(),
  supersedes: identifierSchema.nullable(),
  activityId: identifierSchema.nullable(),
  report: workerReportOutputSchema,
})

const workerScheduleChangeSchema = z.strictObject({ kind: z.literal(WORKER_SCHEDULE_KIND), worker: workerNameSchema, intent: workerIntentSchema, findingId: z.string().max(256).optional() })
const directFleetChangeSchemas = [
  z.strictObject({
    desired: desiredSchema,
    kind: z.literal("zone-setting-update"),
    settingId: identifierSchema,
    zoneId: identifierSchema,
  }),
  z.strictObject({
    desired: desiredSchema,
    kind: z.literal("dns-record-update"),
    recordId: identifierSchema,
    zoneId: identifierSchema,
  }),
  z.strictObject({
    kind: z.literal("dns-record-delete"),
    recordId: identifierSchema,
    zoneId: identifierSchema,
  }),
  z.strictObject({
    catchAll: z.boolean().default(false),
    desired: desiredSchema,
    kind: z.literal("email-routing-rule-update"),
    ruleIdentifier: identifierSchema,
    zoneId: identifierSchema,
  }),
  z.strictObject({
    desired: desiredSchema,
    kind: z.literal("ruleset-rule-create"),
    ...rulesetTargetSchema,
  }),
  z.strictObject({
    desired: desiredSchema,
    kind: z.literal("ruleset-rule-update"),
    ...ruleTargetSchema,
  }),
  z.strictObject({
    kind: z.literal("ruleset-rule-delete"),
    ...ruleTargetSchema,
  }),
  z.strictObject({
    kind: z.literal("ruleset-rule-reorder"),
    position: z.number().int().min(1),
    ...ruleTargetSchema,
  }),
  z.strictObject({
    description: z.string().max(5000),
    kind: z.literal("ruleset-description-update"),
    ...rulesetTargetSchema,
  }),
  z.strictObject({
    kind: z.literal("ruleset-delete"),
    ...rulesetTargetSchema,
  }),
  z.strictObject({
    kind: z.literal("dns-record-copy"),
    sourceRecordIds: z.array(identifierSchema).min(1).max(100),
    sourceZoneId: identifierSchema,
    targetZoneIds: zoneIdsSchema,
  }),
  z.strictObject({
    kind: z.literal("ruleset-rule-copy"),
    phase: identifierSchema.describe("The source rule phase; destinations use the same phase"),
    ruleId: identifierSchema.describe("Exact source rule ID from list_resources"),
    rulesetId: identifierSchema.describe("Exact source ruleset ID"),
    sourceZoneId: identifierSchema.describe("Zone to copy from; it is never modified"),
    targetZoneIds: zoneIdsSchema.describe("Explicit destination zones, independent of dashboard selections"),
  }),
  z.strictObject({
    desiredName: z.string().trim().min(1).max(5000),
    kind: z.literal("ruleset-rule-rename"),
    rules: z.array(z.strictObject(ruleTargetSchema)).min(1).max(100),
  }),
  z.strictObject({
    kind: z.literal("email-routing-align"),
    zoneIds: zoneIdsSchema,
  }),
  z.strictObject({
    kind: z.literal("shared-waf-align"),
    zoneIds: zoneIdsSchema,
  }),
]

const directFleetChangeSchema = z.discriminatedUnion(
  "kind",
  directFleetChangeSchemas,
)
export const fleetChangeSchema = z.discriminatedUnion("kind", [
  workerScheduleChangeSchema,
  ...directFleetChangeSchemas,
])
export const fleetChangesSchema = z.array(directFleetChangeSchema)
  .min(1)
  .max(FLEET_CHANGE_BATCH_LIMIT)
export const fleetChangeInputSchema = z.union([
  fleetChangeSchema,
  z.strictObject({ changes: fleetChangesSchema }),
])

const FLEET_INTENT_IDENTIFIER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/
const FLEET_INTENT_REVISION_PATTERN = /^[a-f0-9]{64}$/
const FLEET_INTENT_COLLECTION_LIMIT = 10000
const FLEET_INTENT_LABEL_LIMIT = 240
const FLEET_INTENT_LONG_LABEL_LIMIT = 100000
const FLEET_INTENT_REASON_LIMIT = 2000
const fleetIntentIdentifierSchema = z.string().regex(
  FLEET_INTENT_IDENTIFIER_PATTERN,
)
const fleetIntentLabelSchema = (maximum = FLEET_INTENT_LABEL_LIMIT) => (
  z.string().max(maximum).refine((value) => value.trim().length > 0, {
    message: "Value must contain non-whitespace text",
  })
)
const fleetIntentTimestampSchema = z.iso.datetime({ offset: true })
const fleetIntentRevisionSchema = z.union([
  z.literal(""),
  z.string().regex(FLEET_INTENT_REVISION_PATTERN),
])
const fleetIntentMemberSchema = z.looseObject({
  zoneId: fleetIntentLabelSchema(),
  zoneName: fleetIntentLabelSchema(),
})
const fleetIntentGroupCommonShape = {
  id: fleetIntentIdentifierSchema,
  name: fleetIntentLabelSchema(),
}
const fleetIntentGroupSchema = z.discriminatedUnion("mode", [
  z.looseObject({
    ...fleetIntentGroupCommonShape,
    members: z.array(fleetIntentMemberSchema).max(0),
    mode: z.literal(FLEET_INTENT_GROUP_MODE.ALL),
    nameSource: z.literal(FLEET_INTENT_GROUP_NAME_SOURCE.SYSTEM),
  }),
  z.looseObject({
    ...fleetIntentGroupCommonShape,
    members: z.array(fleetIntentMemberSchema).max(FLEET_INTENT_COLLECTION_LIMIT),
    mode: z.literal(FLEET_INTENT_GROUP_MODE.MEMBERS),
    nameSource: z.enum([
      FLEET_INTENT_GROUP_NAME_SOURCE.AUTOMATIC,
      FLEET_INTENT_GROUP_NAME_SOURCE.CUSTOM,
    ]),
  }),
])
const fleetIntentExpectedValueSchema = z.json().describe("Desired bounded resource definition. Canonical web passthrough and hostname-scoped Free rate-limit policies use the strict values returned by their descriptor tools and require exact value plus required presence.")
const fleetIntentExpectedCommonShape = {
  canonical: fleetIntentLabelSchema(FLEET_INTENT_LONG_LABEL_LIMIT),
  display: z.string(),
  resolutionCanonical: fleetIntentLabelSchema(
    FLEET_INTENT_LONG_LABEL_LIMIT,
  ).nullable(),
  value: fleetIntentExpectedValueSchema,
}
const fleetIntentExpectedSchema = z.union([
  z.looseObject({
    ...fleetIntentExpectedCommonShape,
    origin: z.literal(FLEET_INTENT_EXPECTED_ORIGIN.OBSERVED).optional(),
    sourceZoneId: fleetIntentLabelSchema(),
    sourceZoneName: fleetIntentLabelSchema(),
  }),
  z.looseObject({
    ...fleetIntentExpectedCommonShape,
    origin: z.literal(FLEET_INTENT_EXPECTED_ORIGIN.AUTHORED),
    sourceZoneId: z.null(),
    sourceZoneName: z.null(),
  }),
])
const fleetIntentFacetSchema = z.looseObject({
  category: fleetIntentLabelSchema(),
  description: z.string().optional(),
  key: fleetIntentLabelSchema(1000),
  label: fleetIntentLabelSchema(),
  phase: fleetIntentLabelSchema().optional(),
})
const fleetIntentPolicyCommonShape = {
  facet: fleetIntentFacetSchema,
  groupId: fleetIntentIdentifierSchema,
  id: fleetIntentIdentifierSchema,
}
const fleetIntentPolicySchema = z.union([
  z.looseObject({
    ...fleetIntentPolicyCommonShape,
    expected: fleetIntentExpectedSchema,
    presenceConstraint: z.enum([
      FLEET_INTENT_PRESENCE_CONSTRAINT.OPTIONAL,
      FLEET_INTENT_PRESENCE_CONSTRAINT.REQUIRED,
    ]),
    valueConstraint: z.literal(
      FLEET_INTENT_VALUE_CONSTRAINT.EXACT,
    ).optional(),
  }),
  z.looseObject({
    ...fleetIntentPolicyCommonShape,
    expected: z.null(),
    presenceConstraint: z.enum([
      FLEET_INTENT_PRESENCE_CONSTRAINT.OPTIONAL,
      FLEET_INTENT_PRESENCE_CONSTRAINT.REQUIRED,
    ]),
    valueConstraint: z.enum([
      FLEET_INTENT_VALUE_CONSTRAINT.MAY_DIFFER,
      FLEET_INTENT_VALUE_CONSTRAINT.MUST_DIFFER,
    ]),
  }),
  z.looseObject({
    ...fleetIntentPolicyCommonShape,
    expected: z.null(),
    presenceConstraint: z.literal(
      FLEET_INTENT_PRESENCE_CONSTRAINT.FORBIDDEN,
    ),
    valueConstraint: z.literal(FLEET_INTENT_VALUE_CONSTRAINT.MAY_DIFFER),
  }),
])
const fleetIntentAcknowledgementSchema = z.looseObject({
  createdAt: fleetIntentTimestampSchema,
  id: fleetIntentIdentifierSchema,
  observedCanonical: fleetIntentLabelSchema(FLEET_INTENT_LONG_LABEL_LIMIT),
  policyId: fleetIntentIdentifierSchema,
  reason: fleetIntentLabelSchema(FLEET_INTENT_REASON_LIMIT),
  updatedAt: fleetIntentTimestampSchema,
  zoneId: fleetIntentLabelSchema(),
  zoneName: fleetIntentLabelSchema(),
})
const fleetIntentCoverageCommonShape = {
  createdAt: fleetIntentTimestampSchema,
  id: fleetIntentIdentifierSchema,
  observedCanonical: fleetIntentLabelSchema(FLEET_INTENT_LONG_LABEL_LIMIT),
  reason: fleetIntentLabelSchema(FLEET_INTENT_REASON_LIMIT),
  subjectId: fleetIntentIdentifierSchema,
  subjectLabel: fleetIntentLabelSchema(),
  updatedAt: fleetIntentTimestampSchema,
}
const fleetIntentCoverageExpectationSchema = z.discriminatedUnion("kind", [
  z.looseObject({
    ...fleetIntentCoverageCommonShape,
    kind: z.literal(INVENTORY_COVERAGE_KIND.LIMITATION),
    zoneId: z.null(),
    zoneName: z.null(),
  }),
  z.looseObject({
    ...fleetIntentCoverageCommonShape,
    kind: z.literal(INVENTORY_COVERAGE_KIND.SURFACE),
    zoneId: fleetIntentLabelSchema(),
    zoneName: fleetIntentLabelSchema(),
  }),
])

export const fleetIntentDocumentSchema = z.strictObject({
  accountId: fleetIntentLabelSchema(),
  acknowledgements: z.array(fleetIntentAcknowledgementSchema)
    .max(FLEET_INTENT_COLLECTION_LIMIT),
  coverageExpectations: z.array(fleetIntentCoverageExpectationSchema)
    .max(FLEET_INTENT_COLLECTION_LIMIT),
  groups: z.array(fleetIntentGroupSchema)
    .min(1)
    .max(FLEET_INTENT_COLLECTION_LIMIT),
  policies: z.array(fleetIntentPolicySchema)
    .max(FLEET_INTENT_COLLECTION_LIMIT),
  revision: fleetIntentRevisionSchema,
  schemaVersion: z.literal(FLEET_INTENT_SCHEMA_VERSION),
  updatedAt: fleetIntentTimestampSchema.nullable(),
}).superRefine((value, context) => {
  if (!isFleetIntentDocument(value, value.accountId)) {
    context.addIssue({
      code: "custom",
      message: "Document relationships or normalized values are invalid",
    })
  }
})

export const facetIntentRequestSchema = z.strictObject({
  facets: z.array(z.strictObject({ category: identifierSchema, key: identifierSchema, phase: identifierSchema.optional() })).min(1).max(FACET_INTENT_LIMIT)
    .describe("Exact facet keys from list_facets; each selected facet is saved atomically"),
  mode: z.enum(Object.values(FACET_INTENT_MODE))
    .describe("current preserves each selected zone's exact present value or absence; source sets one observed value across the selected scopes; saved keeps an existing policy expectation; absent forbids presence"),
  groupIds: z.array(identifierSchema).min(1).max(FACET_INTENT_ZONE_LIMIT).optional()
    .describe("Apply to all selected groups in one save; use this or zoneIds"),
  zoneIds: z.array(identifierSchema).min(1).max(FACET_INTENT_ZONE_LIMIT).optional(),
  sourceZoneId: identifierSchema.optional().describe("Required for source mode"),
  policyId: identifierSchema.optional().describe("Required for saved mode; preserve this facet policy's presence, value constraint and expected value while editing its scopes"),
  removeGroupIds: z.array(identifierSchema).max(FACET_INTENT_ZONE_LIMIT).optional()
    .describe("Explicitly remove these groups' policies for the selected facets"),
  absentOutside: z.boolean().optional()
    .describe("In source or saved mode, replace this facet's other scopes with an all-zones absence default; selected groups override it"),
}).superRefine((value, context) => {
  if (Boolean(value.groupIds) === Boolean(value.zoneIds)) context.addIssue({ code: "custom", message: "Choose groupIds or zoneIds" })
  if ((value.mode === "source") !== Boolean(value.sourceZoneId)) context.addIssue({ code: "custom", message: "Only source mode requires sourceZoneId" })
  if ((value.mode === "saved") !== Boolean(value.policyId)) context.addIssue({ code: "custom", message: "Only saved mode requires policyId" })
  if (value.absentOutside && !["source", "saved"].includes(value.mode)) context.addIssue({ code: "custom", message: "absentOutside requires source or saved mode" })
})

export const activityUndoInputSchema = z.strictObject({
  activityId: identifierSchema.describe("Exact verified reversible activity ID from list_activity or get_activity"),
})

export const runtimeStatusInputSchema = z.strictObject({
  live: z.boolean().default(false)
    .describe("Make one bounded account-scoped Cloudflare zone-list request"),
})

const runtimeCredentialSchema = z.strictObject({
  environmentName: z.string(),
  present: z.boolean(),
})
const runtimeOperatorPathSchema = z.looseObject({
  accessible: z.boolean(),
  exists: z.boolean(),
  kind: z.string(),
  mode: z.string().nullable(),
  path: z.string(),
  source: z.string(),
  sourceName: z.string(),
  symbolicLink: z.boolean(),
})
const runtimeCheckSchema = z.strictObject({
  detail: z.string(),
  id: z.string(),
  label: z.string(),
  remedy: z.string().optional(),
  status: z.enum(["fail", "pass", "skip", "warning"]),
})

export const runtimeStatusOutputSchema = z.looseObject({
  backend: z.looseObject({
    kind: z.enum(["local", "hosted"]),
    endpoint: z.string().nullable(),
    accountId: z.string().optional(),
    fallback: z.boolean().optional(),
  }).optional(),
  checkedAt: z.string(),
  checks: z.array(runtimeCheckSchema),
  credentials: z.strictObject({
    accountId: runtimeCredentialSchema,
    apiToken: runtimeCredentialSchema,
  }),
  dashboard: z.looseObject({
    available: z.boolean(),
    reason: z.string(),
    status: z.string(),
  }),
  live: z.looseObject({
    requested: z.boolean(),
    status: z.enum(["failed", "ready", "skipped"]),
  }),
  paths: z.strictObject({
    policy: runtimeOperatorPathSchema,
    state: runtimeOperatorPathSchema,
  }),
  runtime: z.looseObject({
    architecture: z.string(),
    node: z.looseObject({
      minimumMajor: z.number().int(),
      supported: z.boolean(),
      version: z.string(),
    }),
    packageVersion: z.string(),
    platform: z.string(),
  }),
  schemaVersion: z.literal(1),
  status: z.enum(["attention", "ready"]),
  summary: z.strictObject({
    fail: z.number().int().nonnegative(),
    pass: z.number().int().nonnegative(),
    skip: z.number().int().nonnegative(),
    warning: z.number().int().nonnegative(),
  }),
})
