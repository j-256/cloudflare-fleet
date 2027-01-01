#!/usr/bin/env node

import { createHash, randomBytes } from "node:crypto"
import process from "node:process"

import {
  acceptedContent,
  createRequestStateCodec,
  inputRequired,
  inputResponse,
  McpServer,
} from "@modelcontextprotocol/server"
import { serveStdio } from "@modelcontextprotocol/server/stdio"
import { z } from "zod"

import {
  ALIGNMENT_PREPARATION_STATUS,
  normalizeAlignmentSelector,
  normalizeAlignmentSelectors,
} from "./alignment-service.mjs"
import { collectFleetAudit } from "./audit.mjs"
import {
  FLEET_CLI_EXIT_CODE,
  FleetConfigurationError,
} from "./cli-contract.mjs"
import { isMainModule } from "./entrypoint.mjs"
import {
  FLEET_SERVICE_SCHEMA_VERSION,
} from "./fleet-service.mjs"
import { createConfiguredFleetService } from "./configured-fleet-service.mjs"
import { reviewQueueInputSchema, reviewQueueOutputSchema } from "./review-queue-schemas.mjs"
import {
  activityUndoInputSchema,
  activityRecoverySchema,
  alignmentCoverageSchema,
  fleetErrorDiagnosticsSchema,
  digestSchema,
  FLEET_CHANGE_BATCH_LIMIT,
  HOSTED_TRANSPORT_STAGE,
  fleetChangeSchema,
  fleetChangesSchema,
  fleetIntentDocumentSchema,
  facetIntentRequestSchema,
  identifierSchema,
  runtimeStatusInputSchema,
  runtimeStatusOutputSchema,
  hostedReleaseCheckInputSchema,
  hostedReleaseVerifyInputSchema,
  hostedReleaseCheckOutputSchema,
  workerInspectionSchema,
  workerIntentInputSchema,
  workerHistorySchema,
  workerVerificationSchema,
  workerReportOutputSchema,
  workerIncidentOutputSchema,
} from "./interface-schemas.mjs"
import {
  buildConfirmationForm,
  CONFIRMATION_APPROVAL_MODE,
  CONFIRMATION_DECISION,
  confirmationFieldKeys,
  intentReviewItems,
  operationReviewItems,
} from "./mcp-confirmation.mjs"
import { stableString } from "./normalize.mjs"
import { redactDiagnostics } from "./command-diagnostics.mjs"
import { OPERATION_ACTIVITY_STATUS } from "./operation-history.mjs"
import { PACKAGE_VERSION } from "./package-metadata.mjs"
import { FACET_CATEGORIES, RESOURCE_KINDS, retrievalInputSchemas, retrievalOutputSchemas } from "./retrieval-schemas.mjs"
import { createProgressReporter } from "./progress.mjs"
import { diagnoseFleetRuntime } from "./runtime-status.mjs"
import { AlignmentPlanChangedError } from "./write-executor.mjs"
import {
  describeZoneAliasPolicy,
  ZONE_ALIAS_INTENT_KIND,
  ZONE_ALIAS_RESOURCE_ENVELOPE,
} from "./zone-alias-intent.mjs"
import {
  describeHostnameScopedFreeRateLimitPolicy,
  HOSTNAME_SCOPED_RATE_LIMIT_KIND,
} from "./rate-limit-intent.mjs"
import {
  applyAdoptionFilters,
  INTENT_ADOPTION_CONFIDENCE,
} from "./intent-adoption.mjs"

const MCP_SERVER_NAME = "cloudflare-fleet"
const CONFIRMATION_KEY = "confirm_action"
const REQUEST_STATE_TTL_SECONDS = 600

