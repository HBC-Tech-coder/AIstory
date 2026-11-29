import type {
  ParkComfyCapability,
  ParkComfyEndpointFixture,
} from "../lib/park-comfy/types";
import { fakeParkComfyMedia, sha256Hex } from "./test-park-comfy-fake-media";

export const TEST_WORKFLOW_ID = "wf-park-test";
export const TEST_WORKFLOW_VERSION = "1";
export const TEST_WORKFLOW_SHA = sha256Hex(
  Buffer.from("park-comfy-test-workflow-v1", "utf8"),
);
export const TEST_UNAVAILABLE_WORKFLOW_ID = "wf-park-unavailable";
export const TEST_UNAVAILABLE_WORKFLOW_VERSION = "1";
export const TEST_UNAVAILABLE_WORKFLOW_SHA = sha256Hex(
  Buffer.from("park-comfy-test-workflow-unavailable-v1", "utf8"),
);

export const REQ_SUCCESS = "req-success-1";
export const REQ_DUPLICATE = "req-dup-1";
export const REQ_COLLISION = "req-collision-1";
export const REQ_AMBIGUOUS = "req-amb-1";
export const REQ_NOT_FOUND = "req-404-1";
export const REQ_RUNNING = "req-running-1";
export const REQ_QUEUED = "req-queued-1";
export const REQ_RACE = "req-race-1";

export const ARTIFACT_GOOD = "art-good";
export const ARTIFACT_BAD_MIME = "art-bad-mime";
export const ARTIFACT_BAD_HASH = "art-bad-hash";
export const ARTIFACT_BAD_BYTES = "art-bad-bytes";
export const ARTIFACT_REDIRECT = "art-redirect";
export const ARTIFACT_EMPTY = "art-empty";
export const ARTIFACT_OVERSIZE = "art-oversize";
export const ARTIFACT_TEXT = "art-text";
export const ARTIFACT_MISSING = "art-missing";

export const TEST_ARTIFACT_BYTES = fakeParkComfyMedia("park-comfy-artifact");
export const TEST_REFERENCE_BYTES = fakeParkComfyMedia("park-comfy-reference", 96);
export const TEST_ARTIFACT_SHA = sha256Hex(TEST_ARTIFACT_BYTES);
export const TEST_REFERENCE_SHA = sha256Hex(TEST_REFERENCE_BYTES);

export function buildParkComfyTestFixture(baseUrl: string): ParkComfyEndpointFixture {
  // Deliberately not the proposed /v1/park-comfy production paths: the client
  // must use only the injected fixture map.
  return {
    fixtureVersion: "park-comfy-fixture-v1",
    provider: "park-comfy",
    protocol: "park-comfy-v1.1",
    baseUrl,
    endpoints: {
      capabilities: "/__park_comfy_fake__/v9/capabilities",
      submit: "/__park_comfy_fake__/v9/operations",
      query: "/__park_comfy_fake__/v9/operations/{requestId}",
      cancel: "/__park_comfy_fake__/v9/operations/{requestId}/cancel-intent",
      artifact: "/__park_comfy_fake__/v9/artifacts/{requestId}/{artifactId}",
    },
    envelope: {
      dataKey: "resultBody",
      errorKey: "faultBody",
      codeKey: "reasonCode",
      messageKey: "reasonDetail",
      retryableKey: "canRetry",
    },
    requestTimeoutMs: 5_000,
    contextTtlMs: 600_000,
    limits: {
      maxArtifactBytes: 4_096,
      maxJsonBytes: 1_048_576,
    },
  };
}

export function buildParkComfyTestCapabilities(): ParkComfyCapability[] {
  return [
    {
      workflowId: TEST_WORKFLOW_ID,
      workflowVersion: TEST_WORKFLOW_VERSION,
      workflowSha256: TEST_WORKFLOW_SHA,
      available: true,
      unavailableReason: null,
      supportsNegativePrompt: false,
      negativePromptUnavailableReason:
        "The H3 fixture workflow has no negative branch.",
      referenceSlots: ["first_frame"],
      maxReferences: 1,
      referencesUnavailableReason: null,
      widths: [768],
      heights: [480],
      fps: [24],
      frameCounts: [81],
      audioPolicies: ["silent"],
      cancelPending: true,
      cancelPendingUnavailableReason: null,
      cancelRunning: false,
      cancelRunningUnavailableReason:
        "Running cancellation requires an ownership lease the fixture does not provide.",
    },
    {
      workflowId: TEST_UNAVAILABLE_WORKFLOW_ID,
      workflowVersion: TEST_UNAVAILABLE_WORKFLOW_VERSION,
      workflowSha256: TEST_UNAVAILABLE_WORKFLOW_SHA,
      available: false,
      unavailableReason: "No GPU lease is assigned to this fixture workflow.",
      supportsNegativePrompt: false,
      negativePromptUnavailableReason:
        "An unavailable workflow cannot accept negative prompts.",
      referenceSlots: [],
      maxReferences: 0,
      referencesUnavailableReason:
        "An unavailable workflow cannot accept references.",
      widths: [],
      heights: [],
      fps: [],
      frameCounts: [],
      audioPolicies: [],
      cancelPending: false,
      cancelPendingUnavailableReason:
        "An unavailable workflow cannot be cancelled.",
      cancelRunning: false,
      cancelRunningUnavailableReason:
        "An unavailable workflow cannot be cancelled.",
    },
  ];
}
