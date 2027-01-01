import assert from "node:assert/strict"
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import process from "node:process"
import test from "node:test"

import {
  Client,
  InMemoryTransport,
} from "@modelcontextprotocol/client"
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio"

import {
  createFleetMcpServer,
  runFleetMcpMain,
} from "../src/mcp.mjs"
import { createEmptyFleetIntentDocument } from "../src/fleet-intent.mjs"
import { CloudflareApi } from "../src/api.mjs"
import { collectFleetAudit } from "../src/audit.mjs"

const DIGEST = `sha256:${"a".repeat(64)}`
const DIFFERENT_DIGEST = `sha256:${"b".repeat(64)}`
const SECRET = "test-cloudflare-token"
const SELECTOR = Object.freeze({ policyId: "policy-one" })
const BATCH_SELECTORS = Object.freeze([
  SELECTOR,
  Object.freeze({
    category: "Zone settings",
    key: "early_hints",
    zoneIds: ["zone-one"],
  }),
])
const NORMALIZED_BATCH_SELECTORS = Object.freeze([
  Object.freeze({ kind: "policy", policyId: "policy-one" }),
  Object.freeze({
    category: "Zone settings",
    key: "early_hints",
    kind: "cell",
    phase: "",
    zoneIds: ["zone-one"],
  }),
])
const INTENT_DOCUMENT = Object.freeze(
  createEmptyFleetIntentDocument("account-one"),
)
const CHANGE = Object.freeze({
  desired: "on",
  kind: "zone-setting-update",
  settingId: "always_use_https",
  zoneId: "zone-one",
})
const CHANGES = Object.freeze([
  CHANGE,
  Object.freeze({
    desired: "on",
    kind: "zone-setting-update",
    settingId: "early_hints",
    zoneId: "zone-one",
  }),
])

test("MCP rule copying uses explicit destinations and requires reviewed approval", async (context) => {
  let approve = false
  const { client, calls } = await connectedFixture(context, {
    elicitationHandler: async (request) => approve ? approvedElicitation(request) : { action: "cancel" },
  })
  const change = {
    kind: "ruleset-rule-copy",
    phase: "http_request_firewall_custom",
    ruleId: "source-rule",
    rulesetId: "source-ruleset",
    sourceZoneId: "source-zone",
    targetZoneIds: ["destination-zone"],
  }
  const plan = await client.callTool({ name: "plan_fleet_change", arguments: { change } })
  assert.equal(plan.structuredContent.planSet.digest, DIGEST)
  assert.deepEqual(calls.planChange[0], change)
  const declined = await client.callTool({ name: "apply_fleet_change", arguments: { change, planDigest: DIGEST } })
  assert.equal(declined.structuredContent.status, "confirmation-declined")
  assert.equal(calls.applyChange.length, 0)
  approve = true
  const applied = await client.callTool({ name: "apply_fleet_change", arguments: { change, planDigest: DIGEST } })
  assert.notEqual(applied.isError, true)
  assert.deepEqual(calls.applyChange, [{ change, digest: DIGEST }])
})
test("MCP facet intent accepts a bounded multi-group request only after signed consent", async (context) => {
  let approve = false
  const { client, calls } = await connectedFixture(context, {
    elicitationHandler: async (request) => approve ? approvedElicitation(request) : { action: "cancel" },
  })
  const request = { facets: [{ category: "Zone settings", key: "always_use_https" }], mode: "source", sourceZoneId: "zone-one", groupIds: ["first", "second", "third"] }
  const plan = await client.callTool({ name: "plan_facet_intent", arguments: { request } })
  assert.equal(plan.isError, undefined)
  assert.deepEqual(calls.planFacetIntent, [request])
  const declined = await client.callTool({ name: "apply_facet_intent", arguments: { request, planDigest: DIGEST } })
  assert.equal(declined.structuredContent.status, "confirmation-declined")
  assert.equal(calls.applyFacetIntent.length, 0)
  approve = true
  const applied = await client.callTool({ name: "apply_facet_intent", arguments: { request, planDigest: DIGEST } })
  assert.notEqual(applied.isError, true)
  assert.deepEqual(calls.applyFacetIntent, [{ request, digest: DIGEST }])
  const invalid = await client.callTool({ name: "plan_facet_intent", arguments: { request: { ...request, zoneIds: ["zone-one"] } } })
  assert.equal(invalid.isError, true)
})

const TOOL_NAMES = Object.freeze([
  "get_runtime_status",
  "check_hosted_release",
  "verify_hosted_release",
  "get_fleet_state",
  "plan_state_reconciliation",
  "apply_state_reconciliation",
  "plan_activity_recovery",
  "apply_activity_recovery",
  "inspect_worker",
  "record_worker_incident",
  "list_worker_incidents",
  "verify_worker_incident",
  "plan_worker_intent",
  "apply_worker_intent",
  "audit_fleet",
  "describe_zone_alias_policy",
  "describe_hostname_scoped_rate_limit_policy",
  "get_fleet_intent",
  "plan_fleet_intent",
  "apply_fleet_intent",
  "plan_facet_intent",
  "apply_facet_intent",
  "list_adoption_candidates",
  "plan_fleet_adoption",
  "apply_fleet_adoption",
  "list_review_queue",
  "list_alignment_candidates",
  "plan_alignment",
  "apply_alignment",
  "apply_alignments",
  "plan_fleet_change",
  "apply_fleet_change",
  "plan_fleet_changes",
  "apply_fleet_changes",
  "list_activity",
  "plan_activity_undo",
  "apply_activity_undo",
  "get_activity",
  "list_fleet_policies",
  "get_fleet_policy",
  "list_zones",
  "list_resources",
  "list_facets",
  "inspect_facet",
])

function reviewedPlan(request, overrides = {}) {
  return {
    accountId: "account-one",
    planSet: {
      digest: DIGEST,
      plans: [{
        operations: [{
          body: { value: "on" },
          currentValue: { value: "off" },
          label: "Enable Always Use HTTPS",
          method: "PATCH",
          path: "zones/zone-one/settings/always_use_https",
        }],
        zoneId: "zone-one",
        zoneName: "one.example",
      }],
      preview: [{
        body: { value: "on" },
        currentValue: { value: "off" },
        label: "Enable Always Use HTTPS",
        method: "PATCH",
        path: "zones/zone-one/settings/always_use_https",
        zoneId: "zone-one",
        zoneName: "one.example",
      }],
      request,
      validatedAt: "2026-08-28T00:00:00.000Z",
    },
    reason: "One bounded write prepared",
    schemaVersion: 1,
    status: "planned",
    ...overrides,
  }
}