const policySelectorSchema = z.strictObject({
  policyId: identifierSchema.describe("Fleet intent policy identifier"),
})
const facetSelectorSchema = z.strictObject({
  category: identifierSchema.describe("Matrix facet category"),
  key: identifierSchema.describe("Matrix facet key"),
  phase: z.string().max(256).optional().describe("Ruleset phase when the facet has one"),
  zoneIds: z.array(identifierSchema).min(1).max(100).optional()
    .describe("Zone identifiers for a cell-scoped alignment"),
})
const selectorSchema = z.union([
  policySelectorSchema,
  facetSelectorSchema,
]).describe("Saved policy ID or exact facet selector, optionally scoped to zone IDs")
const selectorsSchema = z.array(selectorSchema).min(1).max(20)
const emptyInputSchema = z.strictObject({})
const selectorInputSchema = z.strictObject({
  selector: selectorSchema,
})
const applyInputSchema = z.strictObject({
  planDigest: digestSchema.describe("Exact digest returned by plan_alignment"),
  selector: selectorSchema,
})
const batchApplyInputSchema = z.strictObject({
  selectors: selectorsSchema.describe("Distinct alignment selectors to review and apply together"),
})
const intentInputSchema = z.strictObject({
  document: fleetIntentDocumentSchema.describe("Complete desired fleet intent document based on get_fleet_intent"),
})
const intentApplyInputSchema = intentInputSchema.extend({
  planDigest: digestSchema.describe("Exact digest returned by plan_fleet_intent"),
})
const changeInputSchema = z.strictObject({
  change: fleetChangeSchema.describe("One direct change selected by kind, with exact target identifiers and the desired values for that kind"),
})
const changeApplyInputSchema = changeInputSchema.extend({
  planDigest: digestSchema.describe("Exact digest returned by plan_fleet_change"),
})
const changesInputSchema = z.strictObject({
  changes: fleetChangesSchema.describe("Distinct bounded direct changes to review and apply together"),
})
const changesApplyInputSchema = changesInputSchema.extend({
  planDigest: digestSchema.describe("Exact digest returned by plan_fleet_changes"),
})
const undoApplyInputSchema = activityUndoInputSchema.extend({
  planDigest: digestSchema.describe("Exact digest returned by plan_activity_undo"),
})
const requestStateSchema = z.strictObject({
  accountId: identifierSchema,
  approvalMode: z.literal(CONFIRMATION_APPROVAL_MODE.PER_ITEM),
  confirmationCount: z.number().int().positive(),
  planDigest: digestSchema,
  selector: selectorSchema,
})
const batchRequestStateSchema = z.strictObject({
  accountId: identifierSchema,
  approvalMode: z.literal(CONFIRMATION_APPROVAL_MODE.BATCH),
  confirmationCount: z.number().int().positive(),
  planDigest: digestSchema,
  selectors: selectorsSchema,
})
const reviewedRequestStateSchema = z.strictObject({
  accountId: identifierSchema,
  action: identifierSchema,
  approvalMode: z.enum(Object.values(CONFIRMATION_APPROVAL_MODE)),
  confirmationCount: z.number().int().positive(),
  fingerprint: digestSchema,
  planDigest: digestSchema,
})
const errorOutputSchema = z.looseObject({
  error: z.looseObject({
    message: z.string(),
    name: z.string(),
    diagnostics: fleetErrorDiagnosticsSchema.optional(),
  }),
  schemaVersion: z.number().int(),
  status: z.string(),
})
const accountOutputSchema = z.looseObject({
  accountId: identifierSchema,
  diagnostics: z.strictObject({
    kind: z.literal("incomplete-inventory"), requestId: z.string().uuid(),
    command: z.string().max(64), elapsedMs: z.number().int().nonnegative(),
  }).optional(),
  schemaVersion: z.number().int(),
  status: z.string(),
})
const operationOutputSchema = z.looseObject({
  body: z.unknown().optional(),
  currentValue: z.unknown().optional(),
  label: z.string(),
  method: z.string(),
  path: z.string(),
})
const operationPlanOutputSchema = z.looseObject({
  id: z.string().optional(),
  kind: z.string().optional(),
  operations: z.array(operationOutputSchema),
  summary: z.string().optional(),
  zoneId: identifierSchema.optional(),
  zoneName: z.string().optional(),
  worker: identifierSchema.optional(),
  accountId: identifierSchema.optional(),
})
const operationPreviewOutputSchema = operationOutputSchema.extend({
  zoneId: identifierSchema.optional(),
  zoneName: z.string().optional(),
  worker: identifierSchema.optional(),
  accountId: identifierSchema.optional(),
})
const planSetOutputSchema = z.looseObject({
  digest: digestSchema,
  plans: z.array(operationPlanOutputSchema),
  preview: z.array(operationPreviewOutputSchema),
  request: z.unknown().optional(),
  validatedAt: z.string(),
})
const assessmentOutputSchema = z.looseObject({
  actionableCount: z.number().int().nonnegative(),
  available: z.boolean(),
  blockers: z.array(z.looseObject({
    reason: z.string(),
    zoneId: identifierSchema,
    zoneName: z.string(),
  })),
  reason: z.string(),
  targetCount: z.number().int().nonnegative(),
  targetZones: z.array(z.looseObject({
    zoneId: identifierSchema,
    zoneName: z.string(),
  })),
})
const candidateOutputSchema = z.looseObject({
  coverage: alignmentCoverageSchema.optional(),
  assessment: assessmentOutputSchema,
  facet: z.looseObject({
    category: z.string(),
    key: z.string(),
    label: z.string(),
    phase: z.string(),
  }),
  policyId: identifierSchema.nullable(),
  scope: z.string(),
  selector: z.looseObject({
    kind: z.string(),
  }),
})
const changePreparationOutputSchema = z.looseObject({
  change: fleetChangeSchema,
  reason: z.string(),
  status: z.string(),
  title: z.string(),
})
const auditOutputSchema = z.union([
  z.looseObject({
    report: z.looseObject({
      accountId: identifierSchema,
      findings: z.array(z.unknown()),
      summary: z.looseObject({
        findings: z.number().int(),
        zones: z.number().int(),
      }),
    }),
    schemaVersion: z.number().int(),
    status: z.string(),
  }),
  errorOutputSchema,
]).describe("Completed audit or operational error; exhausted HTTP 429 retries return an error without a partial audit report")
const candidatesOutputSchema = z.union([
  accountOutputSchema.extend({
    candidates: z.array(candidateOutputSchema),
    summary: z.looseObject({
      candidates: z.number().int(),
    }),
  }),
  errorOutputSchema,
])
const planOutputSchema = z.union([
  accountOutputSchema.extend({
    coverage: alignmentCoverageSchema.optional(),
    alignments: z.array(z.looseObject({
      coverage: alignmentCoverageSchema.optional(), reason: z.string(), status: z.string(),
    })).max(20).optional(),
    changes: z.array(changePreparationOutputSchema)
      .max(FLEET_CHANGE_BATCH_LIMIT)
      .optional(),
    planSet: planSetOutputSchema.nullable(),
    reason: z.string(),
  }),
  errorOutputSchema,
])
const applyOutputSchema = z.union([
  accountOutputSchema.extend({
    coverage: alignmentCoverageSchema.optional(),
    alignments: z.array(z.looseObject({
      coverage: alignmentCoverageSchema.optional(), reason: z.string(), status: z.string(),
    })).max(20).optional(),
    changes: z.array(changePreparationOutputSchema)
      .max(FLEET_CHANGE_BATCH_LIMIT)
      .optional(),
    applied: z.boolean().optional(),
    execution: z.looseObject({
      completed: z.number().int(),
      total: z.number().int(),
    }).optional(),
    reason: z.string().optional(),
  }),
  errorOutputSchema,
])
const adoptionFiltersSchema = z.object({
  category: z.string().nullish(),
  classification: z.string().nullish(),
  confidence: z.enum([
    INTENT_ADOPTION_CONFIDENCE.HIGH,
    INTENT_ADOPTION_CONFIDENCE.REVIEW,
  ]).nullish(),
  lens: z.enum(["gaps", "all"]).default("gaps"),
  limit: z.number().int().positive().nullish(),
  search: z.string().nullish(),
  zone: z.string().nullish(),
}).describe("Optional adoption listing filters")
const adoptionListInputSchema = z.strictObject({
  filters: adoptionFiltersSchema.optional(),
})
const adoptionZoneSchema = z.object({ id: z.string(), name: z.string() })
const adoptionRequestSchema = z.object({
  adopt: z.array(z.object({
    candidateId: z.string(),
    policyId: z.string().optional(),
    overrides: z.object({}).loose().optional(),
  })).default([]),
  exempt: z.array(z.object({
    candidateId: z.string().optional(),
    policyId: z.string().optional(),
    reason: z.string(),
    zones: z.array(adoptionZoneSchema).min(1),
  })).optional(),
})
const adoptionPlanInputSchema = z.strictObject({
  request: adoptionRequestSchema.describe("Candidates from list_adoption_candidates to govern, with optional policy overrides and zone exemptions"),
})
const adoptionApplyInputSchema = adoptionPlanInputSchema.extend({
  planDigest: digestSchema.describe("Exact digest returned by plan_fleet_adoption"),
})
const adoptionCandidateOutputSchema = z.looseObject({
  category: z.string(),
  classification: z.string(),
  confidence: z.string(),
  id: z.string(),
  key: z.string(),
  missingZones: z.array(z.string()),
  presentZones: z.array(z.string()),
})
const adoptionGapOutputSchema = z.looseObject({
  candidate: z.looseObject({ id: z.string() }),
  gapKind: z.string(),
  outlierZones: z.array(z.string()),
})
const adoptionCandidatesOutputSchema = z.union([
  accountOutputSchema.extend({
    candidates: z.array(adoptionCandidateOutputSchema),
    coverageComplete: z.boolean(),
    gaps: z.looseObject({
      perZoneOutlierTally: z.record(z.string(), z.number().int()),
      presenceGaps: z.array(adoptionGapOutputSchema),
      valueGaps: z.array(adoptionGapOutputSchema),
    }),
    intentRevision: z.string(),
    summary: z.looseObject({
      candidates: z.number().int(),
      incompleteZones: z.array(z.string()),
      presenceGaps: z.number().int(),
      valueGaps: z.number().int(),
    }),
  }),
  errorOutputSchema,
])
const intentOutputSchema = z.union([
  accountOutputSchema.extend({
    document: fleetIntentDocumentSchema,
  }),
  errorOutputSchema,
])
const runtimeOutputSchema = z.union([
  runtimeStatusOutputSchema,
  errorOutputSchema,
])
const zoneAliasIntentValueOutputSchema = z.strictObject({
  kind: z.literal(ZONE_ALIAS_INTENT_KIND),
  redirect: z.strictObject({
    enabled: z.literal(true),
    includeSubdomains: z.boolean(),
    preservePath: z.boolean(),
    preserveQuery: z.boolean(),
    preserveSubdomains: z.boolean(),
    statusCode: z.union([
      z.literal(301),
      z.literal(302),
      z.literal(307),
      z.literal(308),
    ]),
    targetHost: z.string(),
    targetScheme: z.literal("https"),
  }),
  resourceEnvelope: z.literal(ZONE_ALIAS_RESOURCE_ENVELOPE),
  servingDns: z.strictObject({
    apex: z.literal(true),
    wildcard: z.boolean(),
  }),
  unexpectedResources: z.array(z.never()).max(0),
  unreadSurfaces: z.array(z.never()).max(0),
})
const zoneAliasPolicyOutputSchema = z.strictObject({
  allowedResources: z.array(z.string()),
  facet: z.strictObject({
    category: z.string(),
    description: z.string(),
    key: z.string(),
    label: z.string(),
  }),
  limitations: z.array(z.string()),
  requiredConstraints: z.strictObject({
    presenceConstraint: z.literal("required"),
    valueConstraint: z.literal("exact"),
  }),
  resourceEnvelope: z.literal(ZONE_ALIAS_RESOURCE_ENVELOPE),
  templates: z.array(z.strictObject({
    id: identifierSchema,
    sourceHost: z.string(),
    value: zoneAliasIntentValueOutputSchema,
  })),
  unexpectedResources: z.array(z.string()),
})
const hostnameScopedRateLimitValueOutputSchema = z.strictObject({
  hosts: z.array(z.string()).max(20),
  kind: z.literal(HOSTNAME_SCOPED_RATE_LIMIT_KIND),
  rateRules: z.array(z.looseObject({
    action: z.literal("block"),
    description: z.string(),
    enabled: z.literal(true),
    expression: z.string(),
    ratelimit: z.strictObject({
      characteristics: z.array(z.string()).length(2),
      mitigation_timeout: z.literal(10),
      period: z.literal(10),
      requests_per_period: z.number().int().positive(),
    }),
  })).max(1),
  skipRules: z.array(z.looseObject({
    action: z.literal("skip"),
    action_parameters: z.strictObject({
      phases: z.tuple([z.literal("http_ratelimit")]),
    }),
    description: z.string(),
    enabled: z.literal(true),
    expression: z.string(),
  })).max(1),
})
const hostnameScopedRateLimitPolicyOutputSchema = z.strictObject({
  facet: z.strictObject({
    category: z.string(),
    description: z.string(),
    key: z.string(),
    label: z.string(),
  }),
  freePlanLimits: z.strictObject({
    action: z.literal("block"),
    characteristics: z.tuple([z.literal("cf.colo.id"), z.literal("ip.src")]),
    mitigationTimeoutSeconds: z.literal(10),
    periodSeconds: z.literal(10),
    rulesPerZone: z.literal(1),
    ruleExpressionFields: z.tuple([z.literal("Path"), z.literal("Verified Bot")]),
    wafCustomRulesConsumed: z.literal(1),
  }),
  relationship: z.strictObject({
    firstPhase: z.literal("http_request_firewall_custom"),
    ratePhase: z.literal("http_ratelimit"),
    safety: z.string(),
  }),
  portability: z.strictObject({
    customResponse: z.string(),
  }),
  requiredConstraints: z.strictObject({
    presenceConstraint: z.literal("required"),
    valueConstraint: z.literal("exact"),
  }),
  templates: z.array(z.strictObject({
    id: identifierSchema,
    value: hostnameScopedRateLimitValueOutputSchema,
  })),
})

const READ_ONLY_EXTERNAL_ANNOTATIONS = Object.freeze({
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
  readOnlyHint: true,
})
const READ_ONLY_LOCAL_ANNOTATIONS = Object.freeze({
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
  readOnlyHint: true,
})
const APPLY_ANNOTATIONS = Object.freeze({
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: true,
  readOnlyHint: false,
})
const APPLY_LOCAL_ANNOTATIONS = Object.freeze({
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: false,
  readOnlyHint: false,
})

function jsonClone(value) {
  return JSON.parse(JSON.stringify(value))
}

function toolResult(result, summary, options = {}) {
  return {
    content: [
      { type: "text", text: summary },
      { type: "text", text: JSON.stringify(result) },
    ],
    ...(options.isError ? { isError: true } : {}),
    structuredContent: jsonClone(result),
  }
}

function redact(value, secrets) {
  let output = value
  for (const secret of secrets) {
    if (typeof secret === "string" && secret.length > 0) {
      output = output.replaceAll(secret, "[redacted]")
    }
  }
  return output
}

function errorEnvelope(error, secrets) {
  const planChanged = error instanceof AlignmentPlanChangedError
  const result = {
    error: {
      message: redact(
        error instanceof Error ? error.message : String(error),
        secrets,
      ),
      name: error instanceof Error ? error.name : "Error",
    },
    schemaVersion: FLEET_SERVICE_SCHEMA_VERSION,
    status: planChanged ? "plan-changed" : "error",
  }
  if (planChanged) {
    result.error.actualDigest = error.actualDigest
    result.error.expectedDigest = error.expectedDigest
  }
  const diagnostics = fleetErrorDiagnosticsSchema.safeParse(error?.diagnostics)
  if (diagnostics.success) result.error.diagnostics = redactDiagnostics(diagnostics.data, secrets)
  return result
}

function safeToolHandler(handler, secrets) {
  return async (input, context) => {
    try {
      return await handler(input, context)
    } catch (error) {
      const result = errorEnvelope(error, secrets)
      return toolResult(result, result.error.message, { isError: true })
    }
  }
}

function operationCount(planSet) {
  return planSet.plans.reduce(
    (total, plan) => total + plan.operations.length,
    0,
  )
}

function auditSummary(result) {
  const report = result.report
  return `Fleet audit found ${report.summary.findings} findings across ${report.summary.zones} zones`
}

function candidateSummary(result) {
  return `Fleet intent has ${result.summary.candidates} alignment candidates: ${result.summary.availableCandidates} ready and ${result.summary.blockedCandidates} blocked`
}

function planSummary(result) {
  if (result.status !== ALIGNMENT_PREPARATION_STATUS.PLANNED) {
    return `${result.facet?.label || "Alignment"} is ${result.status}: ${result.reason}`
  }
  return `${result.facet.label} plan ${result.planSet.digest} contains ${operationCount(result.planSet)} operations across ${result.planSet.plans.length} zones`
}

