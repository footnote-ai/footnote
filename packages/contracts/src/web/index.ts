/**
 * @description: Re-exports the shared web API types and validation schemas used across Footnote packages.
 * @footnote-scope: interface
 * @footnote-module: WebContractsIndex
 * @footnote-risk: low - Incorrect exports can cause type mismatches.
 * @footnote-ethics: low - Export surface only; no runtime behavior.
 */

// Shared error envelopes.
export type { ApiErrorResponse, NormalizedApiError } from './types.js';
export * from './discordAccounts.js';

/**
 * @api.operationId: getAuthSession
 * @api.path: GET /api/auth/session
 */
export type {
    AuthenticatedPrincipal,
    ExecutionReportDebugCapture,
    GetAuthSessionResponse,
    ExecutionReportResponse,
    RealtimeExecutionInspection,
} from './types.js';

/**
 * @api.operationId: postChat
 * @api.path: POST /api/chat
 */
export type {
    ChatSurface,
    ChatTriggerKind,
    ChatAddressingParticipantKind,
    ChatAddressingRelation,
    ChatAddressingParticipant,
    ChatAddressingEvidence,
    ChatAssistantIdentity,
    ChatProfileOption,
    ChatConversationMessage,
    ChatAttachment,
    ChatCapabilities,
    ChatImageRequest,
    PostChatRequest,
    ChatMessageActionResponse,
    ChatReactActionResponse,
    ChatIgnoreActionResponse,
    ChatImageActionResponse,
    PostChatResponse,
    GetChatProfilesResponse,
} from './types.js';
export type { PersonaExpressionStrength } from '../policy/index.js';

/**
 * @api.operationId: postInternalTextTask
 * @api.path: POST /api/internal/text
 */
export type {
    InternalTextTask,
    InternalTextChannelContext,
    InternalTextCosts,
    InternalNewsItem,
    InternalTextUsage,
    PostInternalImageDescriptionTaskRequest,
    PostInternalImageDescriptionTaskResponse,
    PostInternalNewsTaskRequest,
    PostInternalNewsTaskResponse,
    PostInternalTextRequest,
    PostInternalTextResponse,
} from './types.js';

/**
 * @api.operationId: postInternalImageTask
 * @api.path: POST /api/internal/image
 */
export type {
    InternalImageAnnotations,
    InternalImageBackground,
    InternalImageChannelContext,
    InternalImageErrorEvent,
    InternalImageGenerationArtifact,
    InternalImagePartialImageEvent,
    InternalImageQuality,
    InternalImageRenderModel,
    InternalImageResultEvent,
    InternalImageSize,
    InternalImageStreamEvent,
    InternalImageTextModel,
    InternalImageUserContext,
    PostInternalImageGenerateRequest,
    PostInternalImageGenerateResponse,
    PostInternalImageRequest,
    PostInternalImageResponse,
} from './types.js';

/**
 * @api.operationId: postTraces
 * @api.path: POST /api/traces
 */
export type { PostTracesRequest, PostTracesResponse } from './types.js';

/**
 * @api.operationId: postTraceCards
 * @api.path: POST /api/trace-cards
 */
export type {
    PostTraceCardRequest,
    PostTraceCardResponse,
    GetTraceCardSvgResponse,
    TraceCardChipData,
    TraceCardRenderVariant,
} from './types.js';

/**
 * @api.operationId: postTraceCardsFromTrace
 * @api.path: POST /api/trace-cards/from-trace
 */
export type {
    PostTraceCardFromTraceRequest,
    PostTraceCardFromTraceResponse,
} from './types.js';

/**
 * @api.operationId: getTrace
 * @api.path: GET /api/traces/{responseId}
 */
export type {
    GetTraceResponse,
    GetTraceStaleResponse,
    GetTraceDisplayResponse,
    TraceDisplayMetadata,
} from './types.js';

/**
 * @api.operationId: createPublicResponse
 * @api.path: POST /api/public-responses
 * @api.operationId: getPublicResponse
 * @api.path: GET /api/public-responses/{publicId}
 * @api.operationId: revokePublicResponse
 * @api.path: DELETE /api/public-responses/{publicId}
 */
export type {
    PublicResponseProjection,
    CreatePublicResponseRequest,
    CreatePublicResponseResponse,
    GetPublicResponseResponse,
    RevokePublicResponseRequest,
    RevokePublicResponseResponse,
} from './types.js';

