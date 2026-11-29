import "server-only";

/** Exact `local-drama-project-r1` DTOs. No browser actor/owner field exists. */
export type LocalDramaProjectCreator = Readonly<{
  issuer: string;
  subject: string;
}>;

export type LocalDramaProjectSourceBinding = Readonly<{
  version: 1 | 2;
  projectId: number;
  ownerKey: string;
  creationRequestId: string;
  creationFingerprint: string;
  createdAt: string;
}>;

export type LocalDramaProjectSubmitInput = Readonly<{
  requestId: string;
  externalProjectId: string;
  title: string;
  creator: LocalDramaProjectCreator;
  sourceBinding: LocalDramaProjectSourceBinding;
}>;

export type LocalDramaProjectActingService = Readonly<{
  namespace: string;
  principalId: string;
  serviceMemberId: string;
}>;

export type LocalDramaProjectResponse = Readonly<{
  contract: "local-drama-project-r1";
  requestId: string;
  externalProjectId: string;
  projectId: string;
  mappingRevision: number;
  creator: LocalDramaProjectCreator;
  sourceBinding: LocalDramaProjectSourceBinding;
  actingService: LocalDramaProjectActingService;
  status: "provisioned";
}>;

export type LocalDramaProjectSubmitVerification = Readonly<{
  readonly input: LocalDramaProjectSubmitInput;
  readonly response: LocalDramaProjectResponse;
}>;

export interface LocalDramaProjectPort {
  submit(
    input: LocalDramaProjectSubmitInput,
  ): Promise<LocalDramaProjectResponse>;
  query(input: {
    readonly externalProjectId: string;
    readonly requestId: string;
  }): Promise<LocalDramaProjectResponse>;
}