function batchPlanSummary(result) {
  if (result.status !== ALIGNMENT_PREPARATION_STATUS.PLANNED) {
    return `Alignment batch is ${result.status}: ${result.reason}`
  }
  return `Alignment batch ${result.planSet.digest} contains ${operationCount(result.planSet)} operations across ${result.planSet.plans.length} zones`
}

function applySummary(result) {
  if ([
    ALIGNMENT_PREPARATION_STATUS.ALIGNED,
    ALIGNMENT_PREPARATION_STATUS.BLOCKED,
  ].includes(result.status)) {
    return `${result.facet?.label || "Alignment"} is ${result.status}: ${result.reason}`
  }
  return `Alignment ${result.status}: ${result.execution.completed}/${result.execution.total} operations completed and ${result.verification.length} resources reread`
}

function intentSummary(result) {
  return `Fleet intent revision ${result.document.revision || "empty"} contains ${result.document.groups.length} groups and ${result.document.policies.length} policies`
}

function intentPlanSummary(result) {
  if (result.status !== "planned") {
    return `Fleet intent persistence is ${result.status}: ${result.reason}`
  }
  const changes = Object.values(result.diff).reduce((total, difference) => (
    total
      + difference.added.length
      + difference.changed.length
      + difference.removed.length
  ), 0)
  return `Fleet intent persistence plan ${result.planSet.digest} contains ${changes} collection changes and no Cloudflare API writes`
}

function reviewedPlanSummary(result, label) {
  if (result.status !== "planned") {
    return `${label} is ${result.status}: ${result.reason}`
  }
  return `${label} plan ${result.planSet.digest} contains ${operationCount(result.planSet)} Cloudflare operations`
}

function reviewedApplySummary(result, label) {
  if (!result.execution) {
    if (result.applied) return `${label} completed with status ${result.status}`
    return `${label} is ${result.status}: ${result.reason || "no mutation was required"}`
  }
  return `${label} ${result.status}: ${result.execution.completed}/${result.execution.total} operations completed and ${result.verification.length} resources reread`
}

function inputFingerprint(value) {
  return `sha256:${createHash("sha256")
    .update(stableString(value))
    .digest("hex")}`
}

const confirmationDecisionSchema = z.enum([
  CONFIRMATION_DECISION.APPROVE,
  CONFIRMATION_DECISION.DECLINE,
])
const reviewDecisionSchema = z.enum([
  CONFIRMATION_DECISION.REVIEWED,
  CONFIRMATION_DECISION.DECLINE,
])

function confirmationResponseSchema(count, approvalMode) {
  return z.strictObject(Object.fromEntries(
    confirmationFieldKeys(count).map((key, index) => [
      key,
      approvalMode === CONFIRMATION_APPROVAL_MODE.BATCH && index < count - 1
        ? reviewDecisionSchema
        : confirmationDecisionSchema,
    ]),
  ))
}

function acceptedConfirmation(inputResponses, count, approvalMode) {
  if (approvalMode === CONFIRMATION_APPROVAL_MODE.BATCH && count < 2) return undefined
  return acceptedContent(
    inputResponses,
    CONFIRMATION_KEY,
    confirmationResponseSchema(count, approvalMode),
  )
}

function confirmationWasDeclined(confirmation) {
  return Object.values(confirmation).includes(CONFIRMATION_DECISION.DECLINE)
}

function operationSummaryLines(count) {
  return count > 1 ? [`Operations: ${count}`] : []
}

function reviewedConfirmationForm(title, plan, options = {}) {
  const operations = plan.planSet.preview
  const summaryLines = []
  if (plan.activityId) summaryLines.push(`Activity: ${plan.activityId}`)
  if (Array.isArray(plan.changes)) {
    summaryLines.push(`Changes: ${plan.changes.length}`)
  }
  summaryLines.push(...operationSummaryLines(operations.length))
  let reviewItems
  if (plan.reviewItems) {
    reviewItems = plan.reviewItems
  } else if (operations.length > 0) {
    reviewItems = operationReviewItems(operations)
  } else if (plan.diff) {
    reviewItems = intentReviewItems(plan)
  } else {
    reviewItems = [{
      lines: [
        "Cloudflare API writes: none",
        "The plan digest binds the complete selected-backend request",
      ],
      title: "Review persisted change",
    }]
  }
  return buildConfirmationForm({
    accountId: plan.accountId,
    approvalMode: options.approvalMode,
    heading: `Review ${title}`,
    planSet: plan.planSet,
    reviewItems,
    summaryLines,
  })
}

function reviewedPlanChanged(plan, expectedDigest, action) {
  return {
    accountId: plan.accountId,
    action,
    actualDigest: plan.planSet?.digest || null,
    expectedDigest,
    reason: "The fresh reviewed plan does not match the requested approval digest",
    schemaVersion: FLEET_SERVICE_SCHEMA_VERSION,
    status: "plan-changed",
  }
}

function reviewedConfirmationOutcome(accountId, action, status, reason) {
  return {
    accountId,
    action,
    reason,
    schemaVersion: FLEET_SERVICE_SCHEMA_VERSION,
    status,
  }
}

function declinedConfirmationReason(subject, action) {
  const outcome = action === "cancel" ? "cancelled" : "declined"
  return `${subject} confirmation was ${outcome}`
}

function reviewedRequestState(
  value,
  accountId,
  action,
  fingerprint,
  planDigest,
  approvalMode,
) {
  const parsed = reviewedRequestStateSchema.safeParse(value)
  return parsed.success
    && parsed.data.accountId === accountId
    && parsed.data.action === action
    && parsed.data.approvalMode === approvalMode
    && parsed.data.fingerprint === fingerprint
    && parsed.data.planDigest === planDigest
    ? parsed.data
    : null
}

function confirmationForm(plan) {
  const operations = plan.planSet.preview
  return buildConfirmationForm({
    accountId: plan.accountId,
    heading: `Review alignment: ${plan.facet.label}`,
    planSet: plan.planSet,
    reviewItems: operationReviewItems(operations),
    summaryLines: operationSummaryLines(operations.length),
  })
}

function batchConfirmationForm(plan) {
  const operations = plan.planSet.preview
  return buildConfirmationForm({
    accountId: plan.accountId,
    approvalMode: CONFIRMATION_APPROVAL_MODE.BATCH,
    heading: "Review alignment batch",
    planSet: plan.planSet,
    reviewItems: operationReviewItems(operations),
    summaryLines: [
      `Scopes: ${plan.alignments.length}`,
      ...operationSummaryLines(operations.length),
    ],
  })
}

function planChangedResult(plan, expectedDigest) {
  return {
    accountId: plan.accountId,
    actualDigest: plan.planSet?.digest || null,
    expectedDigest,
    reason: "The fresh alignment plan does not match the requested approval digest",
    schemaVersion: FLEET_SERVICE_SCHEMA_VERSION,
    selector: plan.selector,
    status: "plan-changed",
  }
}

function confirmationOutcome(accountId, selector, status, reason) {
  return {
    accountId,
    reason,
    schemaVersion: FLEET_SERVICE_SCHEMA_VERSION,
    selector,
    status,
  }
}

function alignmentRequestState(value, accountId, selector, planDigest) {
  const parsed = requestStateSchema.safeParse(value)
  if (!parsed.success
    || parsed.data.accountId !== accountId
    || parsed.data.planDigest !== planDigest) return null
  let stateSelector
  try {
    stateSelector = normalizeAlignmentSelector(parsed.data.selector)
  } catch {
    return null
  }
  return stableString(stateSelector) === stableString(selector)
    ? parsed.data
    : null
}

function batchRequestState(value, accountId, selectors) {
  const parsed = batchRequestStateSchema.safeParse(value)
  if (!parsed.success || parsed.data.accountId !== accountId) return null
  let stateSelectors
  try {
    stateSelectors = normalizeAlignmentSelectors(parsed.data.selectors)
  } catch {
    return null
  }
  return stableString(stateSelectors) === stableString(selectors)
    ? parsed.data
    : null
}

function resultIsExecutionError(result) {
  return [
    OPERATION_ACTIVITY_STATUS.VERIFICATION_FAILED,
    OPERATION_ACTIVITY_STATUS.WRITE_FAILED,
  ].includes(result.status)
}

function lazyConfiguredFleetService(options) {
  let service
  return new Proxy({}, {
    get(_target, property) {
      service ||= createConfiguredFleetService(options)
      return service[property]
    },
  })
}