function plannedAlignment(overrides = {}) {
  return {
    accountId: "account-one",
    assessment: {
      actionableCount: 1,
      available: true,
      blockers: [],
      reason: "One target differs",
      targetCount: 1,
      targetZones: [{ zoneId: "zone-one", zoneName: "one.example" }],
    },
    facet: {
      category: "settings",
      key: "always_use_https",
      label: "Always Use HTTPS",
      phase: "",
    },
    planSet: {
      digest: DIGEST,
      intentRevision: "intent-one",
      plans: [{
        operations: [{
          body: { value: "on" },
          currentValue: { value: "off" },
          label: "Enable Always Use HTTPS",
          method: "PATCH",
          path: "zones/zone-one/settings/always_use_https",
        }],
        zoneId: "zone-one",
        zoneName: "one.example",
      }],
      preview: [{
        body: { value: "on" },
        currentValue: { value: "off" },
        label: "Enable Always Use HTTPS",
        method: "PATCH",
        path: "zones/zone-one/settings/always_use_https",
        zoneId: "zone-one",
        zoneName: "one.example",
      }],
      validatedAt: "2026-08-12T00:00:00.000Z",
    },
    reason: "One target differs",
    schemaVersion: 1,
    selector: { kind: "policy", policyId: "policy-one" },
    status: "planned",
    ...overrides,
  }
}

function verifiedAlignment() {
  return {
    accountId: "account-one",
    activity: { id: "activity-one", status: "verified" },
    applied: true,
    error: null,
    execution: { completed: 1, total: 1 },
    historyError: null,
    inverse: { available: true, plans: [] },
    planDigest: DIGEST,
    schemaVersion: 1,
    selector: { kind: "policy", policyId: "policy-one" },
    status: "verified",
    verification: [{
      status: 200,
      target: {
        kind: "setting",
        settingId: "always_use_https",
        zoneId: "zone-one",
      },
    }],
  }
}

function plannedAlignmentBatch(overrides = {}) {
  return {
    accountId: "account-one",
    alignments: [
      {
        facet: {
          category: "settings",
          key: "always_use_https",
          label: "Always Use HTTPS",
          phase: "",
        },
        selector: NORMALIZED_BATCH_SELECTORS[0],
        status: "planned",
      },
      {
        facet: {
          category: "settings",
          key: "early_hints",
          label: "Early Hints",
          phase: "",
        },
        selector: NORMALIZED_BATCH_SELECTORS[1],
        status: "planned",
      },
    ],
    planSet: {
      digest: DIGEST,
      intentRevision: "intent-one",
      plans: [
        {
          operations: [{
            body: { value: "on" },
            label: "Enable Always Use HTTPS",
            method: "PATCH",
            path: "zones/zone-one/settings/always_use_https",
          }],
          zoneId: "zone-one",
          zoneName: "one.example",
        },
        {
          operations: [{
            body: { value: "on" },
            label: "Enable Early Hints",
            method: "PATCH",
            path: "zones/zone-one/settings/early_hints",
          }],
          zoneId: "zone-one",
          zoneName: "one.example",
        },
      ],
      preview: [
        {
          body: { value: "on" },
          label: "Enable Always Use HTTPS",
          method: "PATCH",
          path: "zones/zone-one/settings/always_use_https",
          zoneId: "zone-one",
          zoneName: "one.example",
        },
        {
          body: { value: "on" },
          label: "Enable Early Hints",
          method: "PATCH",
          path: "zones/zone-one/settings/early_hints",
          zoneId: "zone-one",
          zoneName: "one.example",
        },
      ],
      selectors: NORMALIZED_BATCH_SELECTORS,
      validatedAt: "2026-08-13T00:00:00.000Z",
    },
    reason: "Two targets differ",
    schemaVersion: 1,
    selectors: NORMALIZED_BATCH_SELECTORS,
    status: "planned",
    ...overrides,
  }
}

function plannedChangeBatch(overrides = {}) {
  const alignment = plannedAlignmentBatch()
  return {
    accountId: "account-one",
    changes: CHANGES.map((change) => ({
      change,
      reason: "One bounded write prepared",
      status: "planned",
      title: "Update zone setting",
    })),
    planSet: {
      digest: DIGEST,
      plans: alignment.planSet.plans,
      preview: alignment.planSet.preview.map((operation) => ({
        ...operation,
        currentValue: { value: "off" },
      })),
      request: { changes: CHANGES },
      validatedAt: "2026-09-10T00:00:00.000Z",
    },
    reason: "Two bounded changes prepared",
    schemaVersion: 1,
    status: "planned",
    title: "Apply bounded fleet change batch",
    ...overrides,
  }
}

function verifiedAlignmentBatch() {
  return {
    ...verifiedAlignment(),
    selector: undefined,
    selectors: NORMALIZED_BATCH_SELECTORS,
  }
}

