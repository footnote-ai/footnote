/**
 * @description: Defines the request and response shapes shared by Footnote's web-facing APIs.
 * @footnote-scope: interface
 * @footnote-module: WebContracts
 * @footnote-risk: low - Contract drift can break client/server compatibility.
 * @footnote-ethics: medium - Contract clarity supports transparent behavior.
 */

import type {
    PersonaExpressionStrength,
    PartialResponseTemperament,
    Provenance,
    ResponseMetadata,
    TraceAxisScore,
    WorkflowRecord,
    WorkflowModeId,
} from '../policy/index.js';
import type {
    InternalImageRenderModelId,
    InternalImageTextModelId,
    SupportedImageOutputFormat,
    SupportedReasoningEffort,
} from '../providers.js';

// Standard API error envelope used by multiple endpoints.
export type ApiErrorResponse = {
    error: string;
    details?: string;
    retryAfter?: number;
};

/**
 * Provider-neutral identity exposed to signed-in web surfaces.
 *
 * @api.operationId: getAuthSession
 * @api.path: GET /api/auth/session
 */
export type AuthenticatedPrincipal = {
    issuer: string;
    subject: string;
    displayName: string | null;
};

/**
 * Public account-session state. Provider tokens and opaque session identifiers
 * stay backend-only.
 *
 * @api.operationId: getAuthSession
 * @api.path: GET /api/auth/session
 */
export type GetAuthSessionResponse =
    | {
          enabled: false;
          authenticated: false;
      }
    | {
          enabled: true;
          authenticated: false;
      }
    | {
          enabled: true;
          authenticated: true;
          principal: AuthenticatedPrincipal;
          isAdministrator: boolean;
          expiresAt: string;
          csrfToken: string;
      };

/**
 * Response returned by the admin execution endpoint.
 *
 * @api.operationId: getOperatorExecution
 * @api.path: GET /api/admin/executions/{responseId}
 */
export type ExecutionReportDebugCapture = {
    runId: string;
    stepId: string;
    attempt: number;
    invocation: number;
    inputText: string;
    inputTruncated: boolean;
    inputRedacted: boolean;
    outputText?: string;
    outputCandidateId?: string;
    outputTruncated?: boolean;
    outputRedacted?: boolean;
    outputUnavailable?: boolean;
    captureLimitReached?: boolean;
    omittedInvocationCount?: number;
};

export type ExecutionReportResponse = {
    responseId: string;
    workflow: WorkflowRecord;
    modelDebugCaptures: ExecutionReportDebugCapture[];
};

/** Process-local voice capacity, independent of call content and final response identity. */
export type RealtimeExecutionInspection =
    | { occupied: false }
    | {
          occupied: true;
          sessionCorrelationId: string;
          turnId: string;
          runId?: string;
          startedAt: number;
          ageMs: number;
          deadlineAt: number;
          cancellationRequestedAt?: number;
          cancellationDeadlineAt?: number;
          status: 'pending' | 'cancelling' | 'degraded';
          degradedReason?:
              'cancellation_unconfirmed' | 'execution_deadline_exceeded';
      };

/**
 * Review lifecycle used by operators while investigating one report.
 */
export type IncidentStatus =
    'new' | 'under_review' | 'confirmed' | 'dismissed' | 'resolved';

/**
 * Canonical audit event names recorded for incident workflows.
 */
export type IncidentAuditAction =
    | 'incident.created'
    | 'incident.remediated'
    | 'incident.status_changed'
    | 'incident.note_added';

/**
 * Outcome of the bot's immediate "mark under review" remediation attempt.
 */
export type IncidentRemediationState =
    | 'pending'
    | 'applied'
    | 'already_marked'
    | 'skipped_not_assistant'
    | 'failed';

/**
 * Operator-safe provenance pointers. Discord identifiers are already hashed by
 * the time these values leave the backend.
 */
export type IncidentPointers = {
    responseId?: string;
    guildId?: string;
    channelId?: string;
    messageId?: string;
    modelVersion?: string;
    chainHash?: string;
};

/**
 * One incident audit entry shown in detail views.
 */
export type IncidentAuditEvent = {
    action: IncidentAuditAction;
    actorHash?: string | null;
    notes?: string | null;
    createdAt: string;
};

/**
 * Remediation status returned with each incident response so operators can see
 * whether the bot successfully marked the message.
 */
export type IncidentRemediation = {
    state: IncidentRemediationState;
    applied: boolean;
    notes?: string | null;
    updatedAt?: string | null;
};

/**
 * Compact operator-safe incident row used by list responses and `/incident
 * list`.
 */
export type IncidentSummary = {
    incidentId: string;
    status: IncidentStatus;
    tags: string[];
    description?: string | null;
    contact?: string | null;
    createdAt: string;
    updatedAt: string;
    consentedAt: string;
    pointers: IncidentPointers;
    remediation: IncidentRemediation;
};

/**
 * Full operator-safe incident view, including audit history.
 */
export type IncidentDetail = IncidentSummary & {
    auditEvents: IncidentAuditEvent[];
};

/**
 * Report submission sent from the Discord bot to the backend. Raw Discord IDs
 * may appear here at the boundary, but the backend pseudonymizes them before
 * storage or operator responses.
 *
 * @api.operationId: postIncidentReport
 * @api.path: POST /api/incidents/report
 */