export function createFleetMcpServer(options = {}) {
  const environment = options.environment || process.env
  const stderr = options.stderr || process.stderr
  const hostedBackend = environment.CLOUDFLARE_FLEET_BACKEND !== "local"
    && (environment.CLOUDFLARE_FLEET_BACKEND === "hosted" || Boolean(environment.CLOUDFLARE_FLEET_URL))
  const stateReadAnnotations = hostedBackend ? READ_ONLY_EXTERNAL_ANNOTATIONS : READ_ONLY_LOCAL_ANNOTATIONS
  const stateApplyAnnotations = { ...APPLY_LOCAL_ANNOTATIONS, openWorldHint: hostedBackend }
  const service = options.service || lazyConfiguredFleetService({
    environment,
    policyFile: options.policyFile,
    stateFile: options.stateFile,
  })
  const inspectRuntime = options.diagnoseRuntime || diagnoseFleetRuntime
  const auditFleet = options.auditFleet || ((auditOptions) => collectFleetAudit({
    deep: auditOptions.deep,
    environment,
    onProgress: auditOptions.onProgress,
    policyFile: options.policyFile,
    signal: auditOptions.signal,
    stateFile: service.stateFile,
  }))
  const requestStateCodec = createRequestStateCodec({
    bind: (context) => context.mcpReq.method,
    key: options.requestStateKey || randomBytes(32),
    ttlSeconds: options.requestStateTtlSeconds || REQUEST_STATE_TTL_SECONDS,
  })
  const server = new McpServer(
    {
      name: MCP_SERVER_NAME,
      version: PACKAGE_VERSION,
    },
    {
      capabilities: { tools: {} },
      inputRequired: { maxRounds: 2 },
      instructions: [
        "Use Cloudflare's CLI, API, or official MCP directly for routine reads and changes, including listing one Worker's bindings, looking up a zone ID, or checking a DNS record. Use Fleet for fleet inventory, cross-resource dependencies, posture, policy drift and alignment, incident assessment, and reviewed changes with activity history and recovery. Never use a direct write to bypass a blocked Fleet plan, confirmation, or recovery step.",
        "Start outstanding-work review with list_review_queue. Misalignments, undecided differences, and read issues are distinct queues. Counts use facets. Each facet can span multiple zone cells. summary.ungovernedFacets equals decisions plus decisionsAwaitingReads. The latter need more readable evidence before appearing as decisions. Small scopes name every affected zone. Larger scopes give representative samples and a zoneCount. Each governed sample includes the expected summary for that zone. Use revision-bound continuation and inspect the full evidence before planning. An empty queue requires configured intent and complete readable coverage before claiming alignment. Preserve expected gaps and unresolved policy evidence.",
        "For Fleet work, use list_fleet_policies for intent, list_activity for history, or fleet://catalog/retrieval for available resources. Resolve missing IDs for Fleet plans with list_zones and list_resources. Use list_facets for normalized keys and inspect_facet to explain observed state and governing intent. Prefer summaries unless detail or full views are needed. Cursors bind account, query, and revision. Restart without a cursor after a revision change. Honor coverage, truncation, and freshness. History cannot establish live state. An unavailable facet leaves its policy unresolved. Never infer matching or actionable counts from its absence. Inspect saved intent through get_fleet_policy and edit it through the intent plan/apply workflow. Alignment planning reads selected surfaces and rule phases across all account zones to preserve source discovery and policy composition. Incomplete coverage blocks alignment and cannot prove absence.",
        "Preserve error.diagnostics including the hosted requestId when reporting failures. A timed-out write may have succeeded. Inspect activity and resources before considering another write. Use get_runtime_status when Fleet setup, paths, credentials, or permissions are uncertain. CLOUDFLARE_FLEET_URL selects the shared hosted D1 backend with no local fallback. Only an explicit local backend uses private files. Use check_hosted_release for an explicitly selected locked self-hosting archive before an operator deploy, and verify_hosted_release afterward. These read-only checks use the operator-configured release directory and Wrangler configuration. They never deploy or migrate. Live checks require local Cloudflare read credentials. Post-deployment verification also requires hosted Access credentials.",
        "Use get_fleet_state for export or archive inspection and plan_state_reconciliation/apply_state_reconciliation for reviewed history-preserving migration. Use plan_activity_recovery/apply_activity_recovery to close an interrupted pending journal with an unknown outcome after stopping old clients and independently inspecting affected resources. Use the activity undo tools for a verified reversible write. Use read and plan tools before mutations. GET reads honor Retry-After with bounded retries and a shared cooldown within each API client. Cancellation stops waiting reads before dispatch. Mutation requests are never automatically retried.",
        "For a Worker incident or schedule finding, call inspect_worker with worker (exact name) or findingId (supported trigger finding ID). The past window defaults to one hour and accepts up to 24 hours. Empty selectors and worker_name are invalid. Read each version's handlerEvidence independently of other metadata. The assets-only-metadata source identifies a recognized no-script static-assets deployment. Other missing handlers remain unknown. Preserve reasonCode/reason without assuming a permission failure. Invocation counts deduplicate $metadata.requestId and legacy $workers.requestId per page and exclude console messages. Do not infer total HTTP failure rates. CPU and wall time measure observed execution in milliseconds. Do not infer scheduler delay from them. Effective logging.enabled uses nested logs.enabled before legacy observability.enabled. observabilityEnabled preserves the legacy setting. persist and headSamplingRate report explicit settings or unknowns. Pass logs:false to skip invocation reads.",
        "Record and verify Worker incidents explicitly to preserve assessment history. Use plan_worker_intent and apply_worker_intent for disabled, exact, or unmanaged schedule intent with owning deployment configuration and reconciliation. Use worker-schedules-update through plan_fleet_change and apply_fleet_change for reviewed schedule-only writes, then verify_worker_incident after propagation and the activity undo tools for guarded recovery. Verify observed health separately from configuration acceptance. Fleet exposes no Worker source, arbitrary local paths, or raw log payloads.",
        "Use describe_zone_alias_policy for the strict reusable canonical-web-passthrough facet and describe_hostname_scoped_rate_limit_policy for the paired Free-plan rate rule and host-scope skip, then persist either through plan_fleet_intent and apply_fleet_intent. Remediate drift through the ordinary alignment tools.",
        "Use plan_facet_intent and apply_facet_intent to accept each selected zone's exact current state, including absence, or assign a source value to several groups at once without composing a full JSON document. Use saved mode with policyId to change coverage while preserving an existing expectation, including custom values. These operations refresh the selected surfaces, replace conflicting exceptions inside the chosen scope, preserve outside intent unless absentOutside is explicit, and persist intent only. Save get_fleet_intent before changes for recovery through revision-safe plan_fleet_intent/apply_fleet_intent.",
        "Use list_adoption_candidates to see ungoverned facets and coverage gaps with named outlier zones, then plan_fleet_adoption and apply_fleet_adoption to save intent without writing Cloudflare resources. Adoption defaults new presence to required so gaps surface as drift. Use plan_alignment/apply_alignment or apply_alignments to enforce saved intent.",
        "Use plan_fleet_change/apply_fleet_change when an edit requires Fleet review, journaling, and verification. For cross-zone rule copies use kind ruleset-rule-copy, exact source IDs from list_resources, and explicit targetZoneIds. Dashboard selections have no effect. Portability checks block unsafe dependency remapping. Use plan_fleet_changes and apply_fleet_changes for multiple changes under one Fleet review. One blocked or overlapping member blocks the batch. Worker schedules require the single-change workflow.",
        "Persistence-only tools verify saved state without Cloudflare writes. Apply tools bind the exact request to signed elicitation state and present compact reviews of changed fields. Fleet replans under the shared write lock, journals Cloudflare writes before execution, and verifies affected live resources. Single changes require approval of each review field. For batches, mark each paginated field reviewed and then approve the whole batch separately. Review acknowledgements never authorize writes. Navigate between fields to see every operation. If a client clips the review, resize it or review in the CLI or dashboard before approval. Fleet intent persistence is revision-safe and guarded undo is blocked when live state drifts.",
      ].join("\n\n"),
      requestState: { verify: requestStateCodec.verify },
    },
  )
  const secrets = [environment.CLOUDFLARE_API_TOKEN, environment.CLOUDFLARE_FLEET_ACCESS_CLIENT_ID, environment.CLOUDFLARE_FLEET_ACCESS_CLIENT_SECRET, environment.CLOUDFLARE_FLEET_ACCESS_TOKEN]

  function reviewedMutationHandler(configuration) {
    return safeToolHandler(async (input, context) => {
      const request = configuration.request(input)
      const planDigest = input.planDigest
      const fingerprint = inputFingerprint(request)
      const requestState = context.mcpReq.requestState()
      if (requestState !== undefined) {
        const state = reviewedRequestState(
          requestState,
          service.accountId,
          configuration.action,
          fingerprint,
          planDigest,
          configuration.approvalMode || CONFIRMATION_APPROVAL_MODE.PER_ITEM,
        )
        if (!state) {
          const result = reviewedConfirmationOutcome(
            service.accountId,
            configuration.action,
            "confirmation-invalid",
            "Signed confirmation state does not match this account, action, request, or plan digest",
          )
          return toolResult(result, result.reason, { isError: true })
        }
        const response = inputResponse(
          context.mcpReq.inputResponses,
          CONFIRMATION_KEY,
        )
        if (response.kind === "elicit"
          && ["cancel", "decline"].includes(response.action)) {
          const result = reviewedConfirmationOutcome(
            service.accountId,
            configuration.action,
            "confirmation-declined",
            declinedConfirmationReason(configuration.title, response.action),
          )
          return toolResult(result, result.reason)
        }
        const confirmation = acceptedConfirmation(
          context.mcpReq.inputResponses,
          state.confirmationCount,
          state.approvalMode,
        )
        if (!confirmation) {
          const result = reviewedConfirmationOutcome(
            service.accountId,
            configuration.action,
            "confirmation-invalid",
            "Confirmation must answer every review field with a valid decision",
          )
          return toolResult(result, result.reason, { isError: true })
        }
        if (confirmationWasDeclined(confirmation)) {
          const result = reviewedConfirmationOutcome(
            service.accountId,
            configuration.action,
            "confirmation-declined",
            declinedConfirmationReason(configuration.title, "decline"),
          )
          return toolResult(result, result.reason)
        }
        const result = await configuration.apply(request, planDigest, {
          onProgress: createProgressReporter(
            stderr,
            `[mcp:${configuration.toolName}]`,
          ),
          signal: context.mcpReq.signal,
        })
        return toolResult(
          result,
          reviewedApplySummary(result, configuration.title),
          { isError: resultIsExecutionError(result) },
        )
      }
      if (context.mcpReq.inputResponses !== undefined) {
        const result = reviewedConfirmationOutcome(
          service.accountId,
          configuration.action,
          "confirmation-invalid",
          "Confirmation responses require signed request state",
        )
        return toolResult(result, result.reason, { isError: true })
      }

      const plan = await configuration.plan(request, {
        onProgress: createProgressReporter(
          stderr,
          `[mcp:${configuration.toolName}]`,
        ),
        retryReadOnlyNetworkFailure: true,
        signal: context.mcpReq.signal,
        transportStage: HOSTED_TRANSPORT_STAGE.PRE_CONFIRMATION_REPLAN,
      })
      if (plan.status !== "planned") {
        return toolResult(
          plan,
          reviewedPlanSummary(plan, configuration.title),
        )
      }
      if (plan.planSet.digest !== planDigest) {
        const result = reviewedPlanChanged(
          plan,
          planDigest,
          configuration.action,
        )
        return toolResult(result, result.reason)
      }
      const confirmation = reviewedConfirmationForm(
        configuration.title,
        plan,
        { approvalMode: configuration.approvalMode },
      )
      const signedState = await requestStateCodec.mint({
        accountId: service.accountId,
        action: configuration.action,
        approvalMode: configuration.approvalMode || CONFIRMATION_APPROVAL_MODE.PER_ITEM,
        confirmationCount: confirmation.fieldCount,
        fingerprint,
        planDigest,
      }, context)
      return inputRequired({
        inputRequests: {
          [CONFIRMATION_KEY]: inputRequired.elicit({
            message: confirmation.message,
            requestedSchema: confirmation.requestedSchema,
          }),
        },
        requestState: signedState,
      })
    }, secrets)
  }

  server.registerTool(
    "get_runtime_status",
    {
      annotations: READ_ONLY_EXTERNAL_ANNOTATIONS,
      description: "Inspect Fleet's selected backend, endpoint, local paths, credential presence, runtime, and prerequisites. Optional live checks verify hosted API/D1 readiness or standalone zone access. Secret values are never returned.",
      inputSchema: runtimeStatusInputSchema,
      outputSchema: runtimeOutputSchema,
      title: "Diagnose Cloudflare Fleet runtime",
    },
    safeToolHandler(async ({ live }, context) => {
      const result = await inspectRuntime({
        environment,
        live,
        policyFile: options.policyFile,
        signal: context.mcpReq.signal,
        stateFile: options.stateFile,
      })
      const summary = result.status === "ready"
        ? `Cloudflare Fleet is ready: ${result.summary.pass} checks passed`
        : `Cloudflare Fleet needs attention: ${result.summary.fail} failed and ${result.summary.warning} warned`
      return toolResult(result, summary)
    }, secrets),
  )
  const stateRequestSchema = z.strictObject({
    state: z.json().describe("Complete account-scoped state export from get_fleet_state for comparison with hosted state"),
    intentSource: z.enum(["incoming", "hosted"]).describe("Choose which complete intent document to keep when reconciling history"),
  })
  for (const [name, verify] of [["check_hosted_release", false], ["verify_hosted_release", true]]) {
    server.registerTool(name, {
      title: verify ? "Verify the selected self-hosted release" : "Inspect self-hosting release prerequisites",
      description: "Read-only release inspection on the MCP client machine, never a hosted self-update endpoint. Paths are fixed by CLOUDFLARE_FLEET_RELEASE_DIR and CLOUDFLARE_FLEET_WRANGLER_CONFIG, not tool arguments. Requires an explicit package version and an extracted self-hosting archive installed with npm ci and build:hosted. Live preflight reads serving deployment and D1 migration names using local account credentials; verify also checks authenticated release identity/storage and anonymous Access rejection. Does not deploy, apply migrations, save state, or authorize a write.",
      annotations: READ_ONLY_EXTERNAL_ANNOTATIONS,
      inputSchema: verify ? hostedReleaseVerifyInputSchema : hostedReleaseCheckInputSchema,
      outputSchema: z.union([hostedReleaseCheckOutputSchema, errorOutputSchema]),
    }, safeToolHandler(async (input, context) => {
      const inspect = options.inspectHostedRelease || (await import("./hosted-release-check.mjs")).inspectHostedRelease
      const result = await inspect({ ...input, verify, environment, signal: context.mcpReq.signal })
      return toolResult(result, `Hosted release ${result.operation}: ${result.status}`, { isError: result.status !== "ready" })
    }, secrets))
  }
  const stateOutputSchema = z.union([accountOutputSchema.extend({
    state: z.json().optional(), archives: z.array(z.json()).optional(), archiveId: z.string().optional(),
    archivesLimited: z.boolean().optional(), summary: z.json().optional(), planSet: z.json().optional(),
    diff: z.array(z.json()).optional(), target: z.json().optional(), reviewItems: z.array(z.json()).optional(),
    entry: z.json().optional(), activityId: identifierSchema.optional(), outcome: z.literal("unknown").optional(),
  }), errorOutputSchema])
  server.registerTool("get_fleet_state", {
    title: "Export selected Fleet state or a hosted recovery archive",
    description: "Read the complete account-scoped state for backup and reviewed reconciliation, plus bounded hosted archive metadata. Never writes Cloudflare configuration.",
    annotations: READ_ONLY_EXTERNAL_ANNOTATIONS,
    inputSchema: z.strictObject({ archiveId: identifierSchema.optional().describe("Exact hosted archive ID from a previous export. Omit to export current state") }), outputSchema: stateOutputSchema,
  }, safeToolHandler(async ({ archiveId }) => {
    const result = await service.getState(archiveId)
    return toolResult(result, "Fleet state exported from the selected backend")
  }, secrets))
  server.registerTool("plan_state_reconciliation", {
    title: "Plan shared Fleet state reconciliation",
    description: "Prepare a hosted state migration or archive restore from a complete account export. Choose which intent document to keep, combine distinct activity and incident records, and return a review digest. Pending activity blocks reconciliation. Use plan_activity_recovery to review an interrupted journal separately.",
    annotations: READ_ONLY_EXTERNAL_ANNOTATIONS, inputSchema: stateRequestSchema, outputSchema: stateOutputSchema,
  }, safeToolHandler(async (input) => {
    const result = await service.planState(input)
    return toolResult(result, "Reviewed state reconciliation prepared without changing either store")
  }, secrets))
  server.registerTool("apply_state_reconciliation", {
    title: "Apply reviewed Fleet state reconciliation",
    description: "Commit a reviewed hosted state migration or archive restore using the same export and intent choice from plan_state_reconciliation. After signed approval, replan under the lock, reject changed revisions, archive previous state, and verify saved documents. This writes hosted Fleet storage only.",
    annotations: APPLY_ANNOTATIONS,
    inputSchema: stateRequestSchema.extend({ planDigest: digestSchema.describe("Exact digest returned by plan_state_reconciliation") }), outputSchema: stateOutputSchema,
  }, reviewedMutationHandler({
    action: "state-reconciliation-apply", toolName: "apply_state_reconciliation", title: "Fleet state reconciliation",
    request: ({ planDigest: _digest, ...input }) => input,
    plan: (input) => service.planState(input),
    apply: (input, digest) => service.applyState(input, digest),
  }))

  server.registerTool("plan_activity_recovery", {
    title: "Review an interrupted hosted activity",
    description: "Prepare review to close one interrupted hosted write journal after its lease expires. Find the pending ID with list_activity, stop old clients, and independently inspect affected resources before acknowledging the investigation. The plan preserves the original operation with an unknown outcome. Use plan_activity_undo for a verified reversible write or plan_state_reconciliation for a state migration or restore.",
    annotations: READ_ONLY_EXTERNAL_ANNOTATIONS, inputSchema: activityRecoverySchema, outputSchema: stateOutputSchema,
  }, safeToolHandler(async (input) => toolResult(await service.planRecovery(input), "Interrupted activity recovery review prepared"), secrets))
  server.registerTool("apply_activity_recovery", {
    title: "Close an interrupted hosted activity after review",
    description: "Close one interrupted hosted write journal with an unknown outcome. Pass the same investigation inputs and digest from plan_activity_recovery. After signed approval, recheck the lease and exact pending journal, retain the original plans with automatic undo unavailable, and verify the journal update. This writes Fleet storage only and unblocks later reviewed writes. Use apply_activity_undo for a verified reversible write.",
    annotations: APPLY_ANNOTATIONS,
    inputSchema: activityRecoverySchema.extend({ planDigest: digestSchema.describe("Exact digest returned by plan_activity_recovery") }), outputSchema: stateOutputSchema,
  }, reviewedMutationHandler({
    action: "activity-recovery-apply", toolName: "apply_activity_recovery", title: "Interrupted Fleet activity",
    request: ({ planDigest: _digest, ...input }) => input,
    plan: (input) => service.planRecovery(input),
    apply: (input, digest) => service.applyRecovery(input, digest),
  }))

  const workerOutputSchema = z.union([accountOutputSchema, errorOutputSchema])
  for (const [name, method, schema, description, readOnly] of [
    ["inspect_worker", "inspect", workerInspectionSchema, "Diagnose a Worker incident or schedule finding against serving versions, handlers, and saved intent. For bindings alone, use Cloudflare directly. Supply worker (exact name) or findingId (supported trigger finding ID) and optionally a bounded past window. Returns redacted configuration, per-version handlerEvidence and fixed metadata reasons, deduplicated current/legacy invocation counts per page, nullable CPU/wall time in milliseconds, effective nested logging settings, separate HTTP statuses, and explicit coverage. Recognized assets-only metadata means no script handlers. Other unavailable handlers remain unknown. Pass logs:false to skip invocation reads, or the original start/end with the next cursor to paginate. Does not retrieve source or save an incident.", true],
    ["record_worker_incident", "record", workerInspectionSchema, "Capture fresh scoped Worker evidence as an append-only selected-backend incident assessment, linking the prior assessment without erasing it. Requires worker or a supported findingId, and preserves per-version handlerEvidence and fixed metadata reasons. Does not change Cloudflare resources.", false],
    ["list_worker_incidents", "history", workerHistorySchema, "Read paginated incident history, supersession links and explicit schedule intent for one Worker.", true],
    ["verify_worker_incident", "verify", workerVerificationSchema, "Verify this Worker's recorded schedule change using only evidence after the propagation grace period, and save the new assessment. Distinguishes configuration acceptance, propagation pending, observed failures, awaiting evidence and observed health.", false],
    ["plan_worker_intent", "planIntent", workerIntentInputSchema, "Plan revision-safe selected-backend schedule intent: disabled, exact desired set, or unmanaged. Include the owning configuration and reviewed reconciliation step; no arbitrary local file is edited.", true],
  ]) {
    server.registerTool(name, {
      title: name.replaceAll("_", " "), description,
      annotations: readOnly ? READ_ONLY_EXTERNAL_ANNOTATIONS : { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      inputSchema: schema,
      outputSchema: method === "inspect" ? z.union([workerReportOutputSchema, errorOutputSchema])
        : ["record", "verify"].includes(method) ? z.union([accountOutputSchema.extend({ record: workerIncidentOutputSchema }), errorOutputSchema])
        : method === "history" ? z.union([accountOutputSchema.extend({ records: z.array(workerIncidentOutputSchema).max(50), nextOffset: z.number().int().nullable(), intent: z.json(), revision: z.string() }), errorOutputSchema])
        : planOutputSchema,
    }, safeToolHandler(async (input, context) => {
      const result = await service.workers[method](input, { signal: context.mcpReq.signal })
      return toolResult(result, result.summary || result.reason || `Worker diagnostics ${result.status}`)
    }, secrets))
  }
  server.registerTool("apply_worker_intent", {
    title: "Save reviewed Worker schedule intent",
    description: "Persist only the exact reviewed schedule intent after signed interactive confirmation and revision checking. Does not modify deployment files or Cloudflare schedules.",
    annotations: stateApplyAnnotations,
    inputSchema: z.strictObject({
      input: workerIntentInputSchema.describe("Same Worker, desired schedule intent, and records revision used for the plan"),
      planDigest: digestSchema.describe("Exact digest returned by plan_worker_intent"),
    }),
    outputSchema: workerOutputSchema,
  }, reviewedMutationHandler({
    action: "worker-intent-apply", toolName: "apply_worker_intent", title: "Worker schedule intent",
    request: (input) => input.input,
    plan: (input, options) => service.workers.planIntent(input, options),
    apply: (input, digest, options) => service.workers.applyIntent(input, digest, options),
  }))

  server.registerTool(
    "audit_fleet",
    {
      annotations: READ_ONLY_EXTERNAL_ANNOTATIONS,
      description: "Audit live Cloudflare fleet posture without writing, including canonical alias redirect semantics and independent web attachments. Deep mode adds bounded account, delegation, endpoint, and dependency checks, including independent Worker Cron/handler mismatches with explicit unknown coverage when metadata is missing. All-invocation errors are not HTTP failure rates.",
      inputSchema: z.strictObject({
        deep: z.boolean().default(false).describe("Include additional account, endpoint, delegation, and dependency checks"),
      }),
      outputSchema: auditOutputSchema,
      title: "Audit Cloudflare fleet",
    },
    safeToolHandler(async ({ deep }, context) => {
      const report = await auditFleet({
        deep,
        onProgress: createProgressReporter(stderr, "[mcp:audit_fleet]"),
        signal: context.mcpReq.signal,
      })
      const result = {
        report,
        schemaVersion: FLEET_SERVICE_SCHEMA_VERSION,
        status: "ok",
      }
      return toolResult(result, auditSummary(result))
    }, secrets),
  )

  server.registerTool(
    "describe_zone_alias_policy",
    {
      annotations: READ_ONLY_LOCAL_ANNOTATIONS,
      description: "Return the strict reusable canonical web passthrough facet, allowed resource envelope, and initial compatibility-domain templates without reading or writing Cloudflare.",
      inputSchema: emptyInputSchema,
      outputSchema: zoneAliasPolicyOutputSchema,
      title: "Describe canonical zone alias policy",
    },
    safeToolHandler(async () => {
      const result = describeZoneAliasPolicy()
      return toolResult(
        result,
        `Canonical zone alias policy has ${result.templates.length} initial templates`,
      )
    }, secrets),
  )

  server.registerTool(
    "describe_hostname_scoped_rate_limit_policy",
    {
      annotations: READ_ONLY_LOCAL_ANNOTATIONS,
      description: "Return the typed Free-plan rate rule and complementary custom WAF host-scope skip posture without reading or writing Cloudflare.",
      inputSchema: emptyInputSchema,
      outputSchema: hostnameScopedRateLimitPolicyOutputSchema,
      title: "Describe hostname-scoped rate-limit policy",
    },
    safeToolHandler(async () => {
      const result = describeHostnameScopedFreeRateLimitPolicy()
      return toolResult(
        result,
        "Hostname-scoped Free rate-limit policy pairs one rate rule with one earlier WAF skip",
      )
    }, secrets),
  )

  server.registerTool(
    "get_fleet_intent",
    {
      annotations: stateReadAnnotations,
      description: "Export the complete revisioned fleet intent document for reviewed editing. Prefer list_fleet_policies and get_fleet_policy for routine lookup; this complete export can be large. Does not read or write Cloudflare.",
      inputSchema: emptyInputSchema,
      outputSchema: intentOutputSchema,
      title: "Get fleet intent",
    },
    safeToolHandler(async () => {
      const result = await service.getIntent()
      return toolResult(result, intentSummary(result))
    }, secrets),
  )

  server.registerTool(
    "plan_fleet_intent",
    {
      annotations: stateReadAnnotations,
      description: "Validate a complete desired fleet intent document against its current account and revision, then return an exact digest-bound collection diff without persisting it.",
      inputSchema: intentInputSchema,
      outputSchema: planOutputSchema,
      title: "Plan fleet intent persistence",
    },
    safeToolHandler(async ({ document }) => {
      const result = await service.planIntent(document)
      return toolResult(
        result,
        intentPlanSummary(result),
      )
    }, secrets),
  )

  server.registerTool(
    "apply_fleet_intent",
    {
      annotations: stateApplyAnnotations,
      description: "Persist only the exact reviewed complete fleet intent document after signed interactive confirmation, exclusive locking, fresh revision validation, and digest comparison.",
      inputSchema: intentApplyInputSchema,
      outputSchema: applyOutputSchema,
      title: "Apply reviewed fleet intent",
    },
    reviewedMutationHandler({
      action: "fleet-intent-apply",
      apply: (document, digest, commandOptions) => (
        service.applyIntent(document, digest, commandOptions)
      ),
      plan: (document, commandOptions) => (
        service.planIntent(document, commandOptions)
      ),
      request: (input) => input.document,
      title: "fleet intent persistence",
      toolName: "apply_fleet_intent",
    }),
  )

  server.registerTool("plan_facet_intent", {
    annotations: READ_ONLY_EXTERNAL_ANNOTATIONS,
    description: "Read selected facets live and prepare exact current-state acceptance or one observed value for multiple groups. Required reads must complete. Selected scope replaces conflicting exceptions; unrelated facets and outside scope remain. No Cloudflare writes. Save get_fleet_intent before editing for revision-safe recovery through the intent plan/apply tools.",
    inputSchema: z.object({
      request: facetIntentRequestSchema.describe("Exact facets, target scopes, and the mode for selecting their expected state"),
    }),
    outputSchema: planOutputSchema,
    title: "Plan intent for selected facets and groups",
  }, safeToolHandler(async ({ request }) => {
    const result = await service.planFacetIntent(request)
    return toolResult(result, intentPlanSummary(result))
  }, secrets))

  server.registerTool("apply_facet_intent", {
    annotations: stateApplyAnnotations,
    description: "Save reviewed current-state or multi-group facet intent after signed confirmation. Re-read live values and intent under the shared lock; changed state invalidates the digest. This changes saved intent only.",
    inputSchema: z.object({
      request: facetIntentRequestSchema.describe("Same facets, scopes, and expectation mode used for the plan"),
      planDigest: digestSchema.describe("Exact digest returned by plan_facet_intent"),
    }),
    outputSchema: applyOutputSchema,
    title: "Save reviewed facet intent",
  }, reviewedMutationHandler({
    action: "facet-intent-apply",
    apply: (request, digest, context) => service.applyFacetIntent(request, digest, context),
    plan: (request, context) => service.planFacetIntent(request, context),
    request: (input) => input.request,
    title: "facet intent persistence",
    toolName: "apply_facet_intent",
  }))

  server.registerTool(
    "list_adoption_candidates",
    {
      annotations: READ_ONLY_EXTERNAL_ANNOTATIONS,
      description: "Read complete live fleet inventory and list ungoverned facets as adoption candidates, with a gaps lens (present-on-most/missing-on-few) and named outlier zones. Incomplete inventory is reported, never treated as absence.",
      inputSchema: adoptionListInputSchema,
      outputSchema: adoptionCandidatesOutputSchema,
      title: "List fleet adoption candidates",
    },
    safeToolHandler(async ({ filters }, context) => {
      const result = await service.listAdoptionCandidates({
        onProgress: createProgressReporter(stderr, "[mcp:list_adoption_candidates]"),
        signal: context.mcpReq.signal,
      })
      const filtered = applyAdoptionFilters(result, filters || {})
      return toolResult(
        filtered,
        `${filtered.summary.presenceGaps} presence gaps, ${filtered.summary.valueGaps} value gaps`,
      )
    }, secrets),
  )

  server.registerTool(
    "plan_fleet_adoption",
    {
      annotations: READ_ONLY_EXTERNAL_ANNOTATIONS,
      description: "Build the next fleet intent document from selected adoption candidates (required presence by default) plus any exemptions, and return an exact digest-bound diff without persisting it.",
      inputSchema: adoptionPlanInputSchema,
      outputSchema: planOutputSchema,
      title: "Plan fleet adoption",
    },
    safeToolHandler(async ({ request }, context) => {
      const result = await service.planAdoption(request, {
        onProgress: createProgressReporter(stderr, "[mcp:plan_fleet_adoption]"),
        signal: context.mcpReq.signal,
      })
      return toolResult(result, intentPlanSummary(result))
    }, secrets),
  )

  server.registerTool(
    "apply_fleet_adoption",
    {
      annotations: APPLY_ANNOTATIONS,
      description: "Persist only the exact reviewed adoption after signed interactive confirmation, exclusive locking, fresh revision validation, and digest comparison. Adds governance policies (and any exemption acknowledgements) to fleet intent; performs no Cloudflare write.",
      inputSchema: adoptionApplyInputSchema,
      outputSchema: applyOutputSchema,
      title: "Apply reviewed fleet adoption",
    },
    reviewedMutationHandler({
      action: "fleet-adoption-apply",
      apply: (request, digest, commandOptions) => (
        service.applyAdoption(request, digest, commandOptions)
      ),
      plan: (request, commandOptions) => (
        service.planAdoption(request, commandOptions)
      ),
      request: (input) => input.request,
      title: "fleet adoption",
      toolName: "apply_fleet_adoption",
    }),
  )

  server.registerTool("list_review_queue", {
    annotations: READ_ONLY_EXTERNAL_ANNOTATIONS,
    title: "List outstanding fleet review work",
    description: "Read the dashboard's bounded misalignments, ungoverned decisions, or unexpected-read queue. Includes bounded readable observed/expected summaries, facet and zone identifiers, full totals, freshness, acknowledgements and coverage limits. Each governed observed sample includes its own zone-materialized expected summary; use complete inspection when summaries omit details. An empty queue is not proof of alignment when intent is undefined or reads are incomplete. Continue with offset and the returned revision; restart if the queue changes. Use inspect_facet and plan_alignment/apply_alignment for guarded corrections, or the existing intent/adoption workflows for decisions. This tool never saves intent or writes Cloudflare.",
    inputSchema: reviewQueueInputSchema,
    outputSchema: z.union([reviewQueueOutputSchema, errorOutputSchema]),
  }, safeToolHandler(async (input, context) => {
    const result = await service.listReviewQueue(input, {
      signal: context.mcpReq.signal,
      onProgress: createProgressReporter(stderr, "[mcp:list_review_queue]"),
    })
    return toolResult(result, `${result.total} ${result.queue}; ${result.status}; showing ${result.items.length}${result.hasMore ? "; more items available" : ""}`)
  }, secrets))

  server.registerTool(
    "list_alignment_candidates",
    {
      annotations: READ_ONLY_EXTERNAL_ANNOTATIONS,
      description: "Read complete live fleet inventory and list actionable or unresolved intent scopes, including blocked candidates when coverage is incomplete. This is not a complete catalog of healthy policies or resources; use list_fleet_policies, list_resources and list_facets for discovery.",
      inputSchema: emptyInputSchema,
      outputSchema: candidatesOutputSchema,
      title: "List fleet alignment candidates",
    },
    safeToolHandler(async (_input, context) => {
      const result = await service.listAlignments({
        onProgress: createProgressReporter(
          stderr,
          "[mcp:list_alignment_candidates]",
        ),
        signal: context.mcpReq.signal,
      })
      return toolResult(result, candidateSummary(result))
    }, secrets),
  )

  server.registerTool(
    "plan_alignment",
    {
      annotations: READ_ONLY_EXTERNAL_ANNOTATIONS,
      description: "Preview how to bring one policy or facet back into line with saved Fleet intent. Use inspect_facet to understand the observed state or plan_fleet_change for a separate edit requiring Fleet review. Fresh reads produce a review digest for apply_alignment.",
      inputSchema: selectorInputSchema,
      outputSchema: planOutputSchema,
      title: "Plan fleet intent alignment",
    },
    safeToolHandler(async ({ selector }, context) => {
      const result = await service.planAlignment(selector, {
        onProgress: createProgressReporter(stderr, "[mcp:plan_alignment]"),
        signal: context.mcpReq.signal,
      })
      return toolResult(result, planSummary(result))
    }, secrets),
  )

  server.registerTool(
    "apply_alignment",
    {
      annotations: APPLY_ANNOTATIONS,
      description: "Apply only the exact reviewed alignment plan after interactive plan confirmation, fresh replanning, pending journaling, sequential writes, and scoped verification.",
      inputSchema: applyInputSchema,
      outputSchema: applyOutputSchema,
      title: "Apply reviewed fleet alignment",
    },
    safeToolHandler(async ({ planDigest, selector: requestedSelector }, context) => {
      const selector = normalizeAlignmentSelector(requestedSelector)
      const requestState = context.mcpReq.requestState()
      if (requestState !== undefined) {
        const state = alignmentRequestState(
          requestState,
          service.accountId,
          selector,
          planDigest,
        )
        if (!state) {
          const result = confirmationOutcome(
            service.accountId,
            selector,
            "confirmation-invalid",
            "Signed confirmation state does not match this account, selector, or plan digest",
          )
          return toolResult(result, result.reason, { isError: true })
        }
        const response = inputResponse(
          context.mcpReq.inputResponses,
          CONFIRMATION_KEY,
        )
        if (response.kind === "elicit"
          && ["cancel", "decline"].includes(response.action)) {
          const result = confirmationOutcome(
            service.accountId,
            selector,
            "confirmation-declined",
            declinedConfirmationReason("Alignment", response.action),
          )
          return toolResult(result, result.reason)
        }
        const confirmation = acceptedConfirmation(
          context.mcpReq.inputResponses,
          state.confirmationCount,
          state.approvalMode,
        )
        if (!confirmation) {
          const result = confirmationOutcome(
            service.accountId,
            selector,
            "confirmation-invalid",
            "Alignment confirmation must answer every review field with a valid decision",
          )
          return toolResult(result, result.reason, { isError: true })
        }
        if (confirmationWasDeclined(confirmation)) {
          const result = confirmationOutcome(
            service.accountId,
            selector,
            "confirmation-declined",
            declinedConfirmationReason("Alignment", "decline"),
          )
          return toolResult(result, result.reason)
        }
        const result = await service.applyAlignment(selector, planDigest, {
          onProgress: createProgressReporter(
            stderr,
            "[mcp:apply_alignment]",
          ),
          signal: context.mcpReq.signal,
        })
        return toolResult(result, applySummary(result), {
          isError: resultIsExecutionError(result),
        })
      }
      if (context.mcpReq.inputResponses !== undefined) {
        const result = confirmationOutcome(
          service.accountId,
          selector,
          "confirmation-invalid",
          "Alignment confirmation responses require signed request state",
        )
        return toolResult(result, result.reason, { isError: true })
      }

      const plan = await service.planAlignment(selector, {
        onProgress: createProgressReporter(
          stderr,
          "[mcp:apply_alignment]",
        ),
        signal: context.mcpReq.signal,
      })
      if (plan.status !== ALIGNMENT_PREPARATION_STATUS.PLANNED) {
        return toolResult(plan, planSummary(plan))
      }
      if (plan.planSet.digest !== planDigest) {
        const result = planChangedResult(plan, planDigest)
        return toolResult(result, result.reason)
      }
      const confirmation = confirmationForm(plan)
      const signedState = await requestStateCodec.mint({
        accountId: service.accountId,
        approvalMode: CONFIRMATION_APPROVAL_MODE.PER_ITEM,
        confirmationCount: confirmation.fieldCount,
        planDigest,
        selector: requestedSelector,
      }, context)
      return inputRequired({
        inputRequests: {
          [CONFIRMATION_KEY]: inputRequired.elicit({
            message: confirmation.message,
            requestedSchema: confirmation.requestedSchema,
          }),
        },
        requestState: signedState,
      })
    }, secrets),
  )

  server.registerTool(
    "apply_alignments",
    {
      annotations: APPLY_ANNOTATIONS,
      description: "Bring several policies or facets into line with saved Fleet intent in one reviewed batch. Pass distinct selectors from list_alignment_candidates or inspect_facet. Use plan_alignment and apply_alignment for a single selector, or plan_fleet_changes for other edits requiring one Fleet review. Review every page and approve the whole batch before fresh replanning, journaled Cloudflare writes, and scoped verification.",
      inputSchema: batchApplyInputSchema,
      outputSchema: applyOutputSchema,
      title: "Apply reviewed fleet alignment batch",
    },
    safeToolHandler(async ({ selectors: requestedSelectors }, context) => {
      const selectors = normalizeAlignmentSelectors(requestedSelectors)
      const requestState = context.mcpReq.requestState()
      if (requestState !== undefined) {
        const state = batchRequestState(
          requestState,
          service.accountId,
          selectors,
        )
        if (!state) {
          const result = {
            accountId: service.accountId,
            reason: "Signed confirmation state does not match this account or selector batch",
            schemaVersion: FLEET_SERVICE_SCHEMA_VERSION,
            selectors,
            status: "confirmation-invalid",
          }
          return toolResult(result, result.reason, { isError: true })
        }
        const response = inputResponse(
          context.mcpReq.inputResponses,
          CONFIRMATION_KEY,
        )
        if (response.kind === "elicit"
          && ["cancel", "decline"].includes(response.action)) {
          const result = {
            accountId: service.accountId,
            reason: declinedConfirmationReason("Alignment", response.action),
            schemaVersion: FLEET_SERVICE_SCHEMA_VERSION,
            selectors,
            status: "confirmation-declined",
          }
          return toolResult(result, result.reason)
        }
        const confirmation = acceptedConfirmation(
          context.mcpReq.inputResponses,
          state.confirmationCount,
          state.approvalMode,
        )
        if (!confirmation) {
          const result = {
            accountId: service.accountId,
            reason: "Alignment confirmation must answer every review field with a valid decision",
            schemaVersion: FLEET_SERVICE_SCHEMA_VERSION,
            selectors,
            status: "confirmation-invalid",
          }
          return toolResult(result, result.reason, { isError: true })
        }
        if (confirmationWasDeclined(confirmation)) {
          const result = {
            accountId: service.accountId,
            reason: declinedConfirmationReason("Alignment", "decline"),
            schemaVersion: FLEET_SERVICE_SCHEMA_VERSION,
            selectors,
            status: "confirmation-declined",
          }
          return toolResult(result, result.reason)
        }
        const result = await service.applyAlignments(
          selectors,
          state.planDigest,
          {
            onProgress: createProgressReporter(
              stderr,
              "[mcp:apply_alignments]",
            ),
            signal: context.mcpReq.signal,
          },
        )
        return toolResult(result, applySummary(result), {
          isError: resultIsExecutionError(result),
        })
      }
      if (context.mcpReq.inputResponses !== undefined) {
        const result = {
          accountId: service.accountId,
          reason: "Alignment confirmation responses require signed request state",
          schemaVersion: FLEET_SERVICE_SCHEMA_VERSION,
          selectors,
          status: "confirmation-invalid",
        }
        return toolResult(result, result.reason, { isError: true })
      }

      const plan = await service.planAlignments(selectors, {
        onProgress: createProgressReporter(
          stderr,
          "[mcp:apply_alignments]",
        ),
        signal: context.mcpReq.signal,
      })
      if (plan.status !== ALIGNMENT_PREPARATION_STATUS.PLANNED) {
        return toolResult(plan, batchPlanSummary(plan))
      }
      const confirmation = batchConfirmationForm(plan)
      const signedState = await requestStateCodec.mint({
        accountId: service.accountId,
        approvalMode: CONFIRMATION_APPROVAL_MODE.BATCH,
        confirmationCount: confirmation.fieldCount,
        planDigest: plan.planSet.digest,
        selectors: requestedSelectors,
      }, context)
      return inputRequired({
        inputRequests: {
          [CONFIRMATION_KEY]: inputRequired.elicit({
            message: confirmation.message,
            requestedSchema: confirmation.requestedSchema,
          }),
        },
        requestState: signedState,
      })
    }, secrets),
  )

  server.registerTool(
    "plan_fleet_change",
    {
      annotations: READ_ONLY_EXTERNAL_ANNOTATIONS,
      description: "Preview a change that needs Fleet review, journaling, and verification, such as copying a rule across zones or correcting a Worker schedule. Use Cloudflare directly for routine edits. Supply the change kind, exact identifiers, and required values. Use list_resources for record and rule IDs. Fresh scoped reads produce a digest for apply_fleet_change without writing. Use plan_alignment for saved intent or plan_fleet_changes for a batch.",
      inputSchema: changeInputSchema,
      outputSchema: planOutputSchema,
      title: "Plan bounded fleet change",
    },
    safeToolHandler(async ({ change }, context) => {
      const result = await service.planChange(change, {
        onProgress: createProgressReporter(
          stderr,
          "[mcp:plan_fleet_change]",
        ),
        signal: context.mcpReq.signal,
      })
      return toolResult(
        result,
        reviewedPlanSummary(result, "Fleet change"),
      )
    }, secrets),
  )

  server.registerTool(
    "apply_fleet_change",
    {
      annotations: APPLY_ANNOTATIONS,
      description: "Apply the exact change reviewed with plan_fleet_change. Requires its digest and signed interactive confirmation. Fleet replans under an exclusive lock, journals the pending change, writes sequentially, and verifies the affected resources.",
      inputSchema: changeApplyInputSchema,
      outputSchema: applyOutputSchema,
      title: "Apply reviewed bounded fleet change",
    },
    reviewedMutationHandler({
      action: "fleet-change-apply",
      apply: (change, digest, commandOptions) => (
        service.applyChange(change, digest, commandOptions)
      ),
      plan: (change, commandOptions) => (
        service.planChange(change, commandOptions)
      ),
      request: (input) => input.change,
      title: "bounded fleet change",
      toolName: "apply_fleet_change",
    }),
  )

  server.registerTool(
    "plan_fleet_changes",
    {
      annotations: READ_ONLY_EXTERNAL_ANNOTATIONS,
      description: "Preview distinct changes that need a single Fleet review and activity record. Use Cloudflare directly for routine edits. Fleet combines fresh reads and checks for overlap without writing. One blocked or overlapping member blocks the entire batch. Pass the digest to apply_fleet_changes. Worker schedules require plan_fleet_change.",
      inputSchema: changesInputSchema,
      outputSchema: planOutputSchema,
      title: "Plan bounded fleet change batch",
    },
    safeToolHandler(async ({ changes }, context) => {
      const result = await service.planChanges(changes, {
        onProgress: createProgressReporter(
          stderr,
          "[mcp:plan_fleet_changes]",
        ),
        signal: context.mcpReq.signal,
      })
      return toolResult(
        result,
        reviewedPlanSummary(result, "Fleet change batch"),
      )
    }, secrets),
  )

  server.registerTool(
    "apply_fleet_changes",
    {
      annotations: APPLY_ANNOTATIONS,
      description: "Apply the exact batch from plan_fleet_changes with its digest. Acknowledge every review page and approve the entire batch separately. Fleet replans under an exclusive lock, journals the pending batch, writes sequentially, and verifies the affected resources.",
      inputSchema: changesApplyInputSchema,
      outputSchema: applyOutputSchema,
      title: "Apply reviewed bounded fleet change batch",
    },
    reviewedMutationHandler({
      action: "fleet-changes-apply",
      apply: (changes, digest, commandOptions) => (
        service.applyChanges(changes, digest, commandOptions)
      ),
      approvalMode: CONFIRMATION_APPROVAL_MODE.BATCH,
      plan: (changes, commandOptions) => (
        service.planChanges(changes, commandOptions)
      ),
      request: (input) => input.changes,
      title: "bounded fleet change batch",
      toolName: "apply_fleet_changes",
    }),
  )

  server.registerTool(
    "list_activity",
    {
      annotations: stateReadAnnotations,
      description: "Read a bounded page of durable operation summaries, newest first, filtered by zone, outcome or time. Defaults to 20 compact entries; full view adds bounded details. Continue with the same filters and cursor. Stored undo eligibility still requires a fresh undo plan. Use get_activity for one entry and get_fleet_state for complete exports.",
      inputSchema: retrievalInputSchemas["activity-list"],
      outputSchema: z.union([retrievalOutputSchemas["activity-list"], errorOutputSchema]),
      title: "List fleet operation activity",
    },
    safeToolHandler(async (input, context) => {
      const result = await service.retrieve("activity-list", input, { signal: context.mcpReq.signal })
      return toolResult(result, retrievalSummary(result))
    }, secrets),
  )

  server.registerTool(
    "plan_activity_undo",
    {
      annotations: READ_ONLY_EXTERNAL_ANNOTATIONS,
      description: "Prepare a guarded inverse only for a verified reversible activity entry whose recorded post-write state still matches fresh live Cloudflare reads.",
      inputSchema: activityUndoInputSchema,
      outputSchema: planOutputSchema,
      title: "Plan guarded activity undo",
    },
    safeToolHandler(async ({ activityId }, context) => {
      const result = await service.planActivityUndo(activityId, {
        onProgress: createProgressReporter(
          stderr,
          "[mcp:plan_activity_undo]",
        ),
        signal: context.mcpReq.signal,
      })
      return toolResult(
        result,
        reviewedPlanSummary(result, "Guarded activity undo"),
      )
    }, secrets),
  )

  server.registerTool(
    "apply_activity_undo",
    {
      annotations: APPLY_ANNOTATIONS,
      description: "Apply a guarded inverse after signed interactive confirmation, exclusive locking, fresh drift checks before review and execution, pending journaling, sequential writes, and verification. Undo entries never create an implicit redo chain.",
      inputSchema: undoApplyInputSchema,
      outputSchema: applyOutputSchema,
      title: "Apply guarded activity undo",
    },
    reviewedMutationHandler({
      action: "activity-undo-apply",
      apply: (activityId, digest, commandOptions) => (
        service.applyActivityUndo(activityId, digest, commandOptions)
      ),
      plan: (activityId, commandOptions) => (
        service.planActivityUndo(activityId, commandOptions)
      ),
      request: (input) => input.activityId,
      title: "guarded activity undo",
      toolName: "apply_activity_undo",
    }),
  )

  for (const [name, kind, description] of [
    ["get_activity", "activity-get", "Read one stored activity entry by exact ID, including its plans, recorded verification and inverse. Large values are explicitly truncated with child keys; pass path as exact keys or array indexes for a focused read. Does not reverify live state."],
    ["list_fleet_policies", "policy-list", "Read bounded stored policy summaries by zone ID, group ID, exact category or search. Includes expected constraints and acknowledgement counts without downloading the entire intent document. A zone filter selects declared group membership, not effective precedence; inspect_facet explains composition."],
    ["get_fleet_policy", "policy-get", "Read one stored policy and its group by exact ID. Use path to focus large policy values. Use inspect_facet for live observation, effective precedence and acknowledgement validity; get_fleet_intent remains the complete export for reviewed intent editing."],
    ["list_zones", "zone-list", "Resolve zone IDs for Fleet policy, inventory, or change planning. For a standalone zone lookup, use Cloudflare directly. Search by exact name or substring with bounded pagination. Reads only zone membership in the configured account."],
    ["list_resources", "resource-list", "Resolve IDs and supported actions for a Fleet plan in one zone. For standalone lookups, use Cloudflare directly. Select DNS records, settings, rulesets, zone/custom ruleset rules, or Email Routing rules. Filter by exact ID, name, type, phase, or substring. Summary returns identifiers and planning capabilities. Full view adds bounded provider values. Incomplete coverage cannot establish absence."],
    ["list_facets", "facet-list", "Discover normalized dashboard facet keys and capabilities in one explicit category, optionally one zone or ruleset phase. Reads only required surfaces. Returns healthy and ungoverned facets as well as differing ones; this is discovery, not an alignment candidate list."],
    ["inspect_facet", "facet-inspect", "Explain one exact facet and zone: observed comparison and inspection values, effective and overridden policies, conflicts, acknowledgements and supported actions. Reads the selected category across account zones to preserve uniqueness and policy composition. Policies are paginated. Missing live coverage makes the assessment unknown. Use plan_alignment afterward for fresh executable review."],
  ]) {
    server.registerTool(name, {
      annotations: kind.startsWith("activity-") || kind.startsWith("policy-") ? stateReadAnnotations : READ_ONLY_EXTERNAL_ANNOTATIONS,
      description, inputSchema: retrievalInputSchemas[kind], outputSchema: z.union([retrievalOutputSchemas[kind], errorOutputSchema]), title: name.replaceAll("_", " "),
    }, safeToolHandler(async (input, context) => {
      const result = await service.retrieve(kind, input, { signal: context.mcpReq.signal, onProgress: createProgressReporter(stderr, `[mcp:${name}]`) })
      return toolResult(result, retrievalSummary(result))
    }, secrets))
  }
  server.registerResource("retrieval-catalog", "fleet://catalog/retrieval", {
    title: "Fleet retrieval catalog", description: "Discover resource kinds, facet categories, and bounded reads for Fleet policy and change planning", mimeType: "application/json",
  }, async (uri) => ({ contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify({ resourceKinds: RESOURCE_KINDS, facetCategories: FACET_CATEGORIES, workflow: ["list_zones", "list_resources or list_facets", "inspect_facet", "plan_alignment or plan_fleet_change"], storedReads: ["list_activity", "get_activity", "list_fleet_policies", "get_fleet_policy"], limits: "Pages default to 20 and accept at most 100; large values declare truncation; cursors bind account, query and revision" }) }] }))
  return server
}