function serviceFixture(overrides = {}) {
  const calls = {
    applyAdoption: [],
    applyChange: [],
    applyChanges: [],
    applyIntent: [],
    applyFacetIntent: [],
    applyUndo: [],
    apply: [],
    applyBatch: [],
    getIntent: 0,
    listActivity: 0,
    listAdoption: 0,
    listAlignments: 0,
    plan: [],
    planAdoption: [],
    planBatch: [],
    planChange: [],
    planChanges: [],
    planChangesOptions: [],
    planIntent: [],
    planFacetIntent: [],
    planUndo: [],
  }
  const service = {
    accountId: "account-one",
    async applyActivityUndo(activityId, digest) {
      calls.applyUndo.push({ activityId, digest })
      return {
        ...verifiedAlignment(),
        activityId,
        selector: undefined,
      }
    },
    async applyAdoption(request, digest) {
      calls.applyAdoption.push({ digest, request })
      return {
        accountId: "account-one",
        applied: true,
        document: {
          ...INTENT_DOCUMENT,
          revision: "c".repeat(64),
          updatedAt: "2026-08-28T00:00:00.000Z",
        },
        planDigest: digest,
        schemaVersion: 1,
        status: "saved",
      }
    },
    async applyAlignment(selector, digest) {
      calls.apply.push({ digest, selector })
      return overrides.applyResult || verifiedAlignment()
    },
    async applyAlignments(selectors, digest) {
      calls.applyBatch.push({ digest, selectors })
      return overrides.applyBatchResult || verifiedAlignmentBatch()
    },
    async applyChange(change, digest) {
      calls.applyChange.push({ change, digest })
      return {
        ...verifiedAlignment(),
        change,
        selector: undefined,
        title: "Update zone setting",
      }
    },
    async applyChanges(changes, digest) {
      calls.applyChanges.push({ changes, digest })
      return {
        ...verifiedAlignmentBatch(),
        changes: plannedChangeBatch().changes,
        title: "Apply bounded fleet change batch",
      }
    },
    async applyIntent(document, digest) {
      calls.applyIntent.push({ digest, document })
      return {
        accountId: "account-one",
        applied: true,
        document: {
          ...document,
          revision: "c".repeat(64),
          updatedAt: "2026-08-28T00:00:00.000Z",
        },
        planDigest: digest,
        schemaVersion: 1,
        status: "saved",
      }
    },
    async planFacetIntent(request) {
      calls.planFacetIntent.push(request)
      return this.planIntent(INTENT_DOCUMENT)
    },
    async applyFacetIntent(request, digest) {
      calls.applyFacetIntent.push({ request, digest })
      return this.applyIntent(INTENT_DOCUMENT, digest)
    },
    async getIntent() {
      calls.getIntent += 1
      return {
        accountId: "account-one",
        document: INTENT_DOCUMENT,
        schemaVersion: 1,
        status: "ok",
      }
    },
    async retrieve(kind, query) {
      assert.equal(kind, "activity-list")
      calls.listActivity += 1
      if (overrides.activityError) throw overrides.activityError
      return {
        accountId: "account-one",
        items: [], total: 0, returned: 0, limit: query.limit,
        nextCursor: null, pageLimited: false, valueTruncated: false,
        freshness: { source: "stored", readAt: "2026-09-14T00:00:00Z", revision: "", storedAt: null },
        coverage: { complete: true, failureCount: 0, failures: [], truncated: false },
        schemaVersion: 1,
        status: "ok",
      }
    },
    async listAdoptionCandidates() {
      calls.listAdoption += 1
      return {
        accountId: "account-one",
        candidates: [
          {
            category: "Zone settings",
            classification: "strong-consensus",
            confidence: "high",
            description: "",
            id: "zone-settings:brotli",
            key: "brotli",
            label: "Brotli",
            missingCount: 0,
            missingZones: [],
            phase: "",
            presentCount: 3,
            presentZones: ["one.example", "two.example", "three.example"],
            recommendation: {
              expectedCanonical: "on",
              presenceConstraint: "required",
              reason: "Use the clear leading value as exact intent",
              valueConstraint: "exact",
            },
            search: "zone settings brotli",
            variants: [
              { canonical: "on", count: 2, zones: ["one.example", "three.example"] },
              { canonical: "off", count: 1, zones: ["two.example"] },
            ],
          },
          {
            category: "Zone settings",
            classification: "tied-variants",
            confidence: "review",
            description: "",
            id: "zone-settings:min_tls_version",
            key: "min_tls_version",
            label: "Minimum TLS Version",
            missingCount: 0,
            missingZones: [],
            phase: "",
            presentCount: 2,
            presentZones: ["one.example", "two.example"],
            recommendation: {
              expectedCanonical: null,
              presenceConstraint: "required",
              reason: "Allow the tied present values to differ",
              valueConstraint: "may-differ",
            },
            search: "zone settings minimum tls version",
            variants: [
              { canonical: "1.2", count: 1, zones: ["one.example"] },
              { canonical: "1.3", count: 1, zones: ["two.example"] },
            ],
          },
        ],
        coverageComplete: true,
        gaps: {
          perZoneOutlierTally: { "two.example": 1 },
          presenceGaps: [],
          valueGaps: [{
            candidate: { id: "zone-settings:brotli" },
            gapKind: "value",
            outlierZones: ["two.example"],
          }],
        },
        intentRevision: "intent-one",
        schemaVersion: 1,
        status: "ok",
        summary: {
          candidates: 2,
          incompleteZones: [],
          presenceGaps: 0,
          valueGaps: 1,
        },
      }
    },
    async listAlignments() {
      calls.listAlignments += 1
      return {
        accountId: "account-one",
        candidates: [],
        intentRevision: "intent-one",
        schemaVersion: 1,
        status: "ok",
        summary: {
          availableCandidates: 0,
          blockedCandidates: 0,
          candidates: 0,
          zones: 1,
        },
      }
    },
    async planAlignment(selector) {
      calls.plan.push(selector)
      return overrides.planResult || plannedAlignment()
    },
    async planAlignments(selectors) {
      calls.planBatch.push(selectors)
      return overrides.planBatchResult || plannedAlignmentBatch()
    },
    async planActivityUndo(activityId) {
      calls.planUndo.push(activityId)
      return reviewedPlan({
        activityId,
        activityRevision: "activity-one",
        kind: "activity-undo",
      }, {
        activityId,
        entry: { id: activityId, title: "Enable HTTPS" },
      })
    },
    async planAdoption(request) {
      calls.planAdoption.push(request)
      const result = reviewedPlan({
        document: INTENT_DOCUMENT,
        kind: "fleet-intent-replace",
      }, {
        adoption: {
          impact: { policiesAdded: request.adopt.length },
          policyIds: request.adopt.map(
            (item) => item.policyId || `adopt-${item.candidateId}`,
          ),
        },
        diff: {
          acknowledgements: { added: [], changed: [], removed: [] },
          coverageExpectations: { added: [], changed: [], removed: [] },
          groups: { added: [], changed: [], removed: [] },
          policies: { added: [], changed: [], removed: [] },
        },
      })
      result.planSet.plans = []
      result.planSet.preview = []
      return result
    },
    async planChange(change) {
      calls.planChange.push(change)
      return reviewedPlan(change, {
        change,
        title: "Update zone setting",
      })
    },
    async planChanges(changes, commandOptions = {}) {
      calls.planChanges.push(changes)
      calls.planChangesOptions.push(commandOptions)
      if (overrides.planChangesError) throw overrides.planChangesError
      return overrides.planChangesResult || plannedChangeBatch()
    },
    async planIntent(document) {
      calls.planIntent.push(document)
      const result = reviewedPlan({
        document,
        expectedRevision: document.revision,
        kind: "fleet-intent-replace",
      }, {
        diff: {
          acknowledgements: { added: [], changed: [], removed: [] },
          coverageExpectations: { added: [], changed: [], removed: [] },
          groups: { added: [], changed: [], removed: [] },
          policies: { added: [], changed: [], removed: [] },
        },
      })
      result.planSet.plans = []
      result.planSet.preview = []
      return result
    },
    stateFile: "/unused/fleet-state.json",
  }
  return { calls, service }
}

function auditReport() {
  return {
    accountId: "account-one",
    findings: [],
    generatedAt: "2026-08-12T00:00:00.000Z",
    inventoryLoadedAt: "2026-08-12T00:00:00.000Z",
    mode: "core",
    schemaVersion: 1,
    summary: {
      findings: 0,
      zones: 1,
    },
  }
}

function runtimeStatus() {
  return {
    checkedAt: "2026-08-30T00:00:00.000Z",
    checks: [{
      detail: "Node.js is supported",
      id: "runtime.node",
      label: "Node.js runtime",
      status: "pass",
    }],
    credentials: {
      accountId: { environmentName: "CLOUDFLARE_ACCOUNT_ID", present: true },
      apiToken: { environmentName: "CLOUDFLARE_API_TOKEN", present: true },
    },
    dashboard: {
      available: false,
      dependencies: [],
      reason: "CLI and MCP workflows remain available",
      status: "unsupported",
    },
    live: { requested: false, status: "skipped" },
    paths: {
      policy: {
        accessible: false,
        exists: false,
        kind: "missing",
        mode: null,
        path: "/profiles/policy.json",
        source: "default",
        sourceName: "per-user default",
        symbolicLink: false,
      },
      state: {
        accessible: true,
        exists: true,
        kind: "file",
        mode: "0600",
        path: "/profiles/state.json",
        source: "argument",
        sourceName: "--state-file",
        symbolicLink: false,
      },
    },
    runtime: {
      architecture: "arm64",
      node: { minimumMajor: 22, supported: true, version: "22.0.0" },
      packageVersion: "0.1.0",
      platform: "darwin",
    },
    schemaVersion: 1,
    status: "ready",
    summary: { fail: 0, pass: 1, skip: 0, warning: 0 },
  }
}