export type PostIncidentReportRequest = {
    reporterUserId: string;
    guildId?: string;
    channelId?: string;
    messageId?: string;
    jumpUrl?: string;
    responseId?: string;
    chainHash?: string;
    modelVersion?: string;
    tags?: string[];
    description?: string;
    contact?: string;
    consentedAt: string;
};

/**
 * Report creation response returned after the incident is durably stored.
 *
 * @api.operationId: postIncidentReport
 * @api.path: POST /api/incidents/report
 */
export type PostIncidentReportResponse = {
    incident: IncidentDetail;
    remediation: {
        state: 'pending';
    };
    claimCode: string;
};

/** Reporter-safe status shown to the signed-in account holder. */
export type ReporterIncidentSummary = {
    incidentId: string;
    status: IncidentStatus;
    createdAt: string;
    updatedAt: string;
};

/** @api.operationId: getAccountIncidents @api.path: GET /api/account/incidents */
export type GetAccountIncidentsResponse = {
    incidents: ReporterIncidentSummary[];
};

/** @api.operationId: postAccountIncidentClaim @api.path: POST /api/account/incidents/claim */
export type PostAccountIncidentClaimRequest = {
    claimCode: string;
};

/** @api.operationId: postAccountIncidentClaim @api.path: POST /api/account/incidents/claim */
export type PostAccountIncidentClaimResponse = {
    success: true;
};

/** @api.operationId: getAccountMemories @api.path: GET /api/account/memories */
export type AccountMemory = { id: string; text: string; createdAt: string };
export type GetAccountMemoriesResponse = { memories: AccountMemory[] };
/** @api.operationId: postAccountMemory @api.path: POST /api/account/memories */
export type PostAccountMemoryRequest = { text: string };
/** @api.operationId: postAccountMemory @api.path: POST /api/account/memories */
export type PostAccountMemoryResponse = { memory: AccountMemory };
/** @api.operationId: patchAccountMemory @api.path: PATCH /api/account/memories/{memoryId} */
export type PatchAccountMemoryRequest = { text: string };
/** @api.operationId: patchAccountMemory @api.path: PATCH /api/account/memories/{memoryId} */
export type PatchAccountMemoryResponse = { memory: AccountMemory };
/** @api.operationId: deleteAccountMemory @api.path: DELETE /api/account/memories/{memoryId} */
export type DeleteAccountMemoryResponse = { success: true };

/**
 * Newest-first incident list response for review tooling.
 *
 * @api.operationId: listIncidents
 * @api.path: GET /api/incidents
 */
export type GetIncidentsResponse = {
    incidents: IncidentSummary[];
};

/**
 * Detail response for one incident short ID.
 *
 * @api.operationId: getIncident
 * @api.path: GET /api/incidents/{incidentId}
 */
export type GetIncidentResponse = {
    incident: IncidentDetail;
};

/**
 * Operator status change request. `actorUserId` is optional so non-Discord
 * trusted callers can still use the API.
 *
 * @api.operationId: postIncidentStatus
 * @api.path: POST /api/incidents/{incidentId}/status
 */
export type PostIncidentStatusRequest = {
    status: IncidentStatus;
    actorUserId?: string;
    notes?: string;
};

/**
 * Status change response containing the fresh incident detail.
 *
 * @api.operationId: postIncidentStatus
 * @api.path: POST /api/incidents/{incidentId}/status
 */
export type PostIncidentStatusResponse = {
    incident: IncidentDetail;
};

/**
 * Appends an internal review note without changing incident status.
 *
 * @api.operationId: postIncidentNotes
 * @api.path: POST /api/incidents/{incidentId}/notes
 */
export type PostIncidentNotesRequest = {
    actorUserId?: string;
    notes: string;
};

/**
 * Note append response containing the fresh incident detail.
 *
 * @api.operationId: postIncidentNotes
 * @api.path: POST /api/incidents/{incidentId}/notes
 */
export type PostIncidentNotesResponse = {
    incident: IncidentDetail;
};

/**
 * Callback used by the Discord bot after it attempts the immediate under-review
 * edit.
 *
 * @api.operationId: postIncidentRemediation
 * @api.path: POST /api/incidents/{incidentId}/remediation
 */
export type PostIncidentRemediationRequest = {
    actorUserId?: string;
    state: Exclude<IncidentRemediationState, 'pending'>;
    notes?: string;
};

/**
 * Remediation update response containing the fresh incident detail.
 *
 * @api.operationId: postIncidentRemediation
 * @api.path: POST /api/incidents/{incidentId}/remediation
 */
export type PostIncidentRemediationResponse = {
    incident: IncidentDetail;
};

/**
 * Package-local normalized error model.
 * This is intentionally not an OpenAPI schema because it includes client-only fields
 * like endpoint and raw payload references.
 */
export type NormalizedApiError = {
    status: number | null;
    code: string;
    message: string;
    details?: string;
    retryAfter?: number;
    endpoint: string;
    raw?: unknown;
};

/**
 * @api.operationId: postChat
 * @api.path: POST /api/chat
 */
export type ChatSurface = 'web' | 'discord';

/**
 * @api.operationId: postChat
 * @api.path: POST /api/chat
 */
export type ChatTriggerKind =
    'submit' | 'direct' | 'invoked' | 'alias_candidate' | 'catchup';