/**
 * @api.operationId: getResponseVersions
 * @api.path: GET /api/traces/{responseId}/response-versions
 */
export type {
    ResponseCandidateStage,
    ResponseCandidate,
    GetResponseVersionsResponse,
    GetResponseVersionsStaleResponse,
} from './types.js';

/**
 * @api.operationId: getRuntimeConfig
 * @api.path: GET /config.json
 */
export type { GetRuntimeConfigResponse } from './types.js';

/**
 * @api.operationId: postSetupSession
 * @api.path: POST /api/setup/session
 */
export type {
    PostSetupSessionRequest,
    PostSetupSessionResponse,
    PostSetupOperatorLinkRequest,
    PostSetupOperatorLinkResponse,
    PostSetupRepositoryContextConnectionTestRequest,
    PostSetupRepositoryContextConnectionTestResponse,
    GetSetupRepositoryContextConnectionStateResponse,
    GetSetupRepositoryContextPreviewResponse,
    PostSetupRepositoryContextLoadRequest,
    PostSetupRepositoryContextLoadResponse,
    SetupRepositoryContextLoadStatus,
    SetupRepositoryContextPreviewFile,
    SetupRepositoryContextTarget,
} from './types.js';

/**
 * @api.operationId: getAdminSettingsSchema
 * @api.path: GET /api/admin/settings/schema
 * @api.operationId: postAdminSettingsValidate
 * @api.path: POST /api/admin/settings/validate
 * @api.operationId: putAdminSettingsYaml
 * @api.path: PUT /api/admin/settings.yaml
 */
export type {
    AdminSettingsSchemaField,
    AdminSettingsValidationErrorCategory,
    AdminSettingsValidationError,
    AdminSettingsValidationFailureResponse,
    GetAdminSettingsSchemaResponse,
    PostAdminSettingsValidateRequest,
    PostAdminSettingsValidateResponse,
    PutAdminSettingsYamlResponse,
} from './types.js';

/**
 * @api.operationId: postIncidentReport
 * @api.path: POST /api/incidents/report
 * @api.operationId: listIncidents
 * @api.path: GET /api/incidents
 * @api.operationId: getIncident
 * @api.path: GET /api/incidents/{incidentId}
 * @api.operationId: postIncidentStatus
 * @api.path: POST /api/incidents/{incidentId}/status
 * @api.operationId: postIncidentNotes
 * @api.path: POST /api/incidents/{incidentId}/notes
 * @api.operationId: postIncidentRemediation
 * @api.path: POST /api/incidents/{incidentId}/remediation
 */
export type {
    GetAccountIncidentsResponse,
    AccountMemory,
    GetAccountMemoriesResponse,
    PostAccountMemoryRequest,
    PostAccountMemoryResponse,
    PatchAccountMemoryRequest,
    PatchAccountMemoryResponse,
    DeleteAccountMemoryResponse,
    PostAccountIncidentClaimRequest,
    PostAccountIncidentClaimResponse,
    ReporterIncidentSummary,
    IncidentAuditAction,
    IncidentAuditEvent,
    IncidentDetail,
    IncidentPointers,
    IncidentRemediation,
    IncidentRemediationState,
    IncidentStatus,
    IncidentSummary,
    GetIncidentResponse,
    GetIncidentsResponse,
    PostIncidentNotesRequest,
    PostIncidentNotesResponse,
    PostIncidentRemediationRequest,
    PostIncidentRemediationResponse,
    PostIncidentReportRequest,
    PostIncidentReportResponse,
    PostIncidentStatusRequest,
    PostIncidentStatusResponse,
} from './types.js';

/**
 * @api.operationId: postInternalRecoverableTask
 * @api.path: POST /api/internal/recoverable-tasks
 * @api.operationId: postInternalRecoverableTaskClaim
 * @api.path: POST /api/internal/recoverable-tasks/claim
 * @api.operationId: postInternalRecoverableTaskFinish
 * @api.path: POST /api/internal/recoverable-tasks/{taskId}/finish
 */