async function connectedFixture(context, options = {}) {
  const serviceData = serviceFixture(options.serviceOverrides)
  const auditCalls = []
  const server = createFleetMcpServer({
    auditFleet: options.auditFleet || (async (auditOptions) => {
      auditCalls.push(auditOptions)
      return auditReport()
    }),
    environment: { CLOUDFLARE_API_TOKEN: SECRET },
    diagnoseRuntime: options.diagnoseRuntime || (async () => runtimeStatus()),
    requestStateKey: new Uint8Array(32).fill(7),
    service: serviceData.service,
    stderr: { write() {} },
  })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client(
    { name: "cloudflare-fleet-test", version: "1.0.0" },
    { capabilities: { elicitation: {} } },
  )
  if (options.elicitationHandler) {
    client.setRequestHandler(
      "elicitation/create",
      options.elicitationHandler,
    )
  }
  await client.connect(clientTransport)
  context.after(async () => {
    try {
      await client.close()
    } catch {}
    try {
      await server.close()
    } catch {}
  })
  return {
    auditCalls,
    client,
    ...serviceData,
  }
}

function approvedElicitation(request) {
  return {
    action: "accept",
    content: Object.fromEntries(
      request.params.requestedSchema.required.map((key) => [
        key,
        request.params.requestedSchema.properties[key].oneOf.at(-1).const,
      ]),
    ),
  }
}

function elicitationReviewText(request) {
  return Object.values(request.params.requestedSchema.properties)
    .map((field) => `${field.title}\n${field.description}`)
    .join("\n")
}

test("MCP directs routine Cloudflare work to native tools and identifies Fleet workflows", async (context) => {
  const { client } = await connectedFixture(context)
  const [routing] = client.getInstructions().split("\n")
  const { tools } = await client.listTools()
  const descriptions = new Map(tools.map(({ name, description }) => [name, description]))

  assert.match(routing, /Cloudflare's CLI, API, or official MCP directly/)
  assert.match(routing, /one Worker's bindings/)
  assert.match(routing, /Never .*bypass .*Fleet/)
  assert.match(descriptions.get("inspect_worker"), /incident.*schedule/i)
  assert.match(descriptions.get("inspect_worker"), /bindings.*Cloudflare/)
  for (const name of ["list_zones", "list_resources"]) {
    assert.match(descriptions.get(name), /Fleet.*(plan|policy)/)
    assert.match(descriptions.get(name), /Cloudflare directly/)
  }
  for (const name of ["plan_fleet_change", "plan_fleet_changes"]) {
    assert.match(descriptions.get(name), /Fleet review/)
    assert.match(descriptions.get(name), /Cloudflare directly for routine edits/)
  }
})

test("MCP server advertises the bounded fleet tools and accurate annotations", async (context) => {
  const { client } = await connectedFixture(context)

  const result = await client.listTools()

  assert.deepEqual(
    result.tools.map((entry) => entry.name),
    TOOL_NAMES,
  )
  const apply = result.tools.find((entry) => entry.name === "apply_alignment")
  assert.deepEqual(apply.annotations, {
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: true,
    readOnlyHint: false,
  })
  assert.deepEqual(apply.inputSchema.required, ["planDigest", "selector"])
  assert.match(JSON.stringify(apply.outputSchema), /execution/)
  const applyBatch = result.tools.find((entry) => entry.name === "apply_alignments")
  assert.deepEqual(applyBatch.inputSchema.required, ["selectors"])
  assert.equal(
    Object.hasOwn(applyBatch.inputSchema.properties, "planDigest"),
    false,
  )
  const activity = result.tools.find((entry) => entry.name === "list_activity")
  assert.equal(activity.annotations.openWorldHint, false)
  assert.match(JSON.stringify(activity.outputSchema), /"title"/)
  const candidates = result.tools.find(
    (entry) => entry.name === "list_alignment_candidates",
  )
  assert.match(JSON.stringify(candidates.outputSchema), /"assessment"/)
  const change = result.tools.find((entry) => entry.name === "plan_fleet_change")
  assert.doesNotMatch(JSON.stringify(change.inputSchema), /"method"|"path"/)
  assert.match(JSON.stringify(change.outputSchema), /"operations"/)
  const changes = result.tools.find((entry) => entry.name === "plan_fleet_changes")
  assert.deepEqual(changes.inputSchema.required, ["changes"])
  assert.doesNotMatch(JSON.stringify(changes.inputSchema), /worker-schedules-update/)
  assert.doesNotMatch(JSON.stringify(changes.inputSchema), /"method"|"path"/)
  const changesApply = result.tools.find((entry) => entry.name === "apply_fleet_changes")
  assert.deepEqual(changesApply.inputSchema.required, ["changes", "planDigest"])
  const intentApply = result.tools.find((entry) => entry.name === "apply_fleet_intent")
  assert.equal(intentApply.annotations.openWorldHint, false)
  const adoptionCandidates = result.tools.find(
    (entry) => entry.name === "list_adoption_candidates",
  )
  assert.equal(adoptionCandidates.annotations.readOnlyHint, true)
  assert.equal(adoptionCandidates.annotations.openWorldHint, true)
  assert.match(JSON.stringify(adoptionCandidates.outputSchema), /coverageComplete/)
  const adoptionPlan = result.tools.find((entry) => entry.name === "plan_fleet_adoption")
  assert.equal(adoptionPlan.annotations.readOnlyHint, true)
  assert.equal(adoptionPlan.annotations.openWorldHint, true)
  const adoptionApply = result.tools.find((entry) => entry.name === "apply_fleet_adoption")
  assert.equal(adoptionApply.annotations.readOnlyHint, false)
  assert.equal(adoptionApply.annotations.openWorldHint, true)
  assert.deepEqual(adoptionApply.inputSchema.required, ["request", "planDigest"])
  const aliases = result.tools.find(
    (entry) => entry.name === "describe_zone_alias_policy",
  )
  assert.equal(aliases.annotations.readOnlyHint, true)
  assert.match(JSON.stringify(aliases.outputSchema), /canonicalization-dns-mail-security-v1/)
  assert.match(JSON.stringify(aliases.outputSchema), /includeSubdomains/)
  assert.match(JSON.stringify(aliases.outputSchema), /unreadSurfaces/)
  const rateLimits = result.tools.find(
    (entry) => entry.name === "describe_hostname_scoped_rate_limit_policy",
  )
  assert.equal(rateLimits.annotations.readOnlyHint, true)
  assert.match(JSON.stringify(rateLimits.outputSchema), /hostname-scoped-free-rate-limit/)
  assert.match(JSON.stringify(rateLimits.outputSchema), /http_request_firewall_custom/)
  assert.match(JSON.stringify(rateLimits.outputSchema), /http_ratelimit/)
  const runtime = result.tools.find((entry) => entry.name === "get_runtime_status")
  assert.equal(runtime.annotations.readOnlyHint, true)
  assert.match(JSON.stringify(runtime.outputSchema), /"checks"/)
  assert.doesNotMatch(JSON.stringify(result), new RegExp(SECRET))
})

test("MCP audit recovers from throttling and reports exhausted retries as an error", async (context) => {
  for (const exhausted of [false, true]) {
    await context.test(exhausted ? "exhausted" : "recovered", async (subcontext) => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), "fleet-mcp-throttle-"))
      subcontext.after(() => fs.rm(root, { force: true, recursive: true }))
      let zoneReads = 0
      const api = new CloudflareApi({
        accountId: "account-one",
        apiToken: SECRET,
        fetchImpl: async (url, request) => {
          assert.equal(request.method, "GET")
          const zones = new URL(url).pathname === "/client/v4/zones"
          if (zones) zoneReads += 1
          const limited = zones && (exhausted || zoneReads === 1)
          return new Response(JSON.stringify(limited
            ? { errors: [{ message: "Rate limited" }], success: false }
            : { result: [], success: true }), {
            headers: { "Content-Type": "application/json", "Retry-After": "0" },
            status: limited ? 429 : 200,
          })
        },
      })
      const { client } = await connectedFixture(subcontext, {
        auditFleet: (options) => collectFleetAudit({
          ...options,
          api,
          environment: {},
          policyFile: path.join(root, "policy.json"),
          stateFile: path.join(root, "state.json"),
        }),
      })
      const result = await client.callTool({ arguments: {}, name: "audit_fleet" })

      assert.equal(zoneReads, exhausted ? 4 : 2)
      if (exhausted) {
        assert.equal(result.isError, true)
        assert.equal(result.structuredContent.status, "error")
        assert.equal(result.structuredContent.error.name, "CloudflareApiError")
        assert.match(result.structuredContent.error.message, /Rate limited/)
        assert.equal(Object.hasOwn(result.structuredContent, "report"), false)
      } else {
        assert.notEqual(result.isError, true)
        assert.equal(result.structuredContent.status, "ok")
        assert.equal(result.structuredContent.report.accountId, "account-one")
        assert.equal(result.structuredContent.report.summary.zones, 0)
      }
      assert.doesNotMatch(JSON.stringify(result), new RegExp(SECRET))
    })
  }
})