/**
 * The semantic kind of participant resolved by a trusted surface adapter.
 *
 * @api.operationId: postChat
 * @api.path: POST /api/chat
 */
export type ChatAddressingParticipantKind =
    'persona' | 'external_participant' | 'unknown';

/**
 * How a participant was referenced by the incoming message.
 *
 * @api.operationId: postChat
 * @api.path: POST /api/chat
 */
export type ChatAddressingRelation =
    'explicit_mention' | 'reply' | 'plaintext_reference';

/**
 * A provider-neutral participant reference resolved by a trusted surface
 * adapter. Discord account IDs and mention markup are intentionally absent.
 *
 * @api.operationId: postChat
 * @api.path: POST /api/chat
 */
export type ChatAddressingParticipant =
    | {
          kind: 'persona';
          relation: ChatAddressingRelation;
          personaId: string;
          displayName: string;
      }
    | {
          kind: 'external_participant';
          relation: ChatAddressingRelation;
          displayName: string;
      }
    | {
          kind: 'unknown';
          relation: ChatAddressingRelation;
      };

/**
 * Provider-neutral facts about who a message addresses or discusses.
 * These facts are evidence for planning, not a final response decision.
 *
 * @api.operationId: postChat
 * @api.path: POST /api/chat
 */
export type ChatAddressingEvidence = {
    participants: ChatAddressingParticipant[];
    resolution: 'complete' | 'degraded';
    assistantMentioned: boolean;
    replyToAssistant: boolean;
    otherParticipantMentioned: boolean;
    replyToOtherParticipant: boolean;
};

/**
 * @description: Serializable adapter-supplied identity facts used only for surface formatting.
 * @footnote-scope: interface
 * @footnote-module: ChatAssistantIdentity
 * @footnote-risk: low - Invalid identity data can alter presentation but cannot select policy or persona behavior.
 * @footnote-ethics: medium - Clear identity boundaries protect user trust without granting authority to adapters.
 */
export type ChatAssistantIdentity = {
    displayName: string;
    mentionAliases: string[];
};

/**
 * Transport-neutral conversation entry sent to the backend chat workflow.
 */
export type ChatConversationMessage = {
    role: 'system' | 'user' | 'assistant';
    content: string;
    authorName?: string;
    authorId?: string;
    messageId?: string;
    createdAt?: string;
};

/**
 * Attachments provide lightweight modality hints without coupling the contract
 * to one surface's event model.
 *
 * @api.operationId: postChat
 * @api.path: POST /api/chat
 */
export type ChatAttachment = {
    kind: 'image' | 'file';
    url: string;
    contentType?: string;
    /** Safe reported size in bytes when available; request metadata only. */
    size?: number;
};

/**
 * Surface capabilities tell the backend which action types are actually usable
 * for this caller.
 */
export type ChatCapabilities = {
    canReact: boolean;
    canGenerateImages: boolean;
    canUseTts: boolean;
};

/**
 * Shared image-generation instructions returned by planning.
 */
export type ChatImageRequest = {
    prompt: string;
    aspectRatio?: 'auto' | 'square' | 'portrait' | 'landscape';
    background?: string;
    quality?: 'low' | 'medium' | 'high' | 'auto';
    style?: string;
    allowPromptAdjustment?: boolean;
    followUpResponseId?: string;
    outputFormat?: 'png' | 'webp' | 'jpeg';
    outputCompression?: number;
};

/**
 * Chat request shape shared by web and Discord callers.
 *
 * `capabilities` tells the backend which response types are usable on this
 * surface. `surfaceContext` is just lightweight request context, not a full
 * event payload from the caller.
 *
 * @api.operationId: postChat
 * @api.path: POST /api/chat
 */
export type PostChatRequest = {
    surface: ChatSurface;
    botPersonaId?: string;
    /** Trusted Discord adapter identity used only for response formatting. */
    assistantIdentity?: ChatAssistantIdentity;
    /** Operator default carried by a configured persona adapter, not a request override. */
    personaExpressionProfileStrength?: PersonaExpressionStrength;
    personaExpressionStrength?: PersonaExpressionStrength;
    modeId?: WorkflowModeId;
    maxReviewCycles?: number;
    traceTarget?: Partial<{
        tightness: TraceAxisScore;
        rationale: TraceAxisScore;
        attribution: TraceAxisScore;
        caution: TraceAxisScore;
        extent: TraceAxisScore;
    }>;
    plannerProfileId?: string;
    generateProfileId?: string;
    assessProfileId?: string;
    trigger: {
        kind: ChatTriggerKind;
        messageId?: string;
        addressing?: ChatAddressingEvidence;
    };
    latestUserInput: string;
    conversation: ChatConversationMessage[];
    attachments?: ChatAttachment[];
    capabilities?: ChatCapabilities;
    sessionId?: string;
    surfaceContext?: {
        channelId?: string;
        guildId?: string;
        userId?: string;
        requestHost?: string;
    };
};

/**
 * Text reply. This action means user-visible text should be displayed;
 * metadata may describe an execution attempt rather than a completed answer.
 * `answerProvenanceEligible` is the backend-owned distinction for the normal
 * answer footnote and answer-bound controls.
 *
 * @api.operationId: postChat
 * @api.path: POST /api/chat
 */
