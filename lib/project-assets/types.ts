import type {
  GenerationJobProvider,
  GenerationJobStatus,
} from "@/lib/generation-jobs/types";
import type { ComfyUIModality } from "@/lib/providers/comfyui/types";

export type ProjectAssetOrientation =
  | "landscape"
  | "portrait"
  | "square"
  | "unknown";

/**
 * Generation and production providers that may own a project asset. The
 * LocalMiniDrama park-comfy seam is a production provider, not a
 * GenerationJob provider, so it is additive here instead of widening the
 * generation-job union.
 */
export type ProjectAssetProvider = GenerationJobProvider | "park-comfy";

export type ProjectAsset = {
  id: string;
  projectId: number;
  /** Stable adoption/generation identity, unique within the asset store. */
  jobId: string;
  provider: ProjectAssetProvider;
  modality: ComfyUIModality;
  status: "ready";
  releaseClassification?: "non_publishable";
  name: string;
  url: string;
  contentHash: string;
  contentType: string;
  bytes: number;
  orientation: ProjectAssetOrientation;
  workflow?: {
    id: string;
    version: number;
  };
  seed?: number;
  provenance:
    | {
        source: "aistory-generation-job";
        requestFingerprint: string;
        generationStatus: Extract<GenerationJobStatus, "succeeded">;
      }
    | {
        source: "aistory-video-ab-experiment";
        experimentId: string;
        runId: string;
        variantId: "A" | "B";
        workflowSha256: string;
      }
    | {
        source: "aistory-park-comfy";
        runId: string;
        /** `null` for the final composed film. */
        shotId: string | null;
        requestId: string;
      }
    | {
        /**
         * Locally uploaded test reference. It is user-provided, never
         * AI-generated and never approved.
         */
        source: "aistory-local-user-reference";
        sourceShotId: string;
        donorSnapshotRevision: string;
        /**
         * Immutable replacement chain: the previous same-scope head this
         * upload superseded, or `null` for the root. Absent on legacy records
         * is read as `null` only when the chain is unambiguous.
         */
        supersedesAssetId: string | null;
      }
    | {
        /** User-uploaded SCAIL2 source, kept separately from generated media. */
        source: "aistory-scail2-source";
        sourceHash: string;
        kind: "motion-video" | "character-image";
      };
  generatedAt: string;
  createdAt: string;
};

export type ProjectAssetList = {
  projectId: number;
  total: number;
  items: ProjectAsset[];
};

export type AdoptProjectAssetResult = {
  asset: ProjectAsset;
  created: boolean;
};