test("MCP read tools return structured service and audit results", async (context) => {
  const { auditCalls, calls, client } = await connectedFixture(context)

  const [
    audit,
    aliases,
    rateLimits,
    intent,
    intentPlan,
    candidates,
    plan,
    changePlan,
    activity,
    undoPlan,
    runtime,
  ] = await Promise.all([
    client.callTool({
      arguments: { deep: true },
      name: "audit_fleet",
    }),
    client.callTool({
      arguments: {},
      name: "describe_zone_alias_policy",
    }),
    client.callTool({
      arguments: {},
      name: "describe_hostname_scoped_rate_limit_policy",
    }),
    client.callTool({
      arguments: {},
      name: "get_fleet_intent",
    }),
    client.callTool({
      arguments: { document: INTENT_DOCUMENT },
      name: "plan_fleet_intent",
    }),
    client.callTool({
      arguments: {},
      name: "list_alignment_candidates",
    }),
    client.callTool({
      arguments: { selector: SELECTOR },
      name: "plan_alignment",
    }),
    client.callTool({
      arguments: { change: CHANGE },
      name: "plan_fleet_change",
    }),
    client.callTool({
      arguments: {},
      name: "list_activity",
    }),
    client.callTool({
      arguments: { activityId: "activity-one" },
      name: "plan_activity_undo",
    }),
    client.callTool({
      arguments: { live: false },
      name: "get_runtime_status",
    }),
  ])

  assert.equal(audit.structuredContent.report.summary.findings, 0)
  assert.equal(auditCalls[0].deep, true)
  assert.equal(aliases.structuredContent.templates.length, 3)
  assert.match(aliases.structuredContent.limitations[0], /Legacy Page Rules/)
  assert.equal(
    aliases.structuredContent.templates[0].value.kind,
    "canonical-web-passthrough",
  )
  assert.equal(
    rateLimits.structuredContent.templates[1].value.kind,
    "hostname-scoped-free-rate-limit",
  )
  assert.equal(rateLimits.structuredContent.templates[0].value.rateRules.length, 0)
  assert.equal(rateLimits.structuredContent.templates[1].value.skipRules.length, 1)
  assert.equal(intent.structuredContent.document.accountId, "account-one")
  assert.equal(intentPlan.structuredContent.planSet.digest, DIGEST)
  assert.equal(candidates.structuredContent.status, "ok")
  assert.equal(plan.structuredContent.planSet.digest, DIGEST)
  assert.match(plan.content[0].text, new RegExp(DIGEST))
  assert.equal(activity.structuredContent.status, "ok")
  assert.equal(changePlan.structuredContent.planSet.digest, DIGEST)
  assert.equal(undoPlan.structuredContent.activityId, "activity-one")
  assert.equal(runtime.structuredContent.status, "ready")
  assert.match(runtime.content[0].text, /is ready/)
  assert.deepEqual(
    JSON.parse(plan.content[1].text),
    plan.structuredContent,
  )
  assert.equal(calls.getIntent, 1)
  assert.equal(calls.listAlignments, 1)
  assert.equal(calls.listActivity, 1)
  assert.deepEqual(calls.plan, [SELECTOR])
  assert.deepEqual(calls.planChange, [CHANGE])
  assert.deepEqual(calls.planIntent, [INTENT_DOCUMENT])
  assert.deepEqual(calls.planUndo, ["activity-one"])
})

test("MCP runtime diagnostics remain available before Cloudflare credentials are configured", async (context) => {
  const server = createFleetMcpServer({
    diagnoseRuntime: async ({ live }) => ({
      ...runtimeStatus(),
      live: { requested: live, status: "skipped" },
    }),
    environment: {},
    stderr: { write() {} },
  })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client(
    { name: "cloudflare-fleet-runtime-test", version: "1.0.0" },
    { capabilities: {} },
  )
  await client.connect(clientTransport)
  context.after(async () => {
    await client.close()
    await server.close()
  })

  const tools = await client.listTools()
  const result = await client.callTool({
    arguments: {},
    name: "get_runtime_status",
  })

  assert.equal(tools.tools[0].name, "get_runtime_status")
  assert.equal(result.structuredContent.status, "ready")
})