export type ChatMessageActionResponse = {
    action: 'message';
    message: string;
    modality: 'text' | 'tts';
    metadata: ResponseMetadata;
    /**
     * Whether the user-visible response is eligible for normal answer-provenance
     * presentation. Omitted by older responses, which preserves their existing
     * presentation.
     */
    answerProvenanceEligible?: boolean;
    /** Backend-issued, short-lived capability used only when the user explicitly publishes this exact answer. */
    publicationToken?: string;
};

/**
 * Reaction response for surfaces that can acknowledge briefly without a full
 * generated message.
 *
 * @api.operationId: postChat
 * @api.path: POST /api/chat
 */
export type ChatReactActionResponse = {
    action: 'react';
    reaction: string;
    metadata: null;
};

/**
 * Explicit no-reply response when the assistant should stay silent.
 *
 * @api.operationId: postChat
 * @api.path: POST /api/chat
 */
export type ChatIgnoreActionResponse = {
    action: 'ignore';
    metadata: null;
};

/**
 * Image handoff from planning. The backend returns instructions here, not the
 * rendered asset, so the caller can decide how to fulfill the request.
 *
 * @api.operationId: postChat
 * @api.path: POST /api/chat
 */
export type ChatImageActionResponse = {
    action: 'image';
    imageRequest: ChatImageRequest;
    metadata: null;
};

/**
 * Union of all chat response variants. Check `action` first, then read the
 * fields for that branch.
 *
 * @api.operationId: postChat
 * @api.path: POST /api/chat
 */
export type PostChatResponse =
    | ChatMessageActionResponse
    | ChatReactActionResponse
    | ChatIgnoreActionResponse
    | ChatImageActionResponse;

/** Backend-owned allowlist for an explicitly published answer. */
export type PublicResponseProjection = {
    answer: string;
    provenance: Provenance;
    limitations: string[];
    publishedAt: string;
    expiresAt: string;
};

/** @api.operationId: createPublicResponse @api.path: POST /api/public-responses */
export type CreatePublicResponseRequest = {
    responseId: string;
    answer: string;
    publicationToken: string;
};

/** @api.operationId: createPublicResponse @api.path: POST /api/public-responses */
export type CreatePublicResponseResponse = {
    publicId: string;
    publishedAt: string;
    expiresAt: string;
};

/** @api.operationId: getPublicResponse @api.path: GET /api/public-responses/{publicId} */
export type GetPublicResponseResponse = PublicResponseProjection;

/** @api.operationId: revokePublicResponse @api.path: DELETE /api/public-responses/{publicId} */
export type RevokePublicResponseRequest = {
    publicationToken: string;
};

/** @api.operationId: revokePublicResponse @api.path: DELETE /api/public-responses/{publicId} */
export type RevokePublicResponseResponse = {
    revoked: true;
};

/**
 * One chat profile choice exposed for Discord slash-command model switching.
 *
 * @api.operationId: getChatProfiles
 * @api.path: GET /api/chat/profiles
 */
export type ChatProfileOption = {
    id: string;
    description?: string;
};

/**
 * Bot/runtime-facing list of enabled chat profiles.
 *
 * @api.operationId: getChatProfiles
 * @api.path: GET /api/chat/profiles
 */
export type GetChatProfilesResponse = {
    profiles: ChatProfileOption[];
};

/**
 * Curated text-model vocabulary accepted by the trusted internal image route.
 * The concrete list lives in the shared provider registry so contracts, schema
 * validation, and Discord model choices stay aligned.
 *
 * @api.operationId: postInternalImageTask
 * @api.path: POST /api/internal/image
 */
export type InternalImageTextModel = InternalImageTextModelId;

/**
 * Curated image-model vocabulary accepted by the trusted internal image route.
 * The concrete list lives in the shared provider registry so contracts, schema
 * validation, and Discord model choices stay aligned.
 *
 * @api.operationId: postInternalImageTask
 * @api.path: POST /api/internal/image
 */
export type InternalImageRenderModel = InternalImageRenderModelId;

/**
 * Internal image quality values accepted by the trusted backend image route.
 *
 * @api.operationId: postInternalImageTask
 * @api.path: POST /api/internal/image
 */
export type InternalImageQuality = 'low' | 'medium' | 'high' | 'auto';

/**
 * Internal image size values accepted by the trusted backend image route.
 *
 * @api.operationId: postInternalImageTask
 * @api.path: POST /api/internal/image
 */
export type InternalImageSize =
    '1024x1024' | '1024x1536' | '1536x1024' | 'auto';

/**
 * Internal image background values accepted by the trusted backend image route.
 *
 * @api.operationId: postInternalImageTask
 * @api.path: POST /api/internal/image
 */
export type InternalImageBackground = 'auto' | 'transparent' | 'opaque';

/**
 * One normalized image annotation bundle returned by backend-owned image
 * execution.
 *
 * @api.operationId: postInternalImageTask
 * @api.path: POST /api/internal/image
 */
export type InternalImageAnnotations = {
    title: string | null;
    description: string | null;
    note: string | null;
    adjustedPrompt?: string | null;
};

/**
 * User-context fields the backend image runtime uses to assemble the
 * Footnote-owned prompt overlay and developer prompt.
 *
 * @api.operationId: postInternalImageTask
 * @api.path: POST /api/internal/image
 */
export type InternalImageUserContext = {
    username: string;
    nickname: string;
    guildName: string;
};