export type {
    RecoverableTask,
    RecoverableTaskKind,
    RecoverableTaskState,
    PostInternalRecoverableTaskCreateRequest,
    PostInternalRecoverableTaskCreateResponse,
    PostInternalRecoverableTaskClaimRequest,
    PostInternalRecoverableTaskClaimResponse,
    PostInternalRecoverableTaskFinishRequest,
    PostInternalRecoverableTaskFinishResponse,
} from './types.js';

// Runtime validation schemas for chat/traces contracts.
export {
    ApiErrorResponseSchema,
    PostInternalRecoverableTaskCreateRequestSchema,
    PostInternalRecoverableTaskCreateResponseSchema,
    PostInternalRecoverableTaskClaimRequestSchema,
    PostInternalRecoverableTaskClaimResponseSchema,
    PostInternalRecoverableTaskFinishRequestSchema,
    PostInternalRecoverableTaskFinishResponseSchema,
    AuthenticatedPrincipalSchema,
    GetAuthSessionResponseSchema,
    PostSetupSessionRequestSchema,
    PostSetupSessionResponseSchema,
    PostSetupOperatorLinkRequestSchema,
    PostSetupOperatorLinkResponseSchema,
    PostSetupRepositoryContextConnectionTestRequestSchema,
    PostSetupRepositoryContextConnectionTestResponseSchema,
    GetSetupRepositoryContextConnectionStateResponseSchema,
    GetSetupRepositoryContextPreviewResponseSchema,
    PostSetupRepositoryContextLoadRequestSchema,
    PostSetupRepositoryContextLoadResponseSchema,
    CitationSchema,
    ChatAttachmentSchema,
    AttachmentActivitySchema,
    GetTraceApiResponseSchema,
    GetIncidentResponseSchema,
    GetIncidentsResponseSchema,
    GetTraceResponseSchema,
    GetTraceStaleResponseSchema,
    CreatePublicResponseRequestSchema,
    CreatePublicResponseResponseSchema,
    GetPublicResponseResponseSchema,
    RevokePublicResponseRequestSchema,
    RevokePublicResponseResponseSchema,
    PostIncidentNotesRequestSchema,
    PostIncidentNotesResponseSchema,
    PostIncidentRemediationRequestSchema,
    PostIncidentRemediationResponseSchema,
    PostIncidentReportRequestSchema,
    PostIncidentReportResponseSchema,
    PostInternalImageDescriptionTaskRequestSchema,
    PostInternalImageDescriptionTaskResponseSchema,
    PostIncidentStatusRequestSchema,
    PostIncidentStatusResponseSchema,
    PostInternalNewsTaskRequestSchema,
    PostInternalNewsTaskResponseSchema,
    AdminSettingsValidationErrorSchema,
    AdminSettingsValidationFailureResponseSchema,
    GetAdminSettingsSchemaResponseSchema,
    GetAccountIncidentsResponseSchema,
    AccountMemorySchema,
    GetAccountMemoriesResponseSchema,
    PostAccountMemoryRequestSchema,
    PostAccountMemoryResponseSchema,
    PatchAccountMemoryRequestSchema,
    PatchAccountMemoryResponseSchema,
    DeleteAccountMemoryResponseSchema,
    PostAccountIncidentClaimRequestSchema,
    PostAccountIncidentClaimResponseSchema,
    ReporterIncidentSummarySchema,
    PostAdminSettingsValidateRequestSchema,
    PostAdminSettingsValidateResponseSchema,
    PutAdminSettingsYamlResponseSchema,
    PostInternalImageGenerateRequestSchema,
    PostInternalImageGenerateResponseSchema,
    PostInternalImageRequestSchema,
    PostInternalImageResponseSchema,
    InternalImageStreamEventSchema,
    PostInternalTextRequestSchema,
    PostInternalTextResponseSchema,
    PostChatRequestSchema,
    ChatAssistantIdentitySchema,
    GetChatProfilesResponseSchema,
    PostChatResponseSchema,
    PostTraceCardFromTraceRequestSchema,
    PostTraceCardFromTraceResponseSchema,
    PostTraceCardRequestSchema,
    PostTraceCardResponseSchema,
    PostTracesRequestSchema,
    PostTracesResponseSchema,
    ResponseMetadataSchema,
    ProjectContextMetadataSchema,
    RepositorySourceMetadataSchema,
    PresentationMetadataSchema,
    GetResponseVersionsApiResponseSchema,
    createSchemaResponseValidator,
} from './schemas.js';