test("MCP apply elicits one explicit plan approval before invoking the write service", async (context) => {
  let request
  const { calls, client } = await connectedFixture(context, {
    elicitationHandler: async (incoming) => {
      request = incoming
      return approvedElicitation(incoming)
    },
  })

  const result = await client.callTool({
    arguments: {
      planDigest: DIGEST,
      selector: SELECTOR,
    },
    name: "apply_alignment",
  })

  assert.equal(result.structuredContent.status, "verified")
  assert.equal(result.isError, undefined)
  assert.equal(calls.plan.length, 1)
  assert.deepEqual(calls.apply, [{
    digest: DIGEST,
    selector: { kind: "policy", policyId: "policy-one" },
  }])
  const review = elicitationReviewText(request)
  assert.match(request.params.message, /Account: account-one/)
  assert.match(request.params.message, new RegExp(DIGEST))
  assert.match(review, /API: PATCH settings\/always_use_https/)
  assert.match(review, /value: "off" -> "on"/)
  assert.doesNotMatch(review, /Body:|Current:/)
  assert.deepEqual(request.params.requestedSchema.required, ["review_1"])
  assert.deepEqual(
    request.params.requestedSchema.properties.review_1.oneOf,
    [
      { const: "decline", title: "Do not apply" },
      { const: "approve", title: "Approve this change" },
    ],
  )
  assert.equal(
    Object.hasOwn(request.params.requestedSchema.properties, "confirmDigest"),
    false,
  )
})

test("MCP apply stops cleanly when confirmation is declined", async (context) => {
  const { calls, client } = await connectedFixture(context, {
    elicitationHandler: async () => ({ action: "decline" }),
  })

  const result = await client.callTool({
    arguments: {
      planDigest: DIGEST,
      selector: SELECTOR,
    },
    name: "apply_alignment",
  })

  assert.equal(result.structuredContent.status, "confirmation-declined")
  assert.equal(result.isError, undefined)
  assert.equal(calls.apply.length, 0)
})

test("MCP apply stops cleanly when a review field rejects the plan", async (context) => {
  const { calls, client } = await connectedFixture(context, {
    elicitationHandler: async (request) => {
      const response = approvedElicitation(request)
      response.content.review_1 = "decline"
      return response
    },
  })

  const result = await client.callTool({
    arguments: {
      planDigest: DIGEST,
      selector: SELECTOR,
    },
    name: "apply_alignment",
  })

  assert.equal(result.structuredContent.status, "confirmation-declined")
  assert.equal(result.isError, undefined)
  assert.equal(calls.apply.length, 0)
})

test("MCP apply refuses an unchecked confirmation", async (context) => {
  const { calls, client } = await connectedFixture(context, {
    elicitationHandler: async () => ({
      action: "accept",
      content: {},
    }),
  })

  const result = await client.callTool({
    arguments: {
      planDigest: DIGEST,
      selector: SELECTOR,
    },
    name: "apply_alignment",
  })

  assert.equal(result.structuredContent.status, "confirmation-invalid")
  assert.equal(result.isError, true)
  assert.equal(calls.apply.length, 0)
})

test("MCP apply refuses a changed plan before requesting confirmation", async (context) => {
  let elicitationCalls = 0
  const { calls, client } = await connectedFixture(context, {
    elicitationHandler: async () => {
      elicitationCalls += 1
      return { action: "cancel" }
    },
    serviceOverrides: {
      planResult: plannedAlignment({
        planSet: {
          ...plannedAlignment().planSet,
          digest: DIFFERENT_DIGEST,
        },
      }),
    },
  })

  const result = await client.callTool({
    arguments: {
      planDigest: DIGEST,
      selector: SELECTOR,
    },
    name: "apply_alignment",
  })

  assert.equal(result.structuredContent.status, "plan-changed")
  assert.equal(result.structuredContent.actualDigest, DIFFERENT_DIGEST)
  assert.equal(elicitationCalls, 0)
  assert.equal(calls.apply.length, 0)
})

test("MCP batch apply elicits one combined review and fresh apply", async (context) => {
  let request
  let elicitations = 0
  const { calls, client } = await connectedFixture(context, {
    elicitationHandler: async (incoming) => {
      elicitations += 1
      request = incoming
      return approvedElicitation(incoming)
    },
  })

  const result = await client.callTool({
    arguments: { selectors: BATCH_SELECTORS },
    name: "apply_alignments",
  })

  assert.equal(result.structuredContent.status, "verified")
  assert.equal(result.isError, undefined)
  assert.equal(elicitations, 1)
  assert.deepEqual(calls.planBatch, [NORMALIZED_BATCH_SELECTORS])
  assert.deepEqual(calls.applyBatch, [{
    digest: DIGEST,
    selectors: NORMALIZED_BATCH_SELECTORS,
  }])
  const review = elicitationReviewText(request)
  assert.match(request.params.message, /alignment batch/)
  assert.match(review, /Scopes: 2/)
  assert.match(review, /Enable Always Use HTTPS/)
  assert.match(review, /Enable Early Hints/)
  assert.match(review, /settings\/always_use_https/)
  assert.match(review, /settings\/early_hints/)
  assert.deepEqual(
    request.params.requestedSchema.required,
    ["review_1", "review_2"],
  )
  assert.equal(
    request.params.requestedSchema.properties.review_2.oneOf[1].title,
    "Approve entire batch",
  )
})

test("MCP batch apply stops without writing when confirmation is declined", async (context) => {
  const { calls, client } = await connectedFixture(context, {
    elicitationHandler: async () => ({ action: "decline" }),
  })

  const result = await client.callTool({
    arguments: { selectors: BATCH_SELECTORS },
    name: "apply_alignments",
  })

  assert.equal(result.structuredContent.status, "confirmation-declined")
  assert.equal(calls.applyBatch.length, 0)
})

test("MCP batch apply rejects a missing whole-batch decision", async (context) => {
  const { calls, client } = await connectedFixture(context, {
    elicitationHandler: async () => ({
      action: "accept",
      content: {},
    }),
  })

  const result = await client.callTool({
    arguments: { selectors: BATCH_SELECTORS },
    name: "apply_alignments",
  })

  assert.equal(result.structuredContent.status, "confirmation-invalid")
  assert.equal(result.isError, true)
  assert.equal(calls.applyBatch.length, 0)
})