/**
 * Optional routing context used for backend logging and Discord-side usage
 * accounting.
 *
 * @api.operationId: postInternalImageTask
 * @api.path: POST /api/internal/image
 */
export type InternalImageChannelContext = {
    channelId?: string;
    guildId?: string;
};

/**
 * Optional prompt-policy details included by trusted callers so backend trace
 * metadata can preserve policy outcomes independent of Discord presentation.
 *
 * TODO(auth-memory-governance): Treat these fields as sensitive prompt
 * metadata once user opt-in auth/memory/governance controls are available.
 */
export type InternalImagePromptPolicyContext = {
    originalPrompt?: string;
    maxInputChars?: number;
    policyTruncated?: boolean;
};

/**
 * Trusted internal request for backend-owned image generation.
 *
 * @api.operationId: postInternalImageTask
 * @api.path: POST /api/internal/image
 */
export type PostInternalImageGenerateRequest = {
    task: 'generate';
    prompt: string;
    textModel: InternalImageTextModel;
    imageModel: InternalImageRenderModel;
    size: InternalImageSize;
    quality: InternalImageQuality;
    background: InternalImageBackground;
    style: string;
    allowPromptAdjustment: boolean;
    outputFormat: SupportedImageOutputFormat;
    outputCompression: number;
    aspectRatio?: 'auto' | 'square' | 'portrait' | 'landscape';
    promptPolicy?: InternalImagePromptPolicyContext;
    user: InternalImageUserContext;
    followUpResponseId?: string;
    channelContext?: InternalImageChannelContext;
    /** Discord delivery recovery correlation only; it is never provider input. */
    recoverableTaskId?: string;
    stream?: boolean;
};

/**
 * Normalized image artifact payload returned by backend-owned image execution.
 *
 * @api.operationId: postInternalImageTask
 * @api.path: POST /api/internal/image
 */
export type InternalImageGenerationArtifact = {
    responseId: string | null;
    textModel: InternalImageTextModel;
    /** Backend-selected effective effort for this request's image prompt. */
    reasoningEffort?: SupportedReasoningEffort;
    imageModel: InternalImageRenderModel;
    revisedPrompt: string | null;
    finalStyle: string;
    annotations: InternalImageAnnotations;
    finalImageBase64: string;
    outputFormat: SupportedImageOutputFormat;
    outputCompression: number;
    usage: {
        inputTokens: number;
        cachedInputTokens?: number;
        cacheWriteTokens?: number;
        outputTokens: number;
        totalTokens: number;
        imageCount: number;
        partialImageCount: number;
        providerUsageAvailable?: boolean;
    };
    costs: {
        text: number;
        image: number;
        total: number;
        perImage: number;
    };
    generationTimeMs: number;
};

/**
 * Trusted internal response for backend-owned image generation.
 *
 * @api.operationId: postInternalImageTask
 * @api.path: POST /api/internal/image
 */
export type PostInternalImageGenerateResponse = {
    task: 'generate';
    result: InternalImageGenerationArtifact;
};

/**
 * One streamed partial-image preview emitted by the trusted internal image
 * route when the caller opts into NDJSON streaming.
 *
 * @api.operationId: postInternalImageTask
 * @api.path: POST /api/internal/image
 */
export type InternalImagePartialImageEvent = {
    type: 'partial_image';
    index: number;
    base64: string;
};

/**
 * One streamed final result event emitted by the trusted internal image route.
 *
 * @api.operationId: postInternalImageTask
 * @api.path: POST /api/internal/image
 */
export type InternalImageResultEvent = {
    type: 'result';
    task: 'generate';
    result: InternalImageGenerationArtifact;
};

/**
 * One streamed terminal error emitted by the trusted internal image route
 * after streaming has already started.
 *
 * @api.operationId: postInternalImageTask
 * @api.path: POST /api/internal/image
 */
export type InternalImageErrorEvent = {
    type: 'error';
    error: string;
};

/**
 * Narrow streamed event union for the trusted internal image route.
 *
 * @api.operationId: postInternalImageTask
 * @api.path: POST /api/internal/image
 */
export type InternalImageStreamEvent =
    | InternalImagePartialImageEvent
    | InternalImageResultEvent
    | InternalImageErrorEvent;

/**
 * Narrow trusted internal image-task request union.
 *
 * @api.operationId: postInternalImageTask
 * @api.path: POST /api/internal/image
 */
export type PostInternalImageRequest = PostInternalImageGenerateRequest;

/**
 * Narrow trusted internal image-task response union.
 *
 * @api.operationId: postInternalImageTask
 * @api.path: POST /api/internal/image
 */
export type PostInternalImageResponse = PostInternalImageGenerateResponse;

/**
 * Internal task discriminator for the trusted `/api/internal/text` endpoint.
 * The endpoint stays task-based on purpose so trusted callers cannot turn it
 * into a generic prompt proxy.
 *
 * @api.operationId: postInternalTextTask
 * @api.path: POST /api/internal/text
 */
export type InternalTextTask = 'news' | 'image_description';

/**
 * One structured news item returned by the internal `news` task.
 *
 * @api.operationId: postInternalTextTask
 * @api.path: POST /api/internal/text
 */
export type InternalNewsItem = {
    title: string;
    summary: string;
    url: string;
    source: string;
    timestamp?: string;
    thumbnail?: string | null;
    image?: string | null;
};