function retrievalSummary(result) {
  return `${result.status}: ${result.returned ?? (result.detail ? 1 : 0)}${result.total === undefined ? "" : ` of ${result.total}`} result(s); ${result.freshness.source} read at ${result.freshness.readAt}; coverage ${result.coverage.complete ? "complete for requested scope" : "incomplete"}${result.nextCursor ? "; more results available" : ""}${result.valueTruncated ? "; some values truncated" : ""}`
}

export function runFleetMcpServer(options = {}) {
  const environment = options.environment || process.env
  const stderr = options.stderr || process.stderr
  const secrets = [environment.CLOUDFLARE_API_TOKEN, environment.CLOUDFLARE_FLEET_ACCESS_CLIENT_ID, environment.CLOUDFLARE_FLEET_ACCESS_CLIENT_SECRET, environment.CLOUDFLARE_FLEET_ACCESS_TOKEN]
  const server = createFleetMcpServer({ ...options, environment, stderr })
  stderr.write("[mcp] Cloudflare Fleet stdio server ready\n")
  return serveStdio(() => server, {
    onerror(error) {
      stderr.write(`[mcp] ${redact(error.message, secrets)}\n`)
    },
  })
}

export async function runFleetMcpMain(options = {}) {
  const argv = options.argv || process.argv.slice(2)
  const environment = options.environment || process.env
  const stderr = options.stderr || process.stderr
  const stdout = options.stdout || process.stdout
  const { fleetMcpUsage, parseFleetArguments } = await import("./cli.mjs")
  const parsed = parseFleetArguments(["mcp", ...argv])
  if (parsed.command === "mcp-help") {
    stdout.write(`${fleetMcpUsage()}\n`)
    return null
  }
  const runServer = options.runServer || runFleetMcpServer
  return runServer({
    environment,
    policyFile: parsed.policyFile,
    stateFile: parsed.stateFile,
    stderr,
  })
}

if (isMainModule(import.meta.url)) {
  runFleetMcpMain().catch((error) => {
    const message = error instanceof Error ? error.message : String(error)
    process.stderr.write(`[mcp] ${redact(message, [process.env.CLOUDFLARE_API_TOKEN])}\n`)
    process.exitCode = error?.name === "CliUsageError"
      || error instanceof FleetConfigurationError
      ? FLEET_CLI_EXIT_CODE.USAGE
      : FLEET_CLI_EXIT_CODE.ERROR
  })
}