test("MCP direct change batch plans and applies through one complete review", async (context) => {
  let request
  const { calls, client } = await connectedFixture(context, {
    elicitationHandler: async (incoming) => {
      request = incoming
      return approvedElicitation(incoming)
    },
  })

  const planned = await client.callTool({
    arguments: { changes: CHANGES },
    name: "plan_fleet_changes",
  })
  const result = await client.callTool({
    arguments: { changes: CHANGES, planDigest: DIGEST },
    name: "apply_fleet_changes",
  })

  assert.equal(planned.structuredContent.status, "planned")
  assert.deepEqual(calls.planChanges, [CHANGES, CHANGES])
  assert.equal(calls.planChangesOptions[0].transportStage, undefined)
  assert.equal(calls.planChangesOptions[0].retryReadOnlyNetworkFailure, undefined)
  assert.equal(calls.planChangesOptions[1].transportStage, "pre-confirmation-replan")
  assert.equal(calls.planChangesOptions[1].retryReadOnlyNetworkFailure, true)
  assert.deepEqual(calls.applyChanges, [{
    changes: CHANGES,
    digest: DIGEST,
  }])
  assert.equal(result.structuredContent.status, "verified")
  assert.match(request.params.message, /Review bounded fleet change batch/)
  assert.deepEqual(request.params.requestedSchema.required, ["review_1", "review_2"])
  const review = elicitationReviewText(request)
  assert.match(review, /Changes: 2/)
  assert.match(review, /Operations: 2/)
  assert.match(review, /Enable Always Use HTTPS/)
  assert.match(review, /settings\/always_use_https/)
  assert.match(review, /Enable Early Hints/)
  assert.match(review, /settings\/early_hints/)
  assert.deepEqual(
    request.params.requestedSchema.properties.review_2.oneOf,
    [
      { const: "decline", title: "Do not apply" },
      { const: "approve", title: "Approve entire batch" },
    ],
  )
})

test("MCP direct change batch stops before writes when approval is declined", async (context) => {
  const { calls, client } = await connectedFixture(context, {
    elicitationHandler: async () => ({ action: "decline" }),
  })

  const result = await client.callTool({
    arguments: { changes: CHANGES, planDigest: DIGEST },
    name: "apply_fleet_changes",
  })

  assert.equal(result.structuredContent.status, "confirmation-declined")
  assert.equal(calls.planChanges.length, 1)
  assert.equal(calls.applyChanges.length, 0)
})

test("MCP direct change batch refuses a changed plan before approval", async (context) => {
  let elicitations = 0
  const { calls, client } = await connectedFixture(context, {
    elicitationHandler: async () => {
      elicitations += 1
      return { action: "cancel" }
    },
    serviceOverrides: {
      planChangesResult: plannedChangeBatch({
        planSet: {
          ...plannedChangeBatch().planSet,
          digest: DIFFERENT_DIGEST,
        },
      }),
    },
  })

  const result = await client.callTool({
    arguments: { changes: CHANGES, planDigest: DIGEST },
    name: "apply_fleet_changes",
  })

  assert.equal(result.structuredContent.status, "plan-changed")
  assert.equal(result.structuredContent.actualDigest, DIFFERENT_DIGEST)
  assert.equal(elicitations, 0)
  assert.equal(calls.applyChanges.length, 0)
})

test("MCP preserves bounded hosted transport diagnostics from the pre-confirmation replan", async (context) => {
  const transportError = new Error("Hosted Fleet request failed because the network connection failed")
  transportError.name = "HostedFleetTransportError"
  transportError.diagnostics = {
    attempts: 2,
    command: "changes-plan",
    httpStatus: null,
    kind: "hosted-transport",
    readOnly: true,
    reason: "network",
    retried: true,
    stage: "pre-confirmation-replan",
  }
  const { calls, client } = await connectedFixture(context, {
    serviceOverrides: { planChangesError: transportError },
  })

  const result = await client.callTool({
    arguments: { changes: CHANGES, planDigest: DIGEST },
    name: "apply_fleet_changes",
  })

  assert.equal(result.isError, true)
  assert.equal(result.structuredContent.error.name, "HostedFleetTransportError")
  assert.deepEqual(result.structuredContent.error.diagnostics, transportError.diagnostics)
  assert.equal(calls.planChangesOptions[0].transportStage, "pre-confirmation-replan")
  assert.equal(calls.applyChanges.length, 0)
})

for (const toolName of ["apply_alignments", "apply_fleet_changes"]) {
  test(`${toolName} requires every review page and a separate final approval`, async (context) => {
    const changes = Array.from({ length: 8 }, (_value, index) => ({
      desired: "on",
      kind: "zone-setting-update",
      settingId: `setting_${index}`,
      zoneId: "zone-one",
    }))
    const preview = changes.map((change, index) => ({
      body: { value: change.desired },
      currentValue: { value: "off" },
      label: `Enable setting ${index}`,
      method: "PATCH",
      path: `zones/${change.zoneId}/settings/${change.settingId}`,
      zoneId: change.zoneId,
      zoneName: "one.example",
    }))
    const base = toolName === "apply_alignments" ? plannedAlignmentBatch() : plannedChangeBatch()
    const plan = {
      ...base,
      planSet: {
        ...base.planSet,
        plans: [{ operations: preview, zoneId: "zone-one", zoneName: "one.example" }],
        preview,
      },
    }
    const batchAlignment = toolName === "apply_alignments"
    const input = batchAlignment
      ? { selectors: BATCH_SELECTORS }
      : { changes, planDigest: DIGEST }
    for (const scenario of [
      "approve",
      "cancel",
      "missing-middle",
      "missing-final",
      "approve-as-review",
      "review-as-approval",
      "decline-middle",
      "decline-final",
      "extra-field",
      "old-single-decision",
    ]) {
      await context.test(scenario, async (subcontext) => {
        let elicitations = 0
        const { calls, client } = await connectedFixture(subcontext, {
          serviceOverrides: batchAlignment ? { planBatchResult: plan } : { planChangesResult: plan },
          elicitationHandler: async (request) => {
            elicitations += 1
            assert.equal(calls.applyBatch.length + calls.applyChanges.length, 0)
            const keys = request.params.requestedSchema.required
            assert.ok(keys.length > 2)
            const middle = keys[1]
            const final = keys.at(-1)
            const fields = request.params.requestedSchema.properties
            assert.equal(fields[final].oneOf.at(-1).const, "approve")
            for (const key of keys.slice(0, -1)) {
              assert.deepEqual(fields[key].oneOf.map((option) => option.const), ["decline", "reviewed"])
            }
            const text = elicitationReviewText(request)
            for (let index = 0; index < changes.length; index += 1) {
              assert.ok(text.includes(`Enable setting ${index}`))
              assert.ok(text.includes(`settings/setting_${index}`))
            }
            const response = approvedElicitation(request)
            if (scenario === "cancel") return { action: "cancel" }
            if (scenario === "missing-middle") delete response.content[middle]
            if (scenario === "missing-final") delete response.content[final]
            if (scenario === "approve-as-review") response.content[middle] = "approve"
            if (scenario === "review-as-approval") response.content[final] = "reviewed"
            if (scenario === "decline-middle") response.content[middle] = "decline"
            if (scenario === "decline-final") response.content[final] = "decline"
            if (scenario === "extra-field") response.content.unrequested = "approve"
            if (scenario === "old-single-decision") response.content = { review_1: "approve" }
            return response
          },
        })
        const result = await client.callTool({ name: toolName, arguments: input })
        assert.equal(elicitations, 1)
        const writes = batchAlignment ? calls.applyBatch : calls.applyChanges
        if (scenario === "approve") {
          assert.equal(result.structuredContent.status, "verified")
          assert.deepEqual(writes, [batchAlignment
            ? { selectors: NORMALIZED_BATCH_SELECTORS, digest: DIGEST }
            : { changes, digest: DIGEST }])
        } else {
          const declined = scenario === "cancel" || scenario.startsWith("decline-")
          assert.equal(result.structuredContent.status, declined ? "confirmation-declined" : "confirmation-invalid")
          assert.equal(writes.length, 0)
        }
      })
    }
  })
}