/**
 * Trusted internal request for the `/news` task. The backend owns
 * prompt assembly and model execution; callers only send task inputs.
 *
 * @api.operationId: postInternalTextTask
 * @api.path: POST /api/internal/text
 */
export type PostInternalNewsTaskRequest = {
    task: 'news';
    query?: string;
    category?: string;
    maxResults?: number;
    /** Backend resolves this against the selected profile and omits unsupported values fail-open. */
    reasoningEffort?: SupportedReasoningEffort;
    verbosity?: 'low' | 'medium' | 'high';
    channelContext?: {
        channelId?: string;
        guildId?: string;
        /** Backend-only safety-ID input. It must never be mirrored into prompts or logs. */
        userId?: string;
    };
};

/**
 * Trusted internal response for the `/news` task.
 *
 * @api.operationId: postInternalTextTask
 * @api.path: POST /api/internal/text
 */
export type PostInternalNewsTaskResponse = {
    task: 'news';
    result: {
        news: InternalNewsItem[];
        summary: string;
    };
};

/**
 * Optional routing context used for backend logging and Discord-side usage
 * attribution on trusted internal text tasks.
 *
 * @api.operationId: postInternalTextTask
 * @api.path: POST /api/internal/text
 */
export type InternalTextChannelContext = {
    channelId?: string;
    guildId?: string;
};

/**
 * Trusted internal request for the image-description helper task. The backend
 * owns the prompt, vision call, and spend recording; callers only send the
 * image URL plus optional grounding text.
 *
 * @api.operationId: postInternalTextTask
 * @api.path: POST /api/internal/text
 */
export type PostInternalImageDescriptionTaskRequest = {
    task: 'image_description';
    imageUrl: string;
    context?: string;
    channelContext?: InternalTextChannelContext;
};

/**
 * Normalized token usage returned by the internal image-description helper.
 *
 * @api.operationId: postInternalTextTask
 * @api.path: POST /api/internal/text
 */
export type InternalTextUsage = {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
};

/**
 * Normalized cost breakdown returned by the internal image-description helper.
 *
 * @api.operationId: postInternalTextTask
 * @api.path: POST /api/internal/text
 */
export type InternalTextCosts = {
    input: number;
    output: number;
    total: number;
};

/**
 * Trusted internal response for the image-description helper task.
 *
 * The `description` field carries the compact text payload that Discord uses
 * for chat grounding today. It may contain structured JSON text when that
 * preserves more useful image details than a plain sentence would.
 *
 * @api.operationId: postInternalTextTask
 * @api.path: POST /api/internal/text
 */
export type PostInternalImageDescriptionTaskResponse = {
    task: 'image_description';
    result: {
        description: string;
        model: string;
        usage: InternalTextUsage;
        costs: InternalTextCosts;
    };
};

/**
 * Narrow trusted internal text-task request union. This stays purpose-built on
 * purpose; it is not a generic prompt proxy.
 *
 * @api.operationId: postInternalTextTask
 * @api.path: POST /api/internal/text
 */
export type PostInternalTextRequest =
    PostInternalNewsTaskRequest | PostInternalImageDescriptionTaskRequest;

/**
 * Narrow trusted internal text-task response union.
 *
 * @api.operationId: postInternalTextTask
 * @api.path: POST /api/internal/text
 */
export type PostInternalTextResponse =
    PostInternalNewsTaskResponse | PostInternalImageDescriptionTaskResponse;

/**
 * @api.operationId: postTraces
 * @api.path: POST /api/traces
 */
export type PostTracesRequest = ResponseMetadata;

/**
 * @api.operationId: postTraces
 * @api.path: POST /api/traces
 */
export type PostTracesResponse = {
    ok: true;
    responseId: string;
};

/**
 * Optional metadata scores shown next to the TRACE wheel in a trace-card.
 * Omitted scores render as unavailable.
 */
export type TraceCardChipData = {
    evidenceScore?: TraceAxisScore;
    freshnessScore?: TraceAxisScore;
};

/** Presentation-only rendering target for trace-card PNG delivery. */
export type TraceCardRenderVariant = 'canonical' | 'discord';

/**
 * @api.operationId: postTraceCards
 * @api.path: POST /api/trace-cards
 */
export type PostTraceCardRequest = {
    responseId?: string;
    temperament?: PartialResponseTemperament;
    chips?: TraceCardChipData;
    /** Defaults to canonical so existing callers retain the full card. */
    variant?: TraceCardRenderVariant;
};

/**
 * @api.operationId: postTraceCards
 * @api.path: POST /api/trace-cards
 */
export type PostTraceCardResponse = {
    responseId: string;
    pngBase64: string;
};

/**
 * @api.operationId: postTraceCardsFromTrace
 * @api.path: POST /api/trace-cards/from-trace
 */
export type PostTraceCardFromTraceRequest = {
    responseId: string;
    /** Defaults to canonical so existing callers retain the full card. */
    variant?: TraceCardRenderVariant;
};

/**
 * @api.operationId: postTraceCardsFromTrace
 * @api.path: POST /api/trace-cards/from-trace
 */
export type PostTraceCardFromTraceResponse = PostTraceCardResponse;

/**
 * @api.operationId: getTraceCardSvg
 * @api.path: GET /api/traces/{responseId}/assets/trace-card.svg
 */
export type GetTraceCardSvgResponse = string;

/**
 * @api.operationId: getTrace
 * @api.path: GET /api/traces/{responseId}
 */
export type GetTraceResponse = TraceDisplayMetadata;

/**
 * Backend-owned trace-read projection. Valid records are complete; malformed
 * optional fields may be omitted and listed in displayIntegrity instead.
 */
export type TraceDisplayMetadata = ResponseMetadata & {
    displayIntegrity: {
        status: 'complete' | 'partial';
        unavailableFields: string[];
    };
};

/** @api.operationId: getTrace @api.path: GET /api/traces/{responseId} */
export type GetTraceDisplayResponse = TraceDisplayMetadata;

/**
 * @api.operationId: getTrace
 * @api.path: GET /api/traces/{responseId}
 */
export type GetTraceStaleResponse = {
    message: 'Trace is stale';
    metadata: TraceDisplayMetadata;
};

/**
 * One model-produced response candidate retained with its parent trace.
 * Candidate text is available only from the dedicated history endpoint.
 *
 * @api.operationId: getResponseVersions
 * @api.path: GET /api/traces/{responseId}/response-versions
 */
export type ResponseCandidateStage =
    | 'initial_generation'
    | 'revision'
    | 'condensation'
    | 'presentation_draft'
    | 'presentation_finalization'
    | 'presentation_repair'
    | 'fallback';

/** @api.operationId: getResponseVersions @api.path: GET /api/traces/{responseId}/response-versions */
export type ResponseCandidate = {
    id: string;
    /**
     * Response-history/influence ancestry only. This is not evidence or
     * provenance authority; authoritative context remains the source of truth.
     */
    parentCandidateId?: string;
    workflowStepId: string;
    sequence: number;
    stage: ResponseCandidateStage;
    state: 'selected' | 'superseded';
    text: string;
};

/** @api.operationId: getResponseVersions @api.path: GET /api/traces/{responseId}/response-versions */
export type GetResponseVersionsResponse = {
    responseId: string;
    candidates: ResponseCandidate[];
};

/** @api.operationId: getResponseVersions @api.path: GET /api/traces/{responseId}/response-versions */
export type GetResponseVersionsStaleResponse = {
    message: 'Trace is stale';
    responseId: string;
    candidates: ResponseCandidate[];
};

/**
 * @api.operationId: getRuntimeConfig
 * @api.path: GET /config.json
 */
export type GetRuntimeConfigResponse = {
    turnstileSiteKey: string;
    setup: {
        required: boolean;
        routePath: '/setup';
    };
    publicContext: {
        nycSept11Records: boolean;
    };
};

/**
 * @api.operationId: postSetupSession
 * @api.path: POST /api/setup/session
 */
export type PostSetupSessionRequest = {
    code: string;
};

/**
 * @api.operationId: postSetupSession
 * @api.path: POST /api/setup/session
 */
export type PostSetupSessionResponse = {
    ok: true;
    expiresAt: string;
    csrfToken: string;
};

/**
 * @api.operationId: postSetupOperatorLink
 * @api.path: POST /api/setup/operator-link
 */
export type PostSetupOperatorLinkRequest = {
    action: 'settings' | 'reset';
};

/**
 * @api.operationId: postSetupOperatorLink
 * @api.path: POST /api/setup/operator-link
 */
export type PostSetupOperatorLinkResponse = {
    ok: true;
    action: 'settings' | 'reset';
    mode: 'operator' | 'first-run';
    setupPath: string;
    setupUrl: string;
    expiresAt: string;
    settingsState: 'present' | 'missing' | 'reset';
    backupPath?: string;
};

/** One server-approved TrustGraph destination safe to display to setup users. */
export type SetupRepositoryContextTarget = {
    id: string;
    flow: string;
    collection: string;
    workspace: string;
};

/** Connection state exposes only the backend's configured destination list, never credentials. */
export type GetSetupRepositoryContextConnectionStateResponse = {
    configured: boolean;
    targets: SetupRepositoryContextTarget[];
};

/** Selects a destination already approved in backend runtime configuration. */
export type PostSetupRepositoryContextConnectionTestRequest = {
    targetId: string;
};

/** @api.operationId: postSetupRepositoryContextConnectionTest @api.path: POST /api/setup/repository-context/connection/test */
export type PostSetupRepositoryContextConnectionTestResponse = {
    connected: true;
    targetId: string;
    testedAt: string;
};

export type SetupRepositoryContextPreviewFile = {
    path: string;
    sizeBytes: number;
};

/** @api.operationId: getSetupRepositoryContextPreview @api.path: GET /api/setup/repository-context/preview */
export type GetSetupRepositoryContextPreviewResponse = {
    revision: string;
    fileCount: number;
    totalBytes: number;
    files: SetupRepositoryContextPreviewFile[];
    skipped: { path: string; reason: string }[];
};

export type SetupRepositoryContextLoadStatus =
    'added' | 'changed' | 'unchanged' | 'skipped' | 'failed';

/** @api.operationId: postSetupRepositoryContextLoad @api.path: POST /api/setup/repository-context/load */
export type PostSetupRepositoryContextLoadRequest = {
    targetId: string;
};