test("MCP reviewed mutation tools bind intent, direct changes, and undo to signed confirmation", async (context) => {
  const requests = []
  const { calls, client } = await connectedFixture(context, {
    elicitationHandler: async (request) => {
      requests.push(request)
      return approvedElicitation(request)
    },
  })

  const intent = await client.callTool({
    arguments: {
      document: INTENT_DOCUMENT,
      planDigest: DIGEST,
    },
    name: "apply_fleet_intent",
  })
  const change = await client.callTool({
    arguments: {
      change: CHANGE,
      planDigest: DIGEST,
    },
    name: "apply_fleet_change",
  })
  const undo = await client.callTool({
    arguments: {
      activityId: "activity-one",
      planDigest: DIGEST,
    },
    name: "apply_activity_undo",
  })

  assert.equal(intent.structuredContent.status, "saved")
  assert.equal(change.structuredContent.status, "verified")
  assert.equal(undo.structuredContent.status, "verified")
  assert.equal(calls.applyIntent.length, 1)
  assert.equal(calls.applyChange.length, 1)
  assert.equal(calls.applyUndo.length, 1)
  assert.equal(requests.length, 3)
  assert.doesNotMatch(requests[0].params.message, /Exact request:/)
  assert.match(elicitationReviewText(requests[0]), /Cloudflare API writes: none/)
  assert.match(elicitationReviewText(requests[1]), /value: "off" -> "on"/)
  assert.match(requests[2].params.message, /Activity: activity-one/)
})

test("MCP tool errors redact the Cloudflare API token", async (context) => {
  const { client } = await connectedFixture(context, {
    serviceOverrides: {
      activityError: new Error(`Activity failed with ${SECRET}`),
    },
  })

  const result = await client.callTool({
    arguments: {},
    name: "list_activity",
  })

  assert.equal(result.isError, true)
  assert.equal(result.structuredContent.status, "error")
  assert.match(result.content[0].text, /\[redacted\]/)
  assert.doesNotMatch(JSON.stringify(result), new RegExp(SECRET))
})

test("MCP direct entrypoint applies explicit state and policy profiles", async () => {
  const environment = {
    CLOUDFLARE_ACCOUNT_ID: "account-one",
    CLOUDFLARE_API_TOKEN: SECRET,
  }
  const stderr = { write() {} }
  let serverOptions

  const result = await runFleetMcpMain({
    argv: [
      "--state-file",
      "profiles/state.json",
      "--policy-file=profiles/policy.json",
    ],
    environment,
    runServer(options) {
      serverOptions = options
      return "started"
    },
    stderr,
  })

  assert.equal(result, "started")
  assert.deepEqual(serverOptions, {
    environment,
    policyFile: "profiles/policy.json",
    stateFile: "profiles/state.json",
    stderr,
  })
})

test("MCP direct entrypoint rejects unknown options", async () => {
  await assert.rejects(
    runFleetMcpMain({ argv: ["--definitely-invalid"] }),
    /Unknown option: --definitely-invalid/,
  )
})

test("MCP stdio entrypoint negotiates the modern protocol without stdout noise", async (context) => {
  const transport = new StdioClientTransport({
    args: ["src/mcp.mjs"],
    command: process.execPath,
    cwd: process.cwd(),
    env: {
      CLOUDFLARE_ACCOUNT_ID: "account-one",
      CLOUDFLARE_API_TOKEN: SECRET,
      PATH: process.env.PATH || "",
    },
    stderr: "pipe",
  })
  let diagnostics = ""
  transport.stderr.on("data", (chunk) => {
    diagnostics += chunk
  })
  const client = new Client(
    { name: "cloudflare-fleet-stdio-test", version: "1.0.0" },
    {
      capabilities: { elicitation: {} },
      versionNegotiation: { mode: { pin: "2026-07-28" } },
    },
  )
  context.after(async () => {
    try {
      await client.close()
    } catch {}
  })

  await client.connect(transport)
  const result = await client.listTools()

  assert.deepEqual(
    result.tools.map((entry) => entry.name),
    TOOL_NAMES,
  )
  assert.match(diagnostics, /stdio server ready/)
  assert.doesNotMatch(diagnostics, new RegExp(SECRET))
})

test("list_adoption_candidates applies the gaps lens over the service result", async (context) => {
  const { calls, client } = await connectedFixture(context)

  const gaps = await client.callTool({
    arguments: {},
    name: "list_adoption_candidates",
  })
  const all = await client.callTool({
    arguments: { filters: { lens: "all" } },
    name: "list_adoption_candidates",
  })

  assert.equal(calls.listAdoption, 2)
  assert.equal(gaps.structuredContent.status, "ok")
  assert.equal(gaps.structuredContent.summary.candidates, 1)
  assert.equal(gaps.structuredContent.summary.valueGaps, 1)
  assert.match(gaps.content[0].text, /0 presence gaps, 1 value gaps/)
  assert.equal(all.structuredContent.summary.candidates, 2)
  assert.equal(all.structuredContent.summary.valueGaps, 1)
})

test("plan_fleet_adoption returns the digest-bound adoption plan", async (context) => {
  const { calls, client } = await connectedFixture(context)

  const result = await client.callTool({
    arguments: { request: { adopt: [{ candidateId: "zone-settings:brotli" }] } },
    name: "plan_fleet_adoption",
  })

  assert.equal(result.structuredContent.status, "planned")
  assert.equal(result.structuredContent.planSet.digest, DIGEST)
  assert.deepEqual(result.structuredContent.adoption.policyIds, ["adopt-zone-settings:brotli"])
  assert.match(result.content[0].text, /no Cloudflare API writes/)
  assert.equal(calls.planAdoption.length, 1)
  assert.equal(calls.planAdoption[0].adopt[0].candidateId, "zone-settings:brotli")
})

test("apply_fleet_adoption binds the reviewed adoption to signed confirmation", async (context) => {
  let request
  const { calls, client } = await connectedFixture(context, {
    elicitationHandler: async (incoming) => {
      request = incoming
      return approvedElicitation(incoming)
    },
  })

  const result = await client.callTool({
    arguments: {
      planDigest: DIGEST,
      request: { adopt: [{ candidateId: "zone-settings:brotli" }] },
    },
    name: "apply_fleet_adoption",
  })

  assert.equal(result.structuredContent.status, "saved")
  assert.equal(result.isError, undefined)
  assert.equal(calls.planAdoption.length, 1)
  assert.equal(calls.applyAdoption.length, 1)
  assert.equal(calls.applyAdoption[0].digest, DIGEST)
  assert.equal(calls.applyAdoption[0].request.adopt[0].candidateId, "zone-settings:brotli")
  assert.match(elicitationReviewText(request), /Cloudflare API writes: none/)
})