/** @api.operationId: postSetupRepositoryContextLoad @api.path: POST /api/setup/repository-context/load */
export type PostSetupRepositoryContextLoadResponse = {
    repositoryId: string;
    startedAt: string;
    completedAt: string;
    selectedFileCount: number;
    selectedBytes: number;
    counts: {
        added: number;
        changed: number;
        unchanged: number;
        skipped: number;
        failed: number;
    };
    items: {
        path: string;
        status: SetupRepositoryContextLoadStatus;
        sizeBytes?: number;
    }[];
};

export type AdminSettingsValidationErrorCategory =
    | 'yaml_parse_error'
    | 'invalid_root'
    | 'legacy_shape_removed'
    | 'invalid_key_format'
    | 'unsupported_key'
    | 'secret_key_forbidden'
    | 'bootstrap_key_forbidden'
    | 'invalid_version'
    | 'type_mismatch'
    | 'payload_too_large'
    | 'internal_error';

export type AdminSettingsValidationError = {
    message: string;
    pointer: string | null;
    category: AdminSettingsValidationErrorCategory;
};

export type AdminSettingsSchemaField = {
    envKey: string;
    section: string;
    path: string[];
    kind:
        | 'string'
        | 'boolean'
        | 'integer'
        | 'integer_or_auto'
        | 'number'
        | 'csv'
        | 'enum'
        | 'json';
    description: string;
    defaultValue?: string | number | boolean | readonly string[];
    allowedValues?: readonly string[];
};

/**
 * @api.operationId: getAdminSettingsSchema
 * @api.path: GET /api/admin/settings/schema
 */
export type GetAdminSettingsSchemaResponse = {
    ok: true;
    schemaVersion: number;
    settingsDocumentVersion: number;
    fields: AdminSettingsSchemaField[];
};

/**
 * @api.operationId: postAdminSettingsValidate
 * @api.path: POST /api/admin/settings/validate
 */
export type PostAdminSettingsValidateRequest = string;

/**
 * @api.operationId: postAdminSettingsValidate
 * @api.path: POST /api/admin/settings/validate
 */
export type PostAdminSettingsValidateResponse = {
    ok: true;
    valid: true;
    normalizedSummary: {
        version: number;
        settingsKeysCount: number;
        discordBotsCount: number;
    };
    warnings: string[];
    restartRequired: true;
};

/**
 * @api.operationId: postAdminSettingsValidate
 * @api.path: POST /api/admin/settings/validate
 * @api.operationId: putAdminSettingsYaml
 * @api.path: PUT /api/admin/settings.yaml
 */
export type AdminSettingsValidationFailureResponse = {
    error: string;
    validationErrors: AdminSettingsValidationError[];
};

/**
 * @api.operationId: putAdminSettingsYaml
 * @api.path: PUT /api/admin/settings.yaml
 */
export type PutAdminSettingsYamlResponse = {
    ok: true;
    etag: string;
    restartRequired: true;
    applied: false;
};

/**
 * Recoverable task kinds are intentionally narrow until another backend-owned
 * delivery workflow opts into this persistence seam.
 *
 * @api.operationId: postInternalRecoverableTask
 * @api.path: POST /api/internal/recoverable-tasks
 */
export type RecoverableTaskKind = 'image_generation';

/** @api.operationId: postInternalRecoverableTask @api.path: POST /api/internal/recoverable-tasks */
export type RecoverableTaskState =
    'started' | 'recovering' | 'complete' | 'failed';

/**
 * Minimal delivery record used to reconcile a public Discord reply after a restart.
 * Prompts, provider requests, image bytes, and error details are deliberately excluded.
 *
 * @api.operationId: postInternalRecoverableTask
 * @api.path: POST /api/internal/recoverable-tasks
 */
export type RecoverableTask = {
    id: string;
    kind: RecoverableTaskKind;
    state: RecoverableTaskState;
    botProfileId: string;
    discordChannelId: string;
    discordMessageId: string;
    createdAt: string;
    updatedAt: string;
};

/** @api.operationId: postInternalRecoverableTask @api.path: POST /api/internal/recoverable-tasks */
export type PostInternalRecoverableTaskCreateRequest = {
    kind: RecoverableTaskKind;
    botProfileId: string;
    discordChannelId: string;
    discordMessageId: string;
};

/** @api.operationId: postInternalRecoverableTask @api.path: POST /api/internal/recoverable-tasks */
export type PostInternalRecoverableTaskCreateResponse = {
    task: RecoverableTask;
};

/** @api.operationId: postInternalRecoverableTaskClaim @api.path: POST /api/internal/recoverable-tasks/claim */
export type PostInternalRecoverableTaskClaimRequest = { botProfileId: string };

/** @api.operationId: postInternalRecoverableTaskClaim @api.path: POST /api/internal/recoverable-tasks/claim */
export type PostInternalRecoverableTaskClaimResponse = {
    tasks: RecoverableTask[];
};

/** @api.operationId: postInternalRecoverableTaskFinish @api.path: POST /api/internal/recoverable-tasks/{taskId}/finish */
export type PostInternalRecoverableTaskFinishRequest = {
    state: Extract<RecoverableTaskState, 'complete' | 'failed'>;
};

/** @api.operationId: postInternalRecoverableTaskFinish @api.path: POST /api/internal/recoverable-tasks/{taskId}/finish */
export type PostInternalRecoverableTaskFinishResponse = {
    task: RecoverableTask | null;
    changed: boolean;
};
