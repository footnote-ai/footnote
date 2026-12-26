/**
 * @description: Runs the shared chat workflow: prompt assembly, model call,
 * metadata generation, and background trace persistence.
 * @footnote-scope: core
 * @footnote-module: ChatService
 * @footnote-risk: high - Mistakes here change the canonical chat behavior used by multiple callers.
 * @footnote-ethics: high - This workflow owns the AI response and provenance metadata users rely on.
 */
import { applyPromptCaching } from './workflowEngine/promptCaching.js';
import {
    hasUnknownOllamaRuntimeInputContext,
    resolveModelInputTokenLimit,
} from './workflowEngine/modelInput.js';
import {
    realtimeWorkflowScope,
    storeRealtimeWorkflowMetadata,
} from './realtimeWorkflowScope.js';
import { randomBytes } from 'node:crypto';
import type {
    GenerationResult,
    GenerationRuntime,
    GenerationRequest,
    RuntimeMessage,
} from '@footnote/agent-runtime';
import type {
    AttachmentActivity,
    Citation,
    GitHubContextMetadata,
    ProjectContextMetadata,
    RepositorySourceMetadata,
    ContextStepRequest,
    ContextStepResult,
    ExecutionReasonCode,
    PartialResponseTemperament,
    ResponseMetadata,
    SafetyTier,
    TraceAxisScore,
    ToolExecutionContext,
    ToolInvocationRequest,
    WorkflowRecord,
    PresentationMetadata,
} from '@footnote/contracts/policy';
import type {
    ModelProfileCapabilities,
    ModelProfile,
    SupportedProvider,
} from '@footnote/contracts';
import type {
    PostChatRequest,
    PostChatResponse,
    ResponseCandidate,
} from '@footnote/contracts/web';
import {
    ProjectContextMetadataSchema,
    RepositorySourceMetadataSchema,
} from '@footnote/contracts/web';
import { ok, type Result } from 'neverthrow';
import type {
    GenerationMetadataUsage,
    ResponseMetadataGenerationInput,
    ResponseMetadataRuntimeContext,
} from './responseMetadata.js';
import {
    estimateBackendTextCost,
    recordBackendLLMUsage,
    type BackendLLMCostRecord,
} from './llmCostRecorder.js';
import { buildRepoExplainerResponseHint } from './chatGenerationHints.js';
import { resolvePersonaPresentationGuidance } from './chatProfileOverlay.js';
import type {
    PresentationConfig,
    PresentationPersona,
} from './presentation.js';
import type { ChatGenerationPlan } from './chatGenerationTypes.js';
import type { ExecutionContract } from './executionContract.js';
import {
    buildRequestTimePrompt,
    renderConversationPromptLayers,
} from './prompts/conversationPromptLayers.js';
import { buildPersonaExpressionGuidance } from './prompts/personaExpression.js';
import { resolveNoGenerationHandlingFromTermination } from './workflowProfileContract.js';
import {
    resolveWorkflowRuntimeConfig,
    type WorkflowModeEscalationRequest,
} from './workflowProfileRegistry.js';
import {
    runBoundedReviewWorkflow,
    addEvaluatorStepToWorkflowLineage,
    type ContextStepExecutorOption,
    type RunBoundedReviewWorkflowResult,
    type DiscordAttachmentReadMetadata,
    type WorkflowRunPolicy,
} from './workflowCore/reviewedChatWorkflow.js';
import { createTrustGraphContextStepExecutor } from './contextIntegrations/trustgraph/index.js';
import {
    planTerminalActionToResponse,
    type PlanContinuationOutcome,
} from './chatService/planContinuation.js';
import type {
    PlanContinuationBuilder,
    AppliedPlanState,
    PlannerStepExecutor,
    PlannerStepRequest,
    PlannerStepResult,
} from './plannerWorkflowSeams.js';
import type {
    ScopeTuple,
    TrustGraphEvidenceAdapter,
    TrustGraphEvidenceIngestionResult,
    TrustGraphOwnershipValidationPolicy,
    ScopeOwnershipValidator,
    TrustGraphTargetConfig,
} from './executionContractTrustGraph/trustGraphEvidenceTypes.js';
import type { ScopeValidationPolicy } from './executionContractTrustGraph/scopeValidator.js';
import { logger } from '../utils/logger.js';
import type { PublicResponseSourceCredential } from './traceStore.js';
import type { ModelDebugCaptureRecord } from '../storage/traces/sqliteTraceStore.js';
import {
    normalizeChatOutput,
    type ChatOutputBoundaryOptions,
} from './chatOutputBoundary.js';

const BALANCED_PERSONA_EXPRESSION_GUIDANCE =
    buildPersonaExpressionGuidance('balanced');
const PUBLICATION_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const buildBalancedPresentationPersona = (id: string): PresentationPersona => ({
    id,
    presentationGuidance: resolvePersonaPresentationGuidance(id),
    expressionStrength: 'balanced',
    expressionSource: 'persona_default',
    expressionGuidance: BALANCED_PERSONA_EXPRESSION_GUIDANCE,
});

const DEFAULT_PRESENTATION_PERSONA =
    buildBalancedPresentationPersona('footnote');

type GenerationRoutingAttribution = {
    profileId?: string;
    provider?: string;
    model?: string;
    status?: 'failed';
    reasonCode?: ExecutionReasonCode;
};

type WorkflowRoutingAttempt = {
    profileId: string;
    provider?: string;
    model?: string;
    status: string;
};

const readNonEmptySignalString = (value: unknown): string | undefined =>
    typeof value === 'string' && value.length > 0 ? value : undefined;

const parseWorkflowRoutingAttempts = (
    value: unknown
): WorkflowRoutingAttempt[] => {
    if (typeof value !== 'string' || value.trim().length === 0) {
        return [];
    }
    try {
        const parsed: unknown = JSON.parse(value);
        if (!Array.isArray(parsed)) {
            return [];
        }
        return parsed.filter((attempt): attempt is WorkflowRoutingAttempt => {
            if (attempt === null || typeof attempt !== 'object') {
                return false;
            }
            const record = attempt as Record<string, unknown>;
            return (
                typeof record.profileId === 'string' &&
                record.profileId.length > 0 &&
                typeof record.status === 'string' &&
                (record.provider === undefined ||
                    typeof record.provider === 'string') &&
                (record.model === undefined || typeof record.model === 'string')
            );
        });
    } catch {
        // Historical traces may contain malformed diagnostic signals. They
        // must not block response assembly or invent an attribution.
        return [];
    }
};

const isExecutedRoutingAttempt = (attempt: WorkflowRoutingAttempt): boolean =>
    attempt.status === 'executed' ||
    attempt.status === 'failed_transient_advanced' ||
    attempt.status === 'failed_non_transient_stopped';

/**
 * Reads effective generation attribution from canonical workflow Attempts.
 * Completed routes use the last actual attempt; exhausted routes use their
 * last failed attempt. Legacy signal JSON is parsed only for historical
 * metadata without a canonical Run id and is never part of a new Run.
 */
const getWorkflowGenerationRouting = (
    workflowLineage: WorkflowRecord | undefined
): GenerationRoutingAttribution => {
    const generationStep = workflowLineage?.steps
        .slice()
        .reverse()
        .find((step) => step.stepKind === 'generate');
    const signals =
        workflowLineage?.runId === undefined
            ? generationStep?.outcome.signals
            : undefined;
    const canonicalRoutingAttempts =
        generationStep?.attempts?.flatMap((attempt) =>
            (attempt.routingAttempts ?? []).map((routingAttempt) => ({
                ...routingAttempt,
                provider:
                    routingAttempt.actualProvider ??
                    routingAttempt.requestedProvider,
                model:
                    routingAttempt.actualModel ?? routingAttempt.requestedModel,
            }))
        ) ?? [];
    const routingAttempts =
        canonicalRoutingAttempts.length > 0 ||
        workflowLineage?.runId !== undefined
            ? canonicalRoutingAttempts
            : parseWorkflowRoutingAttempts(signals?.routingChainAttemptsJson);
    const lastExecutedAttempt = routingAttempts
        .slice()
        .reverse()
        .find(isExecutedRoutingAttempt);
    const canonicalGenerationAttempt = generationStep?.attempts?.at(-1);
    const profileId =
        lastExecutedAttempt?.profileId ??
        canonicalGenerationAttempt?.profileId ??
        readNonEmptySignalString(signals?.routedProfileId) ??
        readNonEmptySignalString(signals?.selectedProfileId);
    const provider =
        lastExecutedAttempt?.provider ??
        canonicalGenerationAttempt?.actualProvider ??
        canonicalGenerationAttempt?.requestedProvider ??
        readNonEmptySignalString(signals?.routedProvider) ??
        readNonEmptySignalString(signals?.selectedProvider);
    const model =
        lastExecutedAttempt?.model ??
        canonicalGenerationAttempt?.actualModel ??
        canonicalGenerationAttempt?.requestedModel ??
        readNonEmptySignalString(signals?.routedModel) ??
        readNonEmptySignalString(signals?.selectedModel);

    return {
        ...(profileId !== undefined && { profileId }),
        ...(provider !== undefined && { provider }),
        ...(model !== undefined && { model }),
    };
};

const getLastGenerationRoutingAttempt = (
    attempts: RoutingChainAttemptLog[]
): GenerationRoutingAttribution | undefined => {
    const attempt = attempts
        .slice()
        .reverse()
        .find(
            (candidate) =>
                candidate.status !== 'skipped_ineligible' &&
                candidate.status !== 'skipped_temporary_unavailable'
        );
    return attempt === undefined
        ? undefined
        : {
              profileId: attempt.profileId,
              ...(attempt.provider !== undefined && {
                  provider: attempt.provider,
              }),
              ...(attempt.model !== undefined && { model: attempt.model }),
              status: 'failed',
              ...(attempt.reasonCode !== undefined && {
                  reasonCode: attempt.reasonCode,
              }),
          };
};
import {
    applyModelSettings,
    resolveModelSettings,
} from './runtimeRequestControls.js';
import { runtimeConfig } from '../config.js';
import { buildToolClarificationResponse } from './tools/toolClarificationResponse.js';
import { buildWeatherToolFailureResponse } from './tools/weatherToolFailureResponse.js';
import { resolveStepRoutingChain } from './stepRoutingChains.js';
import {
    executeStepRoutingChain,
    type RoutingChainAttemptLog,
} from './stepRoutingExecutor.js';
import type { ConversationContextEnvelope } from './conversationContextService.js';
import { sanitizeReviewModuleIds } from './reviewModules.js';
import {
    fromAssessSignalsToFinalTemperament,
    hasDifferentTemperament,
} from './traceAlignmentSignals.js';
import {
    toRoutingChainResult,
    type RoutingChainFailure,
} from './routingChainResult.js';
import {
    admitGenerationResult,
    attachGenerationAttemptEvidence,
    normalizeGenerationResultEvidence,
    toGenerationRoutingAttemptSignals,
} from './generationOutputAdmission.js';

const SURFACED_NO_GENERATION_MESSAGE =
    'I could not generate a response for this request.';
const SURFACED_INCOMPLETE_GENERATION_MESSAGE =
    'I could not complete a response within the model generation budget. Please try again.';
const UNREPORTED_GENERATION_MODEL = 'generation_model_unreported';

type GenerateWithChainSuccess = {
    generationResult: GenerationResult;
    selectedProfile: ModelProfile;
    attempts: RoutingChainAttemptLog[];
};

/**
 * Returns context-step results in canonical order for downstream consumers.
 *
 * Preferred source is the multi-result field from parallel execution; when only
 * legacy single-result shape exists, normalize it to a one-item array.
 */
const getEffectiveContextStepResults = (
    workflowContextStepResults?: ContextStepResult[],
    workflowContextStepResult?: ContextStepResult
): ContextStepResult[] =>
    workflowContextStepResults ??
    (workflowContextStepResult !== undefined
        ? [workflowContextStepResult]
        : []);

const getContextStepSources = (
    contextStepResult: ContextStepResult
): Citation[] =>
    contextStepResult.outcome === 'executed' ||
    contextStepResult.outcome === 'failed'
        ? (contextStepResult.sources ?? [])
        : [];

const collectContextStepSources = (
    contextStepResults: ContextStepResult[]
): Citation[] =>
    contextStepResults.flatMap((contextStepResult) =>
        getContextStepSources(contextStepResult)
    );

type ModelInputAttachmentDisposition = NonNullable<
    RunBoundedReviewWorkflowResult['modelInputAttachmentDispositions']
>[number];
type AttachmentActivityMetadata = NonNullable<
    RunChatMessagesInput['attachmentActivityMetadata']
>[number];
type MeasuredDiscordTextAttachment = DiscordAttachmentReadMetadata;

const DISCORD_ATTACHMENT_CITATION_SLOT_PATTERN =
    /^urn:footnote:attachment:discord:([1-9]\d*)$/u;
const SAFE_MEDIA_TYPE_PATTERN =
    /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/u;

const getDiscordAttachmentSlot = (citation: Citation): number | undefined => {
    const match = DISCORD_ATTACHMENT_CITATION_SLOT_PATTERN.exec(citation.url);
    const slot = Number(match?.[1]);
    return Number.isSafeInteger(slot) && slot > 0 ? slot : undefined;
};

const getAttachmentReadFailureReason = (
    snippet: string | undefined
): AttachmentActivity['reason'] => {
    const message = snippet?.replace(/^Could not read:\s*/u, '');
    if (message === undefined) return undefined;
    if (
        message === 'Video attachments are unsupported.' ||
        message === 'This attachment format is unsupported for text reading.'
    ) {
        return 'unsupported_format';
    }
    if (message.startsWith('The text attachment exceeded the per-file limit')) {
        return 'per_file_limit';
    }
    if (
        message.startsWith('The text attachments exceeded the combined limit')
    ) {
        return 'combined_limit';
    }
    if (message === 'The text attachment could not be downloaded.') {
        return 'download_failed';
    }
    if (message === 'The attachment was not valid UTF-8 text.') {
        return 'invalid_encoding';
    }
    if (message.startsWith('This message exceeds the configured limit')) {
        return 'workflow_suppressed';
    }
    return undefined;
};

const getAttachmentActivityFromCitation = (
    citation: Citation,
    dispositionsBySlot: ReadonlyMap<
        number,
        ModelInputAttachmentDisposition['modelInputDisposition']
    >
): AttachmentActivity | undefined => {
    const slot = getDiscordAttachmentSlot(citation);
    if (slot === undefined) return undefined;

    if (citation.title === `Discord attachment ${slot} (text)`) {
        return {
            slot,
            outcome: 'text_read',
            modelInputDisposition: dispositionsBySlot.get(slot) ?? 'unknown',
        };
    }
    if (citation.title === `Discord attachment ${slot} (not read)`) {
        const reason = getAttachmentReadFailureReason(citation.snippet);
        return {
            slot,
            outcome:
                reason === 'download_failed' ? 'processing_failed' : 'not_read',
            ...(reason !== undefined && { reason }),
            modelInputDisposition: 'not_applicable',
        };
    }
    if (citation.title === `Attachment ${slot} (file)`) {
        return {
            slot,
            outcome: 'not_read',
            reason: 'workflow_suppressed',
            modelInputDisposition: 'not_applicable',
        };
    }
    if (citation.title === `Attachment ${slot} (image)`) {
        if (
            citation.snippet ===
            'Backend image-description context integration.'
        ) {
            return {
                slot,
                outcome: 'image_described',
                modelInputDisposition: 'not_applicable',
            };
        }
        if (
            citation.snippet === 'Image scanning unavailable at runtime.' ||
            citation.snippet ===
                'Image scan failed while keeping response flow non-blocking.'
        ) {
            return {
                slot,
                outcome: 'processing_failed',
                modelInputDisposition: 'not_applicable',
            };
        }
    }
    return undefined;
};

const normalizeAttachmentMediaType = (
    contentType: string | undefined
): string | undefined => {
    const mediaType = contentType?.split(';', 1)[0]?.trim().toLowerCase();
    return mediaType !== undefined &&
        mediaType.length >= 3 &&
        mediaType.length <= 127 &&
        SAFE_MEDIA_TYPE_PATTERN.test(mediaType)
        ? mediaType
        : undefined;
};

const getSafeAttachmentActivityMetadata = (
    metadata: readonly AttachmentActivityMetadata[]
): ReadonlyMap<
    number,
    Pick<AttachmentActivity, 'mediaType' | 'byteLength'>
> => {
    const metadataBySlot = new Map<
        number,
        Pick<AttachmentActivity, 'mediaType' | 'byteLength'>
    >();
    for (const attachment of metadata) {
        if (
            !Number.isSafeInteger(attachment.slot) ||
            attachment.slot < 1 ||
            attachment.slot > 10
        ) {
            continue;
        }
        const mediaType = normalizeAttachmentMediaType(attachment.contentType);
        const byteLength =
            typeof attachment.size === 'number' &&
            Number.isSafeInteger(attachment.size) &&
            attachment.size >= 0
                ? attachment.size
                : undefined;
        metadataBySlot.set(attachment.slot, {
            ...(mediaType !== undefined && { mediaType }),
            ...(byteLength !== undefined && { byteLength }),
        });
    }
    return metadataBySlot;
};

const buildDiscordAttachmentActivity = (
    citations: readonly Citation[],
    dispositions?: readonly ModelInputAttachmentDisposition[],
    attachmentMetadata?: readonly AttachmentActivityMetadata[],
    measuredTextAttachments?: readonly MeasuredDiscordTextAttachment[]
): AttachmentActivity[] => {
    const dispositionsBySlot = new Map(
        (dispositions ?? []).map(({ slot, modelInputDisposition }) => [
            slot,
            modelInputDisposition,
        ])
    );
    const metadataBySlot = getSafeAttachmentActivityMetadata(
        attachmentMetadata ?? []
    );
    const measuredByteLengthsBySlot = new Map(
        (measuredTextAttachments ?? []).map(({ slot, byteLength }) => [
            slot,
            byteLength,
        ])
    );
    const activityBySlot = new Map<number, AttachmentActivity>();
    for (const citation of citations) {
        const activity = getAttachmentActivityFromCitation(
            citation,
            dispositionsBySlot
        );
        if (activity !== undefined) {
            const metadata = metadataBySlot.get(activity.slot);
            const measuredByteLength =
                activity.outcome === 'text_read'
                    ? measuredByteLengthsBySlot.get(activity.slot)
                    : undefined;
            const byteLength =
                Number.isSafeInteger(measuredByteLength) &&
                measuredByteLength! >= 0
                    ? measuredByteLength
                    : metadata?.byteLength;
            activityBySlot.set(activity.slot, {
                ...activity,
                ...(metadata?.mediaType !== undefined && {
                    mediaType: metadata.mediaType,
                }),
                ...(byteLength !== undefined && {
                    byteLength,
                }),
            });
        }
    }
    return [...activityBySlot.values()].sort(
        (left, right) => left.slot - right.slot
    );
};

const addDiscordAttachmentActivity = (
    metadata: ResponseMetadata,
    citations: readonly Citation[],
    dispositions?: readonly ModelInputAttachmentDisposition[],
    attachmentMetadata?: readonly AttachmentActivityMetadata[],
    measuredTextAttachments?: readonly MeasuredDiscordTextAttachment[]
): ResponseMetadata => {
    const attachmentActivity = buildDiscordAttachmentActivity(
        citations,
        dispositions,
        attachmentMetadata,
        measuredTextAttachments
    );
    return attachmentActivity.length === 0
        ? metadata
        : { ...metadata, attachmentActivity };
};

/**
 * Builds the fail-open short-circuit response surface for context-step outcomes.
 *
 * The short-circuit branch can return early when a context step asks for user
 * clarification or reports a known tool failure pattern.
 *
 * This branch consumes the full context-step result list when available and
 * falls back to single-result shape when only that field is present.
 *
 * Citation rule: short-circuit responses preserve citations produced by
 * executed or failed sibling context integrations.
 *
 */
const buildContextStepShortCircuit = ({
    workflowContextStepResult,
    workflowContextStepResults,
    executionContext,
    plannerTemperament,
    toolRequest,
    model,
    defaultModel,
    conversationSnapshot,
    latestUserInput,
    workflowLineage,
    modelInputAttachmentDispositions,
    discordAttachmentReadMetadata,
    attachmentActivityMetadata,
    buildResponseMetadata,
}: {
    workflowContextStepResult: ContextStepResult | undefined;
    workflowContextStepResults?: ContextStepResult[];
    executionContext: ResponseMetadataRuntimeContext['executionContext'];
    plannerTemperament?: PartialResponseTemperament;
    toolRequest: ToolInvocationRequest | undefined;
    model: string | undefined;
    defaultModel: string;
    conversationSnapshot: string;
    latestUserInput: string | undefined;
    workflowLineage?: WorkflowRecord;
    modelInputAttachmentDispositions?: RunBoundedReviewWorkflowResult['modelInputAttachmentDispositions'];
    discordAttachmentReadMetadata?: RunBoundedReviewWorkflowResult['discordAttachmentReadMetadata'];
    attachmentActivityMetadata?: readonly AttachmentActivityMetadata[];
    buildResponseMetadata: (
        generationMetadata: ResponseMetadataGenerationInput,
        runtimeContext: ResponseMetadataRuntimeContext
    ) => ResponseMetadata;
}):
    | {
          response: PostChatResponse | undefined;
          telemetry: FinalToolExecutionTelemetry;
      }
    | undefined => {
    const effectiveContextStepResults = getEffectiveContextStepResults(
        workflowContextStepResults,
        workflowContextStepResult
    );
    if (effectiveContextStepResults.length === 0) {
        return undefined;
    }

    const buildGenerationMetadataContext = () => ({
        modelVersion: model ?? defaultModel,
        conversationSnapshot,
        plannerTemperament,
        workflow: workflowLineage,
        executionContext: {
            ...executionContext,
            generation: {
                status: 'executed',
                profileId:
                    executionContext?.generation?.profileId ??
                    'workflow_context_step',
                ...(executionContext?.generation?.originalProfileId !==
                    undefined && {
                    originalProfileId:
                        executionContext.generation.originalProfileId,
                }),
                ...(executionContext?.generation?.effectiveProfileId !==
                    undefined && {
                    effectiveProfileId:
                        executionContext.generation.effectiveProfileId,
                }),
                provider: executionContext?.generation?.provider ?? 'internal',
                model:
                    executionContext?.generation?.model ??
                    model ??
                    defaultModel,
            },
        },
    });

    const generationMetadataContext = buildGenerationMetadataContext();
    const contextStepSources = collectContextStepSources(
        effectiveContextStepResults
    );
    const buildResponseMetadataWithContextSources = (
        generationMetadata: ResponseMetadataGenerationInput,
        runtimeContext: ResponseMetadataRuntimeContext
    ): ResponseMetadata => {
        const metadata =
            contextStepSources.length === 0
                ? buildResponseMetadata(generationMetadata, runtimeContext)
                : buildResponseMetadata(
                      {
                          ...generationMetadata,
                          citations: [
                              ...(generationMetadata.citations ?? []),
                              ...contextStepSources,
                          ],
                      },
                      runtimeContext
                  );
        return addDiscordAttachmentActivity(
            metadata,
            contextStepSources,
            modelInputAttachmentDispositions,
            attachmentActivityMetadata,
            discordAttachmentReadMetadata
        );
    };

    const contextStepShortCircuitPolicies: Array<{
        policyId: 'clarification_required' | 'weather_failure_message';
        matches: (result: ContextStepResult) => boolean;
        buildResponse: (result: ContextStepResult) => PostChatResponse;
    }> = [
        {
            policyId: 'clarification_required',
            matches: (result) => result.outcome === 'needs_clarification',
            buildResponse: (result) =>
                buildToolClarificationResponse({
                    toolContext: result.executionContext,
                    metadataContext: generationMetadataContext as Parameters<
                        typeof buildToolClarificationResponse
                    >[0]['metadataContext'],
                    buildResponseMetadata:
                        buildResponseMetadataWithContextSources,
                }),
        },
        {
            policyId: 'weather_failure_message',
            matches: (result) =>
                result.executionContext.toolName === 'weather_forecast' &&
                result.outcome === 'failed',
            buildResponse: (result) =>
                buildWeatherToolFailureResponse({
                    toolContext: result.executionContext,
                    metadataContext: generationMetadataContext as Parameters<
                        typeof buildWeatherToolFailureResponse
                    >[0]['metadataContext'],
                    latestUserInput: latestUserInput ?? conversationSnapshot,
                    buildResponseMetadata:
                        buildResponseMetadataWithContextSources,
                }),
        },
    ];

    for (const matchedPolicy of contextStepShortCircuitPolicies) {
        const contextStepResult = effectiveContextStepResults.find((result) =>
            matchedPolicy.matches(result)
        );
        if (contextStepResult !== undefined) {
            const contextExecutionContext = contextStepResult.executionContext;
            return {
                response: matchedPolicy.buildResponse(contextStepResult),
                telemetry: {
                    toolName: contextExecutionContext.toolName,
                    status: contextExecutionContext.status,
                    ...(contextExecutionContext.reasonCode !== undefined && {
                        reasonCode: contextExecutionContext.reasonCode,
                    }),
                    ...(toolRequest !== undefined && {
                        eligible: toolRequest.eligible,
                    }),
                    ...(toolRequest?.reasonCode !== undefined && {
                        requestReasonCode: toolRequest.reasonCode,
                    }),
                },
            };
        }
    }

    return undefined;
};

type ExecutionContractTrustGraphRuntimeOptions = {
    adapter?: TrustGraphEvidenceAdapter;
    /**
     * Backend-owned allowlist and trusted routing descriptions. Runtime wiring
     * supplies this allowlist; test seams may omit it.
     */
    targets?: readonly TrustGraphTargetConfig[];
    /** Backend-owned fixed collection used by deployment-scoped wiring. */
    deploymentCollectionId?: string;
    budget: {
        timeoutMs: number;
        maxCalls: number;
    };
    ownershipValidationPolicy: TrustGraphOwnershipValidationPolicy;
    scopeOwnershipValidator?: ScopeOwnershipValidator;
    scopeValidationPolicy?: Partial<
        Pick<
            ScopeValidationPolicy,
            | 'requireProjectOrCollection'
            | 'allowProjectAndCollectionTogether'
            | 'ownershipValidationTimeoutMs'
        >
    >;
};

type ExecutionContractTrustGraphContext = {
    queryIntent: string;
    scopeTuple: ScopeTuple;
    targetIds: readonly string[];
};

type TrustGraphMetadataEnvelope = {
    adapterStatus: TrustGraphEvidenceIngestionResult['adapterStatus'];
    scopeValidation: TrustGraphEvidenceIngestionResult['scopeValidation'];
    terminalAuthority: TrustGraphEvidenceIngestionResult['terminalAuthority'];
    failOpenBehavior: TrustGraphEvidenceIngestionResult['failOpenBehavior'];
    verificationRequired: TrustGraphEvidenceIngestionResult['verificationRequired'];
    advisoryEvidenceItemCount: TrustGraphEvidenceIngestionResult['advisoryEvidenceItemCount'];
    droppedEvidenceCount: TrustGraphEvidenceIngestionResult['droppedEvidenceCount'];
    droppedEvidenceIds: TrustGraphEvidenceIngestionResult['droppedEvidenceIds'];
    provenanceReasonCodes: TrustGraphEvidenceIngestionResult['provenanceReasonCodes'];
    sufficiencyView: {
        coverageValue?: number;
        coverageEvaluationUnit?: TrustGraphEvidenceIngestionResult['predicateViews']['P_SUFF']['coverageEvaluationUnit'];
        conflictSignals: string[];
    };
    evidenceView: {
        sourceRefs: string[];
        provenancePathRefs: string[];
        traceRefs: string[];
    };
    provenanceJoin?: TrustGraphEvidenceIngestionResult['provenanceJoin'];
};

/**
 * Search is optional, but if it is present it needs a real query. Blank values
 * should fail open to normal generation instead of forcing retrieval tooling.
 */
const normalizeGenerationPlan = (
    generation: ChatGenerationPlan | undefined
): ChatGenerationPlan | undefined => {
    if (!generation?.search) {
        return generation;
    }

    const normalizedQuery = generation.search.query.trim();
    if (normalizedQuery.length === 0) {
        logger.warn(
            'Chat generation requested search without a usable query; continuing without retrieval.'
        );

        return {
            ...generation,
            search: undefined,
        };
    }

    return {
        ...generation,
        search: {
            ...generation.search,
            query: normalizedQuery,
        },
    };
};

const mapCoverageToTraceAxisScore = (
    coverageValue: number,
    conflictSignalsCount: number
): TraceAxisScore => {
    const normalizedPercent =
        coverageValue <= 1
            ? Math.max(0, Math.min(100, coverageValue * 100))
            : Math.max(0, Math.min(100, coverageValue));
    const baseScore =
        normalizedPercent >= 80
            ? 5
            : normalizedPercent >= 60
              ? 4
              : normalizedPercent >= 40
                ? 3
                : normalizedPercent >= 20
                  ? 2
                  : 1;

    const conflictPenalty = conflictSignalsCount > 0 ? 1 : 0;
    const clamped = Math.max(1, Math.min(5, baseScore - conflictPenalty));
    return clamped as TraceAxisScore;
};

const toAssessFinalTemperamentFromWorkflow = (
    workflow?: WorkflowRecord
):
    | {
          finalTemperament: PartialResponseTemperament;
          traceAlignment?: 'aligned' | 'misaligned';
      }
    | undefined => {
    if (!workflow) {
        return undefined;
    }

    const latestAssessStep = [...workflow.steps]
        .reverse()
        .find(
            (step) =>
                step.stepKind === 'assess' && step.outcome.status === 'executed'
        );
    const signals = latestAssessStep?.outcome.signals;
    if (!signals) {
        return undefined;
    }
    const finalTemperament = fromAssessSignalsToFinalTemperament(signals);
    if (finalTemperament === undefined) {
        return undefined;
    }

    return {
        finalTemperament,
        ...(signals.traceAlignment === 'aligned' ||
        signals.traceAlignment === 'misaligned'
            ? {
                  traceAlignment: signals.traceAlignment,
              }
            : {}),
    };
};

const toPublicProvenanceJoin = (
    provenanceJoin: TrustGraphEvidenceIngestionResult['provenanceJoin']
): TrustGraphEvidenceIngestionResult['provenanceJoin'] => {
    if (provenanceJoin === undefined) {
        return undefined;
    }

    const joinRecord =
        provenanceJoin as TrustGraphEvidenceIngestionResult['provenanceJoin'] & {
            scopeTuple?: unknown;
        };
    const { scopeTuple: _scopeTuple, ...publicJoin } = joinRecord;
    return publicJoin;
};

const toPublicScopeValidation = (
    scopeValidation: TrustGraphEvidenceIngestionResult['scopeValidation']
): TrustGraphEvidenceIngestionResult['scopeValidation'] => {
    if (!scopeValidation.ok) {
        return scopeValidation;
    }

    return {
        ok: true,
        normalizedScope: {
            userId: '[redacted]',
            ...(scopeValidation.normalizedScope.projectId !== undefined && {
                projectId: '[redacted]',
            }),
            ...(scopeValidation.normalizedScope.collectionId !== undefined && {
                collectionId: '[redacted]',
            }),
        },
    };
};

const toTrustGraphMetadataEnvelope = (
    result: TrustGraphEvidenceIngestionResult
): TrustGraphMetadataEnvelope => ({
    adapterStatus: result.adapterStatus,
    scopeValidation: toPublicScopeValidation(result.scopeValidation),
    terminalAuthority: result.terminalAuthority,
    failOpenBehavior: result.failOpenBehavior,
    verificationRequired: result.verificationRequired,
    advisoryEvidenceItemCount: result.advisoryEvidenceItemCount,
    droppedEvidenceCount: result.droppedEvidenceCount,
    droppedEvidenceIds: result.droppedEvidenceIds,
    provenanceReasonCodes: result.provenanceReasonCodes,
    sufficiencyView: {
        coverageValue: result.predicateViews.P_SUFF.coverageValue,
        coverageEvaluationUnit:
            result.predicateViews.P_SUFF.coverageEvaluationUnit,
        conflictSignals: result.predicateViews.P_SUFF.conflictSignals,
    },
    evidenceView: {
        sourceRefs: result.predicateViews.P_EVID.sourceRefs,
        provenancePathRefs: result.predicateViews.P_EVID.provenancePathRefs,
        traceRefs: result.predicateViews.P_EVID.traceRefs,
    },
    provenanceJoin: toPublicProvenanceJoin(result.provenanceJoin),
});

const OWNERSHIP_DENIAL_PREFIXES: readonly string[] = [
    'tenant_mismatch:',
    'scope_not_found:',
    'validator_error:',
    'insufficient_data:',
];

const extractOwnershipDenialReason = (
    details: string | undefined
):
    | 'tenant_mismatch'
    | 'scope_not_found'
    | 'validator_error'
    | 'insufficient_data'
    | undefined => {
    if (typeof details !== 'string') {
        return undefined;
    }

    const normalized = details.trim().toLowerCase();
    for (const prefix of OWNERSHIP_DENIAL_PREFIXES) {
        if (normalized.startsWith(prefix)) {
            return prefix.slice(0, prefix.length - 1) as
                | 'tenant_mismatch'
                | 'scope_not_found'
                | 'validator_error'
                | 'insufficient_data';
        }
    }

    return undefined;
};

const logTrustGraphRuntimeOutcome = (
    result: TrustGraphEvidenceIngestionResult,
    executionContract?: Pick<ExecutionContract, 'policyId' | 'policyVersion'>
): void => {
    const adapterInvoked =
        result.adapterStatus === 'success' ||
        result.adapterStatus === 'timeout' ||
        result.adapterStatus === 'error';
    const scopeValidation = result.scopeValidation;
    const scopeDenied = !scopeValidation.ok;
    let scopeDenialReasonCode: string | undefined;
    let scopeDenialDetails: string | undefined;
    if (!scopeValidation.ok) {
        scopeDenialReasonCode = scopeValidation.reasonCode;
        scopeDenialDetails = scopeValidation.details;
    }
    const ownershipDenialReason = scopeDenied
        ? extractOwnershipDenialReason(scopeDenialDetails)
        : undefined;
    const bypassDenied = result.provenanceReasonCodes.includes(
        'ownership_validation_explicitly_none_denied'
    );
    const timeout = result.adapterStatus === 'timeout';
    const adapterError = result.adapterStatus === 'error';

    const logPayload = {
        event: 'chat.execution_contract_trustgraph.runtime_outcome',
        adapterStatus: result.adapterStatus,
        adapterInvoked,
        adapterSkipped: !adapterInvoked && result.adapterStatus !== 'success',
        scopeDenied,
        scopeDenialReasonCode,
        ownershipDenied: ownershipDenialReason !== undefined,
        ownershipDenialReason,
        bypassDenied,
        timeout,
        adapterError,
        provenanceReasonCodes: result.provenanceReasonCodes,
        ...(executionContract !== undefined && {
            executionContractId: executionContract.policyId,
            executionContractVersion: executionContract.policyVersion,
        }),
    };

    if (scopeDenied || timeout || adapterError || bypassDenied) {
        logger.warn(logPayload);
        return;
    }

    logger.debug(logPayload);
};

const TRUSTGRAPH_CONTEXT_STEP_NAME = 'trustgraph';

/**
 * Merges caller-owned Context Step requests with backend-owned TrustGraph
 * request injection.
 *
 * TrustGraph is backend-owned: when buildTrustGraphContextStepRequest produces
 * a request, we remove any upstream `trustgraph` entries before appending the
 * backend request so backend authority wins for that integration slot.
 *
 * For all other integrations, deduplication is first-write-wins by
 * integrationName to avoid duplicate execution in the same workflow cycle.
 */
const mergeContextStepRequests = (input: {
    contextStepRequests?: ContextStepRequest[];
    trustGraphContextStepRequest?: ContextStepRequest;
}): ContextStepRequest[] => {
    const merged = [...(input.contextStepRequests ?? [])];
    if (input.trustGraphContextStepRequest !== undefined) {
        // Backend-authored TrustGraph scope must remain authoritative.
        // Remove any upstream trustgraph request before appending ours.
        for (let i = merged.length - 1; i >= 0; i -= 1) {
            if (merged[i]?.integrationName === TRUSTGRAPH_CONTEXT_STEP_NAME) {
                merged.splice(i, 1);
            }
        }
        merged.push(input.trustGraphContextStepRequest);
    }
    const seen = new Set<string>();
    const deduped: ContextStepRequest[] = [];
    for (const request of merged) {
        if (seen.has(request.integrationName)) {
            continue;
        }
        seen.add(request.integrationName);
        deduped.push(request);
    }
    return deduped;
};

/**
 * Builds the backend-owned TrustGraph Context Step request from normalized
 * execution-contract context.
 */
const buildTrustGraphContextStepRequest = (
    executionContractTrustGraph:
        ExecutionContractTrustGraphRuntimeOptions | undefined,
    executionContractTrustGraphContext:
        ExecutionContractTrustGraphContext | undefined
): ContextStepRequest | undefined => {
    if (
        executionContractTrustGraph === undefined ||
        executionContractTrustGraphContext === undefined ||
        executionContractTrustGraphContext.targetIds.length === 0
    ) {
        return undefined;
    }
    return {
        integrationName: TRUSTGRAPH_CONTEXT_STEP_NAME,
        requested: true,
        eligible: true,
        input: {
            queryIntent: executionContractTrustGraphContext.queryIntent,
            scopeTuple: executionContractTrustGraphContext.scopeTuple,
            targetIds: executionContractTrustGraphContext.targetIds,
        },
    };
};

/**
 * Reads TrustGraph ingestion output captured by Context Step execution.
 *
 * `integrationContext` is intentionally generic at workflow boundaries.
 * This helper is the single cast point that projects TrustGraph payloads into
 * typed runtime metadata handling.
 */
const pickGitHubContextMetadata = (
    contextStepResults: ContextStepResult[] | undefined
): GitHubContextMetadata | undefined => {
    const result = contextStepResults?.find(
        (step) => step.integrationContext?.kind === 'github_context'
    );
    const payload = result?.integrationContext?.payload;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload))
        return undefined;
    const metadata = (payload as { metadata?: unknown }).metadata;
    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata))
        return undefined;
    return metadata as GitHubContextMetadata;
};

/** Validates provenance for the single source file selected in this response. */
const pickGitHubSourceMetadata = (
    contextStepResults: ContextStepResult[] | undefined
): RepositorySourceMetadata | undefined => {
    const result = contextStepResults?.find(
        (step) => step.integrationContext?.kind === 'github_source'
    );
    const payload = result?.integrationContext?.payload;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload))
        return undefined;
    const metadata = (payload as { metadata?: unknown }).metadata;
    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata))
        return undefined;
    const parsed = RepositorySourceMetadataSchema.safeParse(metadata);
    return parsed.success ? parsed.data : undefined;
};

/** Validates one backend project-context metadata payload before response assembly. */
export const pickProjectContextMetadata = (
    contextStepResults: ContextStepResult[] | undefined
): ProjectContextMetadata | undefined => {
    const result = contextStepResults?.find(
        (step) => step.integrationContext?.kind === 'project_context'
    );
    const payload = result?.integrationContext?.payload;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload))
        return undefined;
    const metadata = (payload as { metadata?: unknown }).metadata;
    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata))
        return undefined;
    const parsed = ProjectContextMetadataSchema.safeParse(metadata);
    return parsed.success ? parsed.data : undefined;
};

const pickTrustGraphResultFromContextSteps = (
    contextStepResults: ContextStepResult[] | undefined
): TrustGraphEvidenceIngestionResult | undefined => {
    const trustGraphStep = contextStepResults?.find(
        (result) =>
            result.executionContext.toolName === TRUSTGRAPH_CONTEXT_STEP_NAME
    );
    const integrationContext = trustGraphStep?.integrationContext;
    if (
        integrationContext === undefined ||
        integrationContext.kind !== TRUSTGRAPH_CONTEXT_STEP_NAME
    ) {
        return undefined;
    }
    const payload = integrationContext.payload as Record<string, unknown>;
    const trustGraphResult = payload.trustGraphResult;
    if (trustGraphResult === undefined || trustGraphResult === null) {
        return undefined;
    }
    return trustGraphResult as TrustGraphEvidenceIngestionResult;
};

const hasUnresolvedSearchRecovery = (
    workflow: ResponseMetadata['workflow']
): boolean => {
    // Only a completed retrieve -> regenerate -> finalize path clears the user's current-fact caveat.
    if (workflow === undefined) return false;
    const searchAssessmentIndex = workflow.steps.findLastIndex(
        (step) =>
            step.stepKind === 'assess' &&
            step.outcome.signals?.reviewDecision === 'search'
    );
    if (searchAssessmentIndex === undefined || searchAssessmentIndex < 0) {
        return false;
    }
    const assessment = workflow.steps[searchAssessmentIndex];
    if (assessment?.outcome.signals?.searchRecoveryOutcome !== 'requested') {
        return true;
    }
    const recoveryRetrieval = workflow.steps
        .slice(searchAssessmentIndex + 1)
        .find(
            (step) =>
                step.stepKind === 'tool' &&
                step.outcome.signals?.searchRecoveryOutcome !== undefined
        );
    if (
        recoveryRetrieval?.outcome.signals?.searchRecoveryOutcome !== 'executed'
    ) {
        return true;
    }
    const recoveryRetrievalIndex = workflow.steps.indexOf(recoveryRetrieval);
    const regenerationIndex = workflow.steps.findIndex(
        (step, index) =>
            index > recoveryRetrievalIndex &&
            step.stepKind === 'generate' &&
            step.outcome.signals?.searchRecoveryOutcome === 'regenerated'
    );
    if (regenerationIndex < 0) return true;

    const finalAssessment = workflow.steps
        .slice(regenerationIndex + 1)
        .findLast((step) => step.stepKind === 'assess');
    return finalAssessment?.outcome.signals?.reviewDecision !== 'finalize';
};

/**
 * Dependencies for the shared chat workflow.
 * The HTTP handler injects these so the core logic stays transport-agnostic.
 */
export type CreateChatServiceOptions = {
    generationRuntime: GenerationRuntime;
    storeTrace: (
        metadata: ResponseMetadata,
        candidates?: readonly ResponseCandidate[],
        publicationSource?: PublicResponseSourceCredential,
        modelDebugCaptures?: readonly ModelDebugCaptureRecord[]
    ) => Promise<void>;
    buildResponseMetadata: (
        generationMetadata: ResponseMetadataGenerationInput,
        runtimeContext: ResponseMetadataRuntimeContext
    ) => ResponseMetadata;
    // Fallback model used when callers do not specify one and runtime output
    // does not report a concrete model id.
    defaultModel: string;
    // Optional provider/capability defaults from model profile resolution.
    defaultProvider?: SupportedProvider;
    defaultCapabilities?: ModelProfileCapabilities;
    recordUsage?: (record: BackendLLMCostRecord) => void;
    chatWorkflowConfig?: {
        modeId?: string;
        reviewLoopEnabled: boolean;
        maxIterations: number;
        maxDurationMs: number;
        maxRequestReviewCycles?: number;
    };
    runReviewWorkflow?: (
        input: Parameters<typeof runBoundedReviewWorkflow>[0]
    ) => Promise<RunBoundedReviewWorkflowResult>;
    executionContractTrustGraph?: ExecutionContractTrustGraphRuntimeOptions;
    presentationConfig?: PresentationConfig;
};

/**
 * Minimal input required to run the canonical chat flow.
 */
export type RunChatInput = {
    question: string;
};

/**
 * Shared message-generation input used by the Discord/backend unified path.
 */
export type RunChatMessagesInput = {
    messages: RuntimeMessage[];
    conversationSnapshot: string;
    contextEnvelope: ConversationContextEnvelope;
    /** Runtime-only attachment facts used for content-free response metadata. */
    attachmentActivityMetadata?: readonly {
        slot: number;
        contentType?: string;
        size?: number;
    }[];
    /** Backend-resolved explicit memories; model input keeps them user-level advisory data. */
    advisoryUserMemories?: readonly string[];
    signal?: AbortSignal;
    orchestrationStartedAtMs?: number;
    plannerTemperament?: PartialResponseTemperament;
    safetyTier?: SafetyTier;
    model?: string;
    provider?: SupportedProvider;
    capabilities?: ModelProfileCapabilities;
    /** Backend-derived pseudonym; raw surface identifiers are not accepted. */
    safetyIdentifier?: string;
    generation?: ChatGenerationPlan;
    executionContext?: ResponseMetadataRuntimeContext['executionContext'];
    workflowModeId?: string;
    workflowMaxReviewCycles?: number;
    workflowModeEscalationRequest?: WorkflowModeEscalationRequest;
    routingRequest?: Pick<
        PostChatRequest,
        | 'sessionId'
        | 'traceTarget'
        | 'plannerProfileId'
        | 'generateProfileId'
        | 'assessProfileId'
        | 'trigger'
    >;
    toolRequest?: ToolInvocationRequest;
    contextStepRequests?: ContextStepRequest[];
    contextStepExecutor?: ContextStepExecutorOption;
    contextStepExecutorRegistry?: Record<string, ContextStepExecutorOption>;
    plannerStepRequest?: PlannerStepRequest;
    plannerStepExecutor?: PlannerStepExecutor;
    planContinuationBuilder?: PlanContinuationBuilder;
    plannerActionOutcome?: PlanContinuationOutcome;
    latestUserInput?: string;
    executionContractTrustGraphContext?: ExecutionContractTrustGraphContext;
    ExecutionContract?: ExecutionContract;
    steerabilityControls?: ResponseMetadata['steerabilityControls'];
    /** Active backend persona source for optional presentation-only rewriting. */
    presentationPersona?: PresentationPersona;
    /** Optional surface-scoped response formatting policy. */
    outputBoundary?: ChatOutputBoundaryOptions;
};

export type FinalToolExecutionTelemetry = {
    toolName: string;
    status: ToolExecutionContext['status'];
    reasonCode?: ToolExecutionContext['reasonCode'];
    eligible?: boolean;
    requestReasonCode?: ToolInvocationRequest['reasonCode'];
};

export type RunChatMessagesResult =
    | {
          kind: 'message';
          message: string;
          metadata: ResponseMetadata;
          answerProvenanceEligible: boolean;
          publicationToken?: string;
          generationDurationMs: number;
          finalToolExecutionTelemetry?: FinalToolExecutionTelemetry;
          plannerSummary?: AppliedPlanState;
          plannerStepResult?: PlannerStepResult;
      }
    | {
          kind: 'terminal_action';
          response: Exclude<PostChatResponse, { action: 'message' }>;
          generationDurationMs: number;
      };

type RunChatMessagesLegacyResult = {
    message: string;
    metadata: ResponseMetadata;
    answerProvenanceEligible: boolean;
    generationDurationMs: number;
    finalToolExecutionTelemetry?: FinalToolExecutionTelemetry;
};

type RunChatMessagesCompatibilityInput = Omit<
    RunChatMessagesInput,
    'contextEnvelope'
> & {
    contextEnvelope?: ConversationContextEnvelope;
};

/**
 * Builds the shared chat workflow used by HTTP callers today and future
 * internal callers later. The output intentionally matches `PostChatResponse`
 * so transports do not need to reshape it.
 */
export const createChatService = ({
    generationRuntime,
    storeTrace,
    buildResponseMetadata,
    defaultModel,
    defaultProvider,
    defaultCapabilities,
    recordUsage = recordBackendLLMUsage,
    chatWorkflowConfig = runtimeConfig.chatWorkflow,
    runReviewWorkflow = runBoundedReviewWorkflow,
    executionContractTrustGraph,
    presentationConfig,
}: CreateChatServiceOptions) => {
    // The current chat path uses backend Context Integration retrieval. Keep
    // this explicit so provider-native search can be enabled independently.
    const nativeSearchRequired = false;
    const configuredPresentationProfileId =
        presentationConfig?.profileId ??
        runtimeConfig.chatWorkflow.presentation.profileId;
    const configuredPresentationProfile =
        presentationConfig?.profile ??
        runtimeConfig.modelProfiles.catalog.find(
            (profile) =>
                profile.id === configuredPresentationProfileId &&
                profile.enabled
        );
    const effectivePresentationConfig: PresentationConfig = {
        enabled:
            presentationConfig?.enabled ??
            runtimeConfig.chatWorkflow.presentation.enabled,
        profileId: configuredPresentationProfileId,
        timeoutMs:
            presentationConfig?.timeoutMs ??
            runtimeConfig.chatWorkflow.presentation.timeoutMs,
        // Trace identifiers are backend-owned. Do not accept a caller-supplied
        // key for this incident-pseudonymization boundary.
        traceHmacSecret: runtimeConfig.storage.incidentPseudonymizationSecret,
        ...(configuredPresentationProfile !== undefined && {
            profile: configuredPresentationProfile,
        }),
    };
    /**
     * Normalizes one runtime result into the metadata shape backend already
     * uses for provenance, trace storage, and cost accounting.
     */
    const buildGenerationMetadata = (
        generationResult: GenerationResult,
        generation: ChatGenerationPlan | undefined,
        requestedModel: string | undefined,
        contextStepSources?: Citation[]
    ): ResponseMetadataGenerationInput => {
        const usage: GenerationMetadataUsage | undefined =
            generationResult.usage
                ? {
                      promptTokens: generationResult.usage.promptTokens,
                      cachedInputTokens:
                          generationResult.usage.cachedInputTokens,
                      cacheWriteTokens: generationResult.usage.cacheWriteTokens,
                      cacheWrite30mTokens:
                          generationResult.usage.cacheWrite30mTokens,
                      cacheWrite12hTokens:
                          generationResult.usage.cacheWrite12hTokens,
                      completionTokens: generationResult.usage.completionTokens,
                      totalTokens: generationResult.usage.totalTokens,
                      reasoningTokens: generationResult.usage.reasoningTokens,
                  }
                : undefined;

        const generationCitations = generationResult.citations ?? [];
        const mergedCitations =
            contextStepSources !== undefined && contextStepSources.length > 0
                ? [...generationCitations, ...contextStepSources]
                : generationCitations;

        return {
            // Prefer runtime-reported model first (actual execution target),
            // then request-level choice, then startup default.
            model: generationResult.model ?? requestedModel ?? defaultModel,
            usage,
            finishReason: generationResult.finishReason,
            completion: generationResult.completion,
            reasoningEffort: generation?.reasoningEffort,
            verbosity: generation?.verbosity,
            provenance: generationResult.provenance,
            citations: mergedCitations,
        };
    };

    const estimateCostForStep = (
        result: GenerationResult,
        requestedModel: string | undefined,
        provider: string | undefined = defaultProvider
    ): ReturnType<typeof estimateBackendTextCost> => {
        const usageModel = result.model ?? requestedModel ?? defaultModel;
        return estimateBackendTextCost(
            usageModel,
            result.usage?.promptTokens,
            result.usage?.completionTokens,
            {
                ...(result.usage?.cachedInputTokens !== undefined && {
                    cachedInputTokens: result.usage.cachedInputTokens,
                }),
                ...(result.usage?.cacheWriteTokens !== undefined && {
                    cacheWriteTokens: result.usage.cacheWriteTokens,
                    cacheWrite30mTokens: result.usage.cacheWrite30mTokens,
                    cacheWrite12hTokens: result.usage.cacheWrite12hTokens,
                }),
            },
            provider
        );
    };

    const recordUsageForStep = (
        result: GenerationResult,
        requestedModel: string | undefined,
        feature: BackendLLMCostRecord['feature'] = 'chat',
        provider: string | undefined = defaultProvider
    ): {
        model: string;
        promptTokens: number;
        completionTokens: number;
        totalTokens: number;
        estimatedCost: ReturnType<typeof estimateBackendTextCost>;
    } => {
        const usageModel = result.model ?? requestedModel ?? defaultModel;
        const promptTokens = result.usage?.promptTokens ?? 0;
        const completionTokens = result.usage?.completionTokens ?? 0;
        const totalTokens =
            result.usage?.totalTokens ?? promptTokens + completionTokens;
        const estimatedCost = estimateCostForStep(
            result,
            requestedModel,
            provider
        );

        if (recordUsage) {
            try {
                recordUsage({
                    feature,
                    model: usageModel,
                    promptTokens,
                    ...(result.usage?.cachedInputTokens !== undefined && {
                        cachedInputTokens: result.usage.cachedInputTokens,
                    }),
                    ...(result.usage?.cacheWriteTokens !== undefined && {
                        cacheWriteTokens: result.usage.cacheWriteTokens,
                        cacheWrite30mTokens: result.usage.cacheWrite30mTokens,
                        cacheWrite12hTokens: result.usage.cacheWrite12hTokens,
                    }),
                    completionTokens,
                    totalTokens,
                    ...estimatedCost,
                    timestamp: Date.now(),
                });
            } catch (error) {
                // Cost telemetry should never block user responses.
                logger.warn(
                    `Chat usage recording failed: ${error instanceof Error ? error.message : String(error)}`
                );
            }
        }

        return {
            model: usageModel,
            promptTokens,
            completionTokens,
            totalTokens,
            estimatedCost,
        };
    };

    const runChatMessagesWithOutcome = async ({
        messages,
        conversationSnapshot,
        contextEnvelope,
        attachmentActivityMetadata,
        advisoryUserMemories,
        signal,
        orchestrationStartedAtMs,
        plannerTemperament,
        safetyTier,
        model,
        provider,
        capabilities,
        safetyIdentifier,
        generation,
        executionContext,
        workflowModeId,
        workflowMaxReviewCycles,
        workflowModeEscalationRequest,
        routingRequest,
        toolRequest,
        contextStepRequests,
        contextStepExecutor,
        contextStepExecutorRegistry,
        plannerStepRequest,
        plannerStepExecutor,
        planContinuationBuilder,
        latestUserInput,
        executionContractTrustGraphContext,
        ExecutionContract,
        steerabilityControls,
        presentationPersona,
        outputBoundary,
    }: RunChatMessagesInput): Promise<RunChatMessagesResult> => {
        signal?.throwIfAborted();
        if (!contextEnvelope) {
            throw new Error(
                'contextEnvelope is required for runChatMessagesWithOutcome.'
            );
        }
        const effectiveOutputBoundary: ChatOutputBoundaryOptions =
            outputBoundary ?? {
                surface: 'web',
                preserveLeadingBotLabel: false,
            };
        const toShortCircuitMessageResult = (
            response: PostChatResponse,
            finalToolExecutionTelemetry: FinalToolExecutionTelemetry
        ): RunChatMessagesResult => {
            if (response.action !== 'message' || response.metadata === null) {
                throw new Error(
                    'Tool short-circuit response must be a message with metadata.'
                );
            }

            const normalizedMessage = normalizeChatOutput(
                response.message,
                effectiveOutputBoundary
            );
            return {
                kind: 'message',
                message: normalizedMessage.content,
                metadata: response.metadata,
                answerProvenanceEligible:
                    response.answerProvenanceEligible !== false,
                generationDurationMs: Math.max(
                    0,
                    Date.now() - generationStartedAt
                ),
                finalToolExecutionTelemetry,
            };
        };
        const initializeChatExecutionPhases = () => {
            const generationStartedAt = Date.now();
            const normalizedGeneration = normalizeGenerationPlan(generation);
            // Repo-explainer mode appends one helper system hint so responses stay
            // aligned with Footnote repository-explanation expectations.
            const repoExplainerHint = normalizedGeneration
                ? buildRepoExplainerResponseHint(normalizedGeneration)
                : null;
            // Freeze one backend clock reference across planning, recovery and review.
            const messagesWithHints: RuntimeMessage[] = [
                ...messages,
                {
                    role: 'system',
                    content: buildRequestTimePrompt(
                        orchestrationStartedAtMs ?? generationStartedAt
                    ),
                },
                ...(repoExplainerHint
                    ? [{ role: 'system' as const, content: repoExplainerHint }]
                    : []),
            ];
            const generationRequest: GenerationRequest = {
                messages: messagesWithHints,
                model: model ?? defaultModel,
                ...(signal !== undefined && { signal }),
                ...((provider ?? defaultProvider) !== undefined && {
                    provider: provider ?? defaultProvider,
                }),
                ...((capabilities ?? defaultCapabilities) !== undefined && {
                    capabilities: capabilities ?? defaultCapabilities,
                }),
                ...(normalizedGeneration?.reasoningEffort !== undefined && {
                    reasoningEffort: normalizedGeneration.reasoningEffort,
                }),
                ...(normalizedGeneration?.verbosity !== undefined && {
                    verbosity: normalizedGeneration.verbosity,
                }),
                ...(safetyIdentifier !== undefined && { safetyIdentifier }),
                ...(normalizedGeneration?.search !== undefined && {
                    search: normalizedGeneration.search,
                }),
            };
            // Execution Contract governs allowed policy shape. Runtime resolution
            // here applies initial mode routing, then profile shape selection,
            // and composes workflow execution settings within that contract.
            const workflowRuntimeConfig = resolveWorkflowRuntimeConfig({
                modeId: workflowModeId ?? chatWorkflowConfig.modeId,
                reviewLoopEnabled: chatWorkflowConfig.reviewLoopEnabled,
                maxIterations: chatWorkflowConfig.maxIterations,
                maxDurationMs: chatWorkflowConfig.maxDurationMs,
                maxRequestReviewCycles:
                    chatWorkflowConfig.maxRequestReviewCycles ??
                    runtimeConfig.chatWorkflow.maxRequestReviewCycles,
                maxWorkflowStepsOverride:
                    runtimeConfig.chatWorkflow.maxWorkflowStepsOverride,
                maxToolCallsOverride:
                    runtimeConfig.chatWorkflow.maxToolCallsOverride,
                maxDeliberationCallsOverride:
                    runtimeConfig.chatWorkflow.maxDeliberationCallsOverride,
                maxSearchRecoveryCycles:
                    runtimeConfig.chatWorkflow.maxSearchRecoveryCycles,
                maxTokensTotalOverride:
                    runtimeConfig.chatWorkflow.maxTokensTotalOverride,
                maxDurationMsOverride:
                    runtimeConfig.chatWorkflow.maxDurationMsOverride,
                requestMaxReviewCycles: workflowMaxReviewCycles,
                ExecutionContract:
                    ExecutionContract !== undefined
                        ? {
                              response: ExecutionContract.response,
                              limits: ExecutionContract.limits,
                          }
                        : undefined,
                modeEscalationRequest: workflowModeEscalationRequest,
            });
            const enabledProfiles = runtimeConfig.modelProfiles.catalog.filter(
                (profile) => profile.enabled
            );
            const enabledProfilesById = new Map<string, ModelProfile>(
                enabledProfiles.map((profile) => [profile.id, profile])
            );
            const allProfilesById = new Map<string, ModelProfile>(
                runtimeConfig.modelProfiles.catalog.map((profile) => [
                    profile.id,
                    profile,
                ])
            );
            const routingCorrelationId =
                routingRequest?.trigger.messageId ?? 'none';
            const routingBaseRequest = {
                sessionId: routingRequest?.sessionId,
                traceTarget: routingRequest?.traceTarget,
            };
            const generateProfileCandidates = resolveStepRoutingChain(
                {
                    modeId: workflowRuntimeConfig.modeDecision.modeId,
                    step: 'generate',
                    request: routingBaseRequest,
                    correlationId: routingCorrelationId,
                    stepOverrideProfileId: routingRequest?.generateProfileId,
                },
                enabledProfilesById,
                allProfilesById
            );
            const assessProfileCandidates = resolveStepRoutingChain(
                {
                    modeId: workflowRuntimeConfig.modeDecision.modeId,
                    step: 'assess',
                    request: routingBaseRequest,
                    correlationId: routingCorrelationId,
                    stepOverrideProfileId: routingRequest?.assessProfileId,
                },
                enabledProfilesById,
                allProfilesById
            );
            const runGenerateWithChain = async (
                request: GenerationRequest
            ): Promise<
                Result<GenerateWithChainSuccess, RoutingChainFailure>
            > => {
                const generationAttempts: Array<{
                    profile: ModelProfile;
                    result: GenerationResult;
                }> = [];
                const generationAttemptsByIndex = new Map<
                    number,
                    GenerationResult
                >();
                const chainResult = await executeStepRoutingChain({
                    step: 'generate',
                    candidates: generateProfileCandidates,
                    enabledProfilesById,
                    requiresSearch:
                        nativeSearchRequired && request.search !== undefined,
                    runWithProfile: async (profile, attemptIndex) => {
                        request.signal?.throwIfAborted();
                        const settingsResolution = resolveModelSettings({
                            profile,
                            request,
                        });
                        const result = normalizeGenerationResultEvidence(
                            await generationRuntime.generate(
                                applyPromptCaching(
                                    {
                                        ...applyModelSettings(
                                            request,
                                            settingsResolution.applied
                                        ),
                                        model: profile.providerModel,
                                        provider: profile.provider,
                                        capabilities: profile.capabilities,
                                        providerRouting:
                                            profile.providerRouting,
                                        providerOptions:
                                            profile.providerOptions,
                                    },
                                    profile,
                                    'generation',
                                    contextEnvelope?.diagnostics.surface ??
                                        'unknown'
                                )
                            )
                        );
                        // Record every routed provider Attempt, including an
                        // inadmissible result that causes fail-open progression.
                        recordUsageForStep(
                            result,
                            request.model,
                            'chat',
                            profile.provider
                        );
                        generationAttempts.push({ profile, result });
                        generationAttemptsByIndex.set(attemptIndex, result);
                        return result;
                    },
                    retryReasonCode: (result) => {
                        const admission = admitGenerationResult(result);
                        return admission.admitted
                            ? undefined
                            : admission.reasonCode;
                    },
                });
                const routingResult = toRoutingChainResult(chainResult);
                if (routingResult.isErr()) {
                    const lastAttempt = generationAttempts.at(-1);
                    if (
                        lastAttempt !== undefined &&
                        !admitGenerationResult(lastAttempt.result).admitted
                    ) {
                        return ok({
                            generationResult: lastAttempt.result,
                            selectedProfile: lastAttempt.profile,
                            attempts: attachGenerationAttemptEvidence(
                                routingResult.error.attempts,
                                generationAttemptsByIndex
                            ),
                        });
                    }
                }
                return routingResult.map((executedResult) => ({
                    generationResult: executedResult.value,
                    selectedProfile: executedResult.selected.profile,
                    attempts: attachGenerationAttemptEvidence(
                        executedResult.attempts,
                        generationAttemptsByIndex
                    ),
                }));
            };

            return {
                generationStartedAt,
                workflowRuntimeConfig,
                workflowProfile: workflowRuntimeConfig.runtimeProfile,
                workflowExecutionEnabled:
                    workflowRuntimeConfig.workflowExecutionEnabled,
                workflowExecutionLimits:
                    workflowRuntimeConfig.workflowExecutionLimits,
                enabledProfilesById,
                generateProfileCandidates,
                assessProfileCandidates,
                runGenerateWithChain,
                initialMessagesWithHints: messagesWithHints,
                initialGenerationRequest: generationRequest,
                initialNormalizedGeneration: normalizedGeneration,
                initialPlannerTemperament: plannerTemperament,
            };
        };
        const executionPhases = initializeChatExecutionPhases();
        const generationStartedAt = executionPhases.generationStartedAt;
        const workflowProfile = executionPhases.workflowProfile;
        const workflowRuntimeConfig = executionPhases.workflowRuntimeConfig;
        const workflowExecutionEnabled =
            executionPhases.workflowExecutionEnabled ||
            realtimeWorkflowScope() !== undefined;
        const workflowExecutionLimits = executionPhases.workflowExecutionLimits;
        const enabledProfilesById = executionPhases.enabledProfilesById;
        const generateProfileCandidates =
            executionPhases.generateProfileCandidates;
        const assessProfileCandidates = executionPhases.assessProfileCandidates;
        const runGenerateWithChain = executionPhases.runGenerateWithChain;
        let effectiveMessagesWithHints =
            executionPhases.initialMessagesWithHints;
        let effectiveGenerationRequest =
            executionPhases.initialGenerationRequest;
        let effectiveNormalizedGeneration =
            executionPhases.initialNormalizedGeneration;
        let effectivePlannerTemperament =
            executionPhases.initialPlannerTemperament;

        const executeGenerationPhase = async (): Promise<
            | {
                  kind: 'result';
                  result: RunChatMessagesResult;
              }
            | {
                  kind: 'continue';
                  generationResult: GenerationResult;
                  routedGenerationSelectedProfile?: ModelProfile;
                  generationRoutingAttribution?: GenerationRoutingAttribution;
                  generationRoutingAttempts?: RoutingChainAttemptLog[];
                  workflowLineage?: WorkflowRecord;
                  workflowContextStepResult?: ContextStepResult;
                  workflowContextStepResults?: ContextStepResult[];
                  modelInputAttachmentDispositions?: RunBoundedReviewWorkflowResult['modelInputAttachmentDispositions'];
                  discordAttachmentReadMetadata?: RunBoundedReviewWorkflowResult['discordAttachmentReadMetadata'];
                  workflowPlannerSummary?: AppliedPlanState;
                  workflowPlannerStepResult?: PlannerStepResult;
                  workflowConversationSnapshot?: string;
                  presentationMetadata?: PresentationMetadata;
                  responseCandidates?: ResponseCandidate[];
                  modelDebugCaptures?: ModelDebugCaptureRecord[];
                  terminalActionResponse?: Exclude<
                      PostChatResponse,
                      { action: 'message' }
                  >;
                  fallbackAfterInternalNoGeneration: boolean;
                  generationCanBecomeAnswer: boolean;
              }
        > => {
            let generationResult: GenerationResult;
            let terminalActionResponse:
                Exclude<PostChatResponse, { action: 'message' }> | undefined;
            let routedGenerationSelectedProfile: ModelProfile | undefined;
            let generationRoutingAttribution:
                GenerationRoutingAttribution | undefined;
            let generationRoutingAttempts: RoutingChainAttemptLog[] | undefined;
            let workflowLineage: WorkflowRecord | undefined;
            let workflowContextStepResult: ContextStepResult | undefined;
            let workflowContextStepResults: ContextStepResult[] | undefined;
            let modelInputAttachmentDispositions:
                | RunBoundedReviewWorkflowResult['modelInputAttachmentDispositions']
                | undefined;
            let discordAttachmentReadMetadata:
                | RunBoundedReviewWorkflowResult['discordAttachmentReadMetadata']
                | undefined;
            let workflowPlannerSummary: AppliedPlanState | undefined;
            let workflowPlannerStepResult: PlannerStepResult | undefined;
            let workflowConversationSnapshot: string | undefined;
            let presentationMetadata: PresentationMetadata | undefined;
            let responseCandidates: ResponseCandidate[] | undefined;
            let modelDebugCaptures: ModelDebugCaptureRecord[] | undefined;
            let fallbackAfterInternalNoGeneration = false;
            let generationCanBecomeAnswer = false;

            if (workflowExecutionEnabled) {
                const workflowPolicy: WorkflowRunPolicy =
                    workflowProfile.policy;
                const sanitizedReviewModuleIds = sanitizeReviewModuleIds(
                    workflowProfile.optionalExtensions?.reviewModuleIds
                );
                // The orchestrator adds the planner-selected TrustGraph
                // request after planning. Keep this legacy direct-service
                // request only for callers that do not run the planner.
                const trustGraphContextStepRequest =
                    plannerStepExecutor === undefined
                        ? buildTrustGraphContextStepRequest(
                              executionContractTrustGraph,
                              executionContractTrustGraphContext
                          )
                        : undefined;
                const effectiveContextStepRequests = mergeContextStepRequests({
                    contextStepRequests,
                    trustGraphContextStepRequest,
                });
                // Recovery capacity is additive; it must not raise ordinary revision iterations.
                const defaultReviewCycleLimit = Math.ceil(
                    workflowExecutionLimits.maxDeliberationCalls / 2
                );
                const ordinaryReviewCycleLimit = Math.min(
                    workflowRuntimeConfig.modeDecision.behavior
                        .maxReviewCycles ?? defaultReviewCycleLimit,
                    workflowMaxReviewCycles ??
                        runtimeConfig.chatWorkflow.maxRequestReviewCycles ??
                        defaultReviewCycleLimit,
                    workflowExecutionLimits.maxReviewCycles ??
                        defaultReviewCycleLimit
                );
                const workflowResult = await runReviewWorkflow({
                    generationRuntime,
                    generationRequest: effectiveGenerationRequest,
                    messagesWithHints: effectiveMessagesWithHints,
                    generationStartedAtMs: generationStartedAt,
                    workflowConfig: {
                        workflowName: workflowProfile.workflowName,
                        maxIterations: Math.max(
                            0,
                            Math.min(
                                ordinaryReviewCycleLimit,
                                Math.ceil(
                                    Math.max(
                                        0,
                                        workflowExecutionLimits.maxWorkflowSteps -
                                            1
                                    ) / 2
                                )
                            )
                        ),
                        maxDurationMs: workflowExecutionLimits.maxDurationMs,
                        executionLimits: workflowExecutionLimits,
                        maxSearchRecoveryCycles:
                            workflowRuntimeConfig.maxSearchRecoveryCycles,
                    },
                    workflowPolicy,
                    traceTarget: routingRequest?.traceTarget,
                    traceTemperament: effectivePlannerTemperament,
                    ...(workflowProfile.optionalExtensions
                        ?.reviewDecisionPrompt !== undefined && {
                        reviewDecisionPrompt:
                            workflowProfile.optionalExtensions
                                .reviewDecisionPrompt,
                    }),
                    ...(workflowProfile.optionalExtensions
                        ?.revisionPromptPrefix !== undefined && {
                        revisionPromptPrefix:
                            workflowProfile.optionalExtensions
                                .revisionPromptPrefix,
                    }),
                    ...(sanitizedReviewModuleIds.length > 0 && {
                        reviewModuleIds: sanitizedReviewModuleIds,
                    }),
                    captureUsage: (result, requestedModel, provider) =>
                        recordUsageForStep(
                            result,
                            requestedModel,
                            'chat',
                            provider
                        ),
                    estimateCost: estimateCostForStep,
                    plannerStepRequest,
                    plannerStepExecutor,
                    planContinuationBuilder,
                    contextEnvelope,
                    advisoryUserMemories,
                    modelInputMaxTokens: resolveModelInputTokenLimit({
                        candidates: generateProfileCandidates,
                        enabledProfilesById,
                    }),
                    omitAttachmentTextForUnknownRuntimeContext:
                        hasUnknownOllamaRuntimeInputContext({
                            candidates: generateProfileCandidates,
                            enabledProfilesById,
                        }),
                    contextStepRequests:
                        effectiveContextStepRequests.length > 0
                            ? effectiveContextStepRequests
                            : undefined,
                    contextStepExecutor,
                    contextStepExecutorRegistry: {
                        ...(contextStepExecutorRegistry ?? {}),
                        [TRUSTGRAPH_CONTEXT_STEP_NAME]:
                            createTrustGraphContextStepExecutor({
                                runtimeOptions: executionContractTrustGraph,
                                onWarn: (message, meta) =>
                                    logger.warn(message, meta),
                            }),
                    },
                    openAiNativeSearchFromHintsEnabled:
                        runtimeConfig.chatWorkflow.contextIntegrations.webSearch
                            .openAiNativeSearchFromHintsEnabled,
                    stepRoutingChainSet: {
                        enabledProfilesById,
                        generateCandidates: generateProfileCandidates,
                        assessCandidates: assessProfileCandidates,
                        nativeSearchRequired,
                    },
                    presentation: {
                        config: effectivePresentationConfig,
                        persona:
                            presentationPersona ?? DEFAULT_PRESENTATION_PERSONA,
                        caution: effectivePlannerTemperament?.caution,
                        captureUsage: (result, profile, feature) =>
                            recordUsageForStep(
                                result,
                                profile.providerModel,
                                feature,
                                profile.provider
                            ),
                    },
                    personaExpressionGuidance:
                        presentationPersona?.expressionGuidance ??
                        BALANCED_PERSONA_EXPRESSION_GUIDANCE,
                });
                workflowPlannerStepResult = workflowResult.plannerStepResult;
                workflowPlannerSummary =
                    workflowResult.planContinuation?.plannerSummary;
                if (
                    workflowResult.planContinuation?.continuation ===
                    'continue_message'
                ) {
                    workflowConversationSnapshot =
                        workflowResult.planContinuation.conversationSnapshot;
                    effectiveGenerationRequest =
                        workflowResult.planContinuation.generationRequest;
                    effectivePlannerTemperament =
                        workflowResult.planContinuation.plannerTemperament ??
                        workflowResult.planContinuation.plannerSummary
                            .executionPlan.generation.temperament ??
                        effectivePlannerTemperament;
                    effectiveNormalizedGeneration =
                        workflowResult.planContinuation.plannerSummary
                            .generationForExecution;
                } else {
                    workflowConversationSnapshot = undefined;
                }
                workflowContextStepResult = workflowResult.contextStepResult;
                workflowContextStepResults = workflowResult.contextStepResults;
                modelInputAttachmentDispositions =
                    workflowResult.modelInputAttachmentDispositions;
                discordAttachmentReadMetadata =
                    workflowResult.discordAttachmentReadMetadata;
                modelDebugCaptures = workflowResult.modelDebugCaptures;
                const canonicalWorkflowLineage =
                    addEvaluatorStepToWorkflowLineage({
                        workflow: workflowResult.workflowLineage,
                        evaluator: executionContext?.evaluator,
                    });
                switch (workflowResult.outcome) {
                    case 'generated': {
                        generationResult = workflowResult.generationResult;
                        generationCanBecomeAnswer = true;
                        workflowLineage = canonicalWorkflowLineage;
                        presentationMetadata = workflowResult.presentation;
                        responseCandidates = workflowResult.responseCandidates;
                        const generatedShortCircuit =
                            buildContextStepShortCircuit({
                                workflowContextStepResult,
                                workflowContextStepResults,
                                executionContext,
                                plannerTemperament: effectivePlannerTemperament,
                                toolRequest,
                                model,
                                defaultModel,
                                conversationSnapshot:
                                    workflowConversationSnapshot ??
                                    conversationSnapshot,
                                workflowLineage: canonicalWorkflowLineage,
                                latestUserInput,
                                modelInputAttachmentDispositions,
                                discordAttachmentReadMetadata,
                                attachmentActivityMetadata,
                                buildResponseMetadata,
                            });
                        if (
                            generatedShortCircuit !== undefined &&
                            generatedShortCircuit.response !== undefined
                        ) {
                            return {
                                kind: 'result',
                                result: toShortCircuitMessageResult(
                                    generatedShortCircuit.response,
                                    generatedShortCircuit.telemetry
                                ),
                            };
                        }
                        break;
                    }
                    case 'terminal_action': {
                        workflowLineage = canonicalWorkflowLineage;
                        terminalActionResponse = planTerminalActionToResponse(
                            workflowResult.terminalAction
                        );
                        generationResult = {
                            text: '',
                            model: model ?? defaultModel,
                            provenance: 'Inferred',
                            citations: [],
                        };
                        break;
                    }
                    case 'no_generation': {
                        workflowLineage = canonicalWorkflowLineage;
                        presentationMetadata = workflowResult.presentation;
                        const noGenShortCircuit = buildContextStepShortCircuit({
                            workflowContextStepResult,
                            workflowContextStepResults,
                            executionContext,
                            plannerTemperament: effectivePlannerTemperament,
                            toolRequest,
                            model,
                            defaultModel,
                            conversationSnapshot:
                                workflowConversationSnapshot ??
                                conversationSnapshot,
                            workflowLineage: canonicalWorkflowLineage,
                            latestUserInput,
                            modelInputAttachmentDispositions,
                            discordAttachmentReadMetadata,
                            attachmentActivityMetadata,
                            buildResponseMetadata,
                        });
                        if (
                            noGenShortCircuit !== undefined &&
                            noGenShortCircuit.response !== undefined
                        ) {
                            return {
                                kind: 'result',
                                result: toShortCircuitMessageResult(
                                    noGenShortCircuit.response,
                                    noGenShortCircuit.telemetry
                                ),
                            };
                        }
                        const noGenerationResolution =
                            resolveNoGenerationHandlingFromTermination({
                                terminationReason:
                                    workflowResult.workflowLineage
                                        .terminationReason,
                                generationEnabledByPolicy:
                                    workflowPolicy.enableGeneration !== false,
                            });
                        const handling =
                            noGenerationResolution.kind === 'mapped'
                                ? noGenerationResolution.handling
                                : {
                                      // Keep the backend fail-open: an
                                      // unexpected no-generation reason must
                                      // not turn a missing candidate into an
                                      // empty transport response. The bounded
                                      // routing chain limits this to one
                                      // fallback attempt.
                                      runtimeAction:
                                          'run_fallback_generation' as const,
                                  };
                        const noGenerationReasonCode =
                            noGenerationResolution.kind === 'mapped'
                                ? noGenerationResolution.reasonCode
                                : undefined;
                        if (
                            noGenerationResolution.kind ===
                            'unsupported_termination_reason'
                        ) {
                            logger.warn(
                                'No-generation termination reason lacks a dedicated handling entry; attempting bounded fail-open generation.',
                                {
                                    workflowName: workflowProfile.workflowName,
                                    terminationReason:
                                        noGenerationResolution.terminationReason,
                                    noGenerationResolution,
                                }
                            );
                        }
                        const backendFailOpenAllowed =
                            ExecutionContract?.failOpen
                                .allowFallbackGeneration ?? true;
                        // Once the workflow has consumed its cumulative token
                        // budget, a fallback would bypass the same accounting
                        // boundary. Preserve the admitted draft/lineage even
                        // though provider-reported usage may have overrun it.
                        const tokenBudgetAlreadyExhausted =
                            workflowResult.workflowLineage.limitStop
                                ?.exhaustedLimitKey === 'maxTokensTotal' &&
                            workflowResult.workflowLineage.effectiveLimits?.some(
                                (limit) =>
                                    limit.key === 'maxTokensTotal' &&
                                    limit.stoppedRun === true
                            ) === true;
                        if (
                            handling.runtimeAction ===
                                'run_fallback_generation' &&
                            tokenBudgetAlreadyExhausted
                        ) {
                            logger.info(
                                'Skipping fallback generation after cumulative workflow token budget exhaustion.',
                                {
                                    workflowName: workflowProfile.workflowName,
                                    terminationReason:
                                        workflowResult.workflowLineage
                                            .terminationReason,
                                    reasonCode: noGenerationReasonCode,
                                }
                            );
                        }

                        if (
                            handling.runtimeAction ===
                                'run_fallback_generation' &&
                            backendFailOpenAllowed &&
                            !tokenBudgetAlreadyExhausted
                        ) {
                            try {
                                const chainGenerationResult =
                                    await runGenerateWithChain(
                                        effectiveGenerationRequest
                                    );
                                if (chainGenerationResult.isErr()) {
                                    logger.warn(
                                        'Fallback generation after internal no-generation exhausted routing chain; preserving no-generation lineage.',
                                        {
                                            workflowName:
                                                workflowProfile.workflowName,
                                            reasonCode:
                                                noGenerationReasonCode ??
                                                chainGenerationResult.error
                                                    .reasonCode,
                                            terminationReason:
                                                workflowResult.workflowLineage
                                                    .terminationReason,
                                            routingChainAttemptCount:
                                                chainGenerationResult.error
                                                    .attempts.length,
                                        }
                                    );
                                    generationResult = {
                                        text: SURFACED_NO_GENERATION_MESSAGE,
                                        provenance: 'Inferred',
                                        citations: [],
                                    };
                                    generationRoutingAttribution =
                                        getLastGenerationRoutingAttempt(
                                            chainGenerationResult.error.attempts
                                        );
                                    generationRoutingAttempts =
                                        chainGenerationResult.error.attempts;
                                } else {
                                    generationResult =
                                        chainGenerationResult.value
                                            .generationResult;
                                    generationCanBecomeAnswer = true;
                                    fallbackAfterInternalNoGeneration = true;
                                    routedGenerationSelectedProfile =
                                        chainGenerationResult.value
                                            .selectedProfile;
                                    generationRoutingAttribution = {
                                        profileId:
                                            routedGenerationSelectedProfile.id,
                                        provider:
                                            routedGenerationSelectedProfile.provider,
                                        model: routedGenerationSelectedProfile.providerModel,
                                    };
                                    generationRoutingAttempts =
                                        chainGenerationResult.value.attempts;
                                }
                            } catch (error) {
                                logger.warn(
                                    'Fallback generation after internal no-generation failed; preserving no-generation lineage.',
                                    {
                                        workflowName:
                                            workflowProfile.workflowName,
                                        reasonCode: noGenerationReasonCode,
                                        terminationReason:
                                            workflowResult.workflowLineage
                                                .terminationReason,
                                        error:
                                            error instanceof Error
                                                ? error.message
                                                : String(error),
                                    }
                                );
                                generationResult = {
                                    text: SURFACED_NO_GENERATION_MESSAGE,
                                    provenance: 'Inferred',
                                    citations: [],
                                };
                            }
                            break;
                        }
                        if (
                            handling.runtimeAction ===
                                'run_fallback_generation' &&
                            !backendFailOpenAllowed
                        ) {
                            logger.info(
                                'Execution policy disabled fallback generation after internal no-generation outcome.',
                                {
                                    workflowName: workflowProfile.workflowName,
                                    failOpenAuthority:
                                        ExecutionContract?.failOpen.authority ??
                                        'backend',
                                    reasonCode: noGenerationReasonCode,
                                    terminationReason:
                                        workflowResult.workflowLineage
                                            .terminationReason,
                                }
                            );
                        }

                        generationResult = {
                            text: SURFACED_NO_GENERATION_MESSAGE,
                            provenance: 'Inferred',
                            citations: [],
                        };
                        break;
                    }
                    default: {
                        const exhaustiveCheck: never = workflowResult;
                        throw new Error(
                            `Unsupported workflow outcome: ${JSON.stringify(exhaustiveCheck)}`
                        );
                    }
                }
            } else {
                const chainGenerationResult = await runGenerateWithChain(
                    effectiveGenerationRequest
                );
                if (chainGenerationResult.isErr()) {
                    logger.warn(
                        'Initial generation routing chain failed; surfacing no-generation response.',
                        {
                            reasonCode: chainGenerationResult.error.reasonCode,
                            routingChainAttemptCount:
                                chainGenerationResult.error.attempts.length,
                        }
                    );
                    generationResult = {
                        text: SURFACED_NO_GENERATION_MESSAGE,
                        provenance: 'Inferred',
                        citations: [],
                    };
                    generationRoutingAttribution =
                        getLastGenerationRoutingAttempt(
                            chainGenerationResult.error.attempts
                        );
                    generationRoutingAttempts =
                        chainGenerationResult.error.attempts;
                } else {
                    generationResult =
                        chainGenerationResult.value.generationResult;
                    generationCanBecomeAnswer = true;
                    routedGenerationSelectedProfile =
                        chainGenerationResult.value.selectedProfile;
                    generationRoutingAttribution = {
                        profileId: routedGenerationSelectedProfile.id,
                        provider: routedGenerationSelectedProfile.provider,
                        model: routedGenerationSelectedProfile.providerModel,
                    };
                    generationRoutingAttempts =
                        chainGenerationResult.value.attempts;
                }
            }

            return {
                kind: 'continue',
                generationResult,
                routedGenerationSelectedProfile,
                generationRoutingAttribution,
                generationRoutingAttempts,
                workflowLineage,
                workflowContextStepResult,
                workflowContextStepResults,
                modelInputAttachmentDispositions,
                discordAttachmentReadMetadata,
                workflowPlannerSummary,
                workflowPlannerStepResult,
                workflowConversationSnapshot,
                presentationMetadata,
                responseCandidates,
                modelDebugCaptures,
                terminalActionResponse,
                fallbackAfterInternalNoGeneration,
                generationCanBecomeAnswer,
            };
        };
        const generationPhase = await executeGenerationPhase();
        if (generationPhase.kind === 'result') {
            if (
                realtimeWorkflowScope() !== undefined &&
                generationPhase.result.kind === 'message'
            )
                await storeRealtimeWorkflowMetadata(
                    generationPhase.result.metadata,
                    storeTrace
                );
            return generationPhase.result;
        }
        const generationResult = normalizeGenerationResultEvidence(
            generationPhase.generationResult
        );
        const routedGenerationSelectedProfile =
            generationPhase.routedGenerationSelectedProfile;
        const generationRoutingAttribution =
            generationPhase.generationRoutingAttribution;
        const generationRoutingAttempts =
            generationPhase.generationRoutingAttempts;
        const workflowLineage = generationPhase.workflowLineage;
        const workflowContextStepResult =
            generationPhase.workflowContextStepResult;
        const workflowContextStepResults =
            generationPhase.workflowContextStepResults;
        const modelInputAttachmentDispositions =
            generationPhase.modelInputAttachmentDispositions;
        const discordAttachmentReadMetadata =
            generationPhase.discordAttachmentReadMetadata;
        const workflowPlannerSummary = generationPhase.workflowPlannerSummary;
        const workflowPlannerStepResult =
            generationPhase.workflowPlannerStepResult;
        const workflowConversationSnapshot =
            generationPhase.workflowConversationSnapshot;
        const fallbackAfterInternalNoGeneration =
            generationPhase.fallbackAfterInternalNoGeneration;
        const presentationMetadata = generationPhase.presentationMetadata;
        const responseCandidates = generationPhase.responseCandidates;
        const modelDebugCaptures = generationPhase.modelDebugCaptures;
        const terminalActionResponse = generationPhase.terminalActionResponse;

        const effectiveContextStepResults = getEffectiveContextStepResults(
            workflowContextStepResults,
            workflowContextStepResult
        );
        const trustGraphResult = pickTrustGraphResultFromContextSteps(
            effectiveContextStepResults
        );
        // Full TrustGraph cutover: advisory evidence ingestion now flows
        // exclusively through Context Step execution.
        if (trustGraphResult !== undefined) {
            logTrustGraphRuntimeOutcome(trustGraphResult, ExecutionContract);
        }

        if (ExecutionContract !== undefined) {
            logger.debug({
                event: 'chat.runtime.execution_policy',
                policyId: ExecutionContract.policyId,
                policyVersion: ExecutionContract.policyVersion,
                responseMode: ExecutionContract.response.responseMode,
                failOpenAuthority: ExecutionContract.failOpen.authority,
                failOpenFallbackGeneration:
                    ExecutionContract.failOpen.allowFallbackGeneration,
            });
        }

        // Backend authority merges all context-integration citations so callers
        // consume one canonical metadata citation surface.
        const contextStepSources =
            workflowContextStepResults !== undefined
                ? collectContextStepSources(workflowContextStepResults)
                : workflowContextStepResult !== undefined
                  ? getContextStepSources(workflowContextStepResult)
                  : undefined;
        // Keep the backend-known generation outcome separate from admission:
        // surfaced no-generation copy is non-empty, but it is not an answer.
        const generationAdmission = admitGenerationResult(generationResult);
        const answerProvenanceEligible =
            generationPhase.generationCanBecomeAnswer &&
            generationAdmission.admitted;
        const generationIncompleteBeforeOutput = !generationAdmission.admitted;
        const unresolvedSearchRecovery =
            hasUnresolvedSearchRecovery(workflowLineage);
        const deliveredMessage = generationIncompleteBeforeOutput
            ? SURFACED_INCOMPLETE_GENERATION_MESSAGE
            : unresolvedSearchRecovery
              ? `${generationResult.text}\n\nI couldn't complete the requested follow-up grounding check, so any current-fact claims that depend on it are unconfirmed.`
              : generationResult.text;
        const normalizedDeliveredMessage = normalizeChatOutput(
            deliveredMessage,
            effectiveOutputBoundary
        );
        const normalizedResponseCandidates = responseCandidates?.map(
            (candidate) => ({
                ...candidate,
                text: normalizeChatOutput(
                    candidate.text,
                    effectiveOutputBoundary
                ).content,
            })
        );
        if (normalizedDeliveredMessage.changed) {
            logger.debug('chat.output_boundary.normalized', {
                event: 'chat.output_boundary.normalized',
                surface: effectiveOutputBoundary.surface,
                removedForm: normalizedDeliveredMessage.removedForm,
            });
        }
        const generationMetadata = buildGenerationMetadata(
            generationResult,
            effectiveNormalizedGeneration,
            effectiveGenerationRequest.model,
            contextStepSources
        );
        if (
            trustGraphResult?.adapterStatus === 'success' &&
            generationMetadata.evidenceScore === undefined &&
            trustGraphResult.predicateViews.P_SUFF.coverageValue !== undefined
        ) {
            generationMetadata.evidenceScore = mapCoverageToTraceAxisScore(
                trustGraphResult.predicateViews.P_SUFF.coverageValue,
                trustGraphResult.predicateViews.P_SUFF.conflictSignals.length
            );
        }

        // Generation duration is measured at the runtime boundary only.
        // It intentionally excludes planner time and pre/post processing.
        const generationDurationMs = Date.now() - generationStartedAt;
        const totalDurationMs =
            orchestrationStartedAtMs !== undefined
                ? Math.max(0, Date.now() - orchestrationStartedAtMs)
                : undefined;
        const contextRetrievalRequested =
            effectiveContextStepResults.length > 0;
        const contextStepEvidenceUsed = effectiveContextStepResults.some(
            (contextStepResult) =>
                contextStepResult.outcome === 'executed' &&
                ((contextStepResult.evidence?.content.length ?? 0) > 0 ||
                    (contextStepResult.trustedInstructions?.length ?? 0) > 0)
        );
        const retrievalUsed =
            generationResult.retrieval?.used === true ||
            generationResult.provenance === 'Retrieved' ||
            (generationResult.citations?.length ?? 0) > 0 ||
            contextStepEvidenceUsed;
        const trustGraphEvidenceAvailable =
            trustGraphResult?.adapterStatus === 'success' &&
            (trustGraphResult.predicateViews.P_EVID.sourceRefs.length > 0 ||
                trustGraphResult.predicateViews.P_EVID.provenancePathRefs
                    .length > 0);
        const trustGraphEvidenceUsed =
            trustGraphEvidenceAvailable &&
            trustGraphResult?.provenanceJoin?.consumedByConsumers.includes(
                'P_EVID'
            ) === true;
        // Any mode escalation lineage is resolved by workflowProfileRegistry.
        // Runtime metadata here only carries the resolved decision payload.
        const hasSearchIntent =
            effectiveNormalizedGeneration?.search !== undefined ||
            (toolRequest?.toolName === 'web_search' &&
                toolRequest?.requested === true);
        const upstreamToolExecution =
            executionContext?.tool ??
            workflowContextStepResult?.executionContext ??
            workflowPlannerSummary?.toolExecutionContext;
        const effectiveToolExecutionContext:
            | NonNullable<
                  ResponseMetadataRuntimeContext['executionContext']
              >['tool']
            | undefined =
            // Respect explicit upstream tool outcomes first (for example,
            // context-step execution or orchestrator fail-open policy).
            upstreamToolExecution
                ? upstreamToolExecution
                : generationResult.toolExecution
                  ? generationResult.toolExecution
                  : hasSearchIntent
                    ? ({
                          // TODO(backend): Replace retrieval-signal inference
                          // with explicit runtime tool execution signals once
                          // they are always present for search requests.
                          // When search was requested, infer tool execution from
                          // retrieval usage signals reported by the runtime.
                          toolName: 'web_search',
                          status: retrievalUsed ? 'executed' : 'skipped',
                          ...(retrievalUsed
                              ? {}
                              : {
                                    reasonCode: 'tool_not_used',
                                }),
                      } satisfies ToolExecutionContext)
                    : undefined;

        type GenerationExecutionContext = NonNullable<
            NonNullable<
                ResponseMetadataRuntimeContext['executionContext']
            >['generation']
        >;
        const upstreamGenerationExecutionContext = executionContext?.generation;
        const workflowGenerationRouting =
            getWorkflowGenerationRouting(workflowLineage);
        const routingGenerationAttribution =
            generationRoutingAttribution ?? workflowGenerationRouting;
        const generationUpstreamAttribution =
            generationResult.upstreamAttribution ??
            upstreamGenerationExecutionContext?.upstreamAttribution;
        const isSurfacedNoGenerationResult =
            generationResult.text === SURFACED_NO_GENERATION_MESSAGE &&
            generationResult.completion === undefined &&
            generationResult.usage === undefined;
        const usageModel =
            (isSurfacedNoGenerationResult
                ? (routingGenerationAttribution.model ??
                  generationUpstreamAttribution?.resolvedModel ??
                  upstreamGenerationExecutionContext?.model)
                : (generationResult.model ??
                  generationUpstreamAttribution?.resolvedModel)) ??
            (isSurfacedNoGenerationResult
                ? UNREPORTED_GENERATION_MODEL
                : generationMetadata.model);
        const generationCompletionOverlay =
            generationResult.completion !== undefined
                ? { completion: generationResult.completion }
                : {};
        const generationFinishReasonOverlay =
            generationResult.finishReason !== undefined
                ? { finishReason: generationResult.finishReason }
                : {};
        const generationUsageOverlay =
            generationResult.usage !== undefined
                ? {
                      usage: {
                          promptTokens: generationResult.usage.promptTokens,
                          cachedInputTokens:
                              generationResult.usage.cachedInputTokens,
                          cacheWriteTokens:
                              generationResult.usage.cacheWriteTokens,
                          completionTokens:
                              generationResult.usage.completionTokens,
                          totalTokens: generationResult.usage.totalTokens,
                          reasoningTokens:
                              generationResult.usage.reasoningTokens,
                      },
                  }
                : {};
        const generationIncompleteOverlay = generationIncompleteBeforeOutput
            ? {
                  status: 'failed' as const,
                  reasonCode: generationAdmission.reasonCode,
              }
            : {};
        const generationWorkflowStep = workflowLineage?.steps
            .slice()
            .reverse()
            .find((step) => step.stepKind === 'generate');
        const generationFailureOverlay = generationIncompleteBeforeOutput
            ? generationIncompleteOverlay
            : generationRoutingAttribution?.status === 'failed'
              ? {
                    status: 'failed' as const,
                    ...(generationRoutingAttribution.reasonCode !==
                        undefined && {
                        reasonCode: generationRoutingAttribution.reasonCode,
                    }),
                }
              : generationWorkflowStep?.outcome.status === 'failed'
                ? {
                      status: 'failed' as const,
                      ...(generationWorkflowStep.reasonCode !== undefined && {
                          reasonCode: generationWorkflowStep.reasonCode,
                      }),
                  }
                : {};
        const workflowSelectedGenerationProfile =
            workflowPlannerSummary?.selectedResponseProfile;
        const workflowGenerationProfileId =
            workflowPlannerSummary?.effectiveSelectedProfileId ??
            workflowPlannerSummary?.selectedResponseProfile.id;
        const effectiveGenerationProvider =
            generationUpstreamAttribution?.inferenceProvider ??
            routingGenerationAttribution.provider ??
            routedGenerationSelectedProfile?.provider ??
            workflowSelectedGenerationProfile?.provider ??
            effectiveGenerationRequest.provider ??
            upstreamGenerationExecutionContext?.provider ??
            defaultProvider ??
            'internal';
        const effectiveGenerationProfileId =
            generationRoutingAttribution?.profileId ??
            (fallbackAfterInternalNoGeneration
                ? 'workflow_internal_fallback'
                : undefined) ??
            upstreamGenerationExecutionContext?.effectiveProfileId ??
            upstreamGenerationExecutionContext?.profileId ??
            workflowGenerationRouting.profileId ??
            workflowGenerationProfileId;
        const generationRoutingAttemptsOverlay =
            generationRoutingAttempts === undefined
                ? {}
                : {
                      routingChainAttempts: toGenerationRoutingAttemptSignals(
                          generationRoutingAttempts
                      ),
                  };
        const effectiveGenerationExecutionContext:
            GenerationExecutionContext | undefined =
            upstreamGenerationExecutionContext
                ? {
                      ...upstreamGenerationExecutionContext,
                      ...generationFailureOverlay,
                      ...generationCompletionOverlay,
                      ...generationFinishReasonOverlay,
                      ...generationUsageOverlay,
                      ...generationRoutingAttemptsOverlay,
                      ...(upstreamGenerationExecutionContext.originalProfileId !==
                          undefined && {
                          originalProfileId:
                              upstreamGenerationExecutionContext.originalProfileId,
                      }),
                      ...(effectiveGenerationProfileId !== undefined && {
                          profileId: effectiveGenerationProfileId,
                          effectiveProfileId: effectiveGenerationProfileId,
                      }),
                      provider: effectiveGenerationProvider,
                      model: usageModel,
                      ...(generationUpstreamAttribution !== undefined && {
                          upstreamAttribution: generationUpstreamAttribution,
                      }),
                      durationMs: generationDurationMs,
                  }
                : fallbackAfterInternalNoGeneration
                  ? ({
                        status: 'executed',
                        ...generationFailureOverlay,
                        ...generationCompletionOverlay,
                        ...generationFinishReasonOverlay,
                        ...generationUsageOverlay,
                        ...generationRoutingAttemptsOverlay,
                        profileId:
                            routedGenerationSelectedProfile?.id ??
                            'workflow_internal_fallback',
                        effectiveProfileId:
                            routedGenerationSelectedProfile?.id ??
                            'workflow_internal_fallback',
                        provider: effectiveGenerationProvider,
                        model: usageModel,
                        ...(generationUpstreamAttribution !== undefined && {
                            upstreamAttribution: generationUpstreamAttribution,
                        }),
                        durationMs: generationDurationMs,
                    } satisfies GenerationExecutionContext)
                  : effectiveGenerationProfileId !== undefined
                    ? ({
                          status: 'executed',
                          ...generationFailureOverlay,
                          ...generationCompletionOverlay,
                          ...generationFinishReasonOverlay,
                          ...generationUsageOverlay,
                          ...generationRoutingAttemptsOverlay,
                          profileId: effectiveGenerationProfileId,
                          ...(workflowPlannerSummary?.originalSelectedProfileId !==
                              undefined && {
                              originalProfileId:
                                  workflowPlannerSummary.originalSelectedProfileId,
                          }),
                          effectiveProfileId: effectiveGenerationProfileId,
                          provider: effectiveGenerationProvider,
                          model: usageModel,
                          ...(generationUpstreamAttribution !== undefined && {
                              upstreamAttribution:
                                  generationUpstreamAttribution,
                          }),
                          durationMs: generationDurationMs,
                      } satisfies GenerationExecutionContext)
                    : routedGenerationSelectedProfile !== undefined
                      ? ({
                            status: 'executed',
                            ...generationFailureOverlay,
                            ...generationCompletionOverlay,
                            ...generationFinishReasonOverlay,
                            ...generationUsageOverlay,
                            ...generationRoutingAttemptsOverlay,
                            profileId: routedGenerationSelectedProfile.id,
                            effectiveProfileId:
                                routedGenerationSelectedProfile.id,
                            provider: routedGenerationSelectedProfile.provider,
                            model: usageModel,
                            ...(generationUpstreamAttribution !== undefined && {
                                upstreamAttribution:
                                    generationUpstreamAttribution,
                            }),
                            durationMs: generationDurationMs,
                        } satisfies GenerationExecutionContext)
                      : undefined;
        const effectivePlannerExecutionContext =
            executionContext?.planner ??
            (workflowPlannerStepResult !== undefined
                ? {
                      status: workflowPlannerStepResult.execution.status,
                      ...(workflowPlannerStepResult.execution.reasonCode !==
                          undefined && {
                          reasonCode:
                              workflowPlannerStepResult.execution.reasonCode,
                      }),
                      purpose: workflowPlannerStepResult.execution.purpose,
                      contractType:
                          workflowPlannerStepResult.execution.contractType,
                      applyOutcome:
                          workflowPlannerSummary?.plannerApplyOutcome ??
                          'not_applied',
                      mattered:
                          workflowPlannerSummary?.plannerMattered ?? false,
                      matteredControlIds:
                          workflowPlannerSummary?.plannerMatteredControlIds ??
                          [],
                      profileId:
                          workflowPlannerStepResult.execution.profileId ??
                          'planner_profile_unreported',
                      originalProfileId:
                          workflowPlannerSummary?.originalSelectedProfileId ??
                          workflowPlannerStepResult.execution.profileId ??
                          'planner_profile_unreported',
                      effectiveProfileId:
                          workflowPlannerSummary?.effectiveSelectedProfileId ??
                          workflowPlannerStepResult.execution.profileId ??
                          'planner_profile_unreported',
                      provider:
                          workflowPlannerStepResult.execution.provider ??
                          'planner_provider_unreported',
                      model:
                          workflowPlannerStepResult.execution.model ??
                          'planner_model_unreported',
                      durationMs:
                          workflowPlannerStepResult.execution.durationMs,
                  }
                : undefined);
        const normalizedWorkflowLineage = workflowLineage;
        const assessTemperament = toAssessFinalTemperamentFromWorkflow(
            normalizedWorkflowLineage
        );
        const finalTemperamentFromAssess = assessTemperament?.finalTemperament;
        const temperamentFinalizationReasonCode =
            finalTemperamentFromAssess !== undefined &&
            hasDifferentTemperament(
                effectivePlannerTemperament,
                finalTemperamentFromAssess
            ) &&
            assessTemperament?.traceAlignment === 'misaligned'
                ? 'assess_trace_misalignment'
                : undefined;

        const githubContext = pickGitHubContextMetadata(
            workflowContextStepResults
        );
        const githubSource = pickGitHubSourceMetadata(
            workflowContextStepResults
        );
        const projectContext = pickProjectContextMetadata(
            effectiveContextStepResults
        );
        const runtimeContext: ResponseMetadataRuntimeContext = {
            modelVersion: usageModel,
            conversationSnapshot: `${workflowConversationSnapshot ?? conversationSnapshot}\n\n${normalizedDeliveredMessage.content}`,
            ...(totalDurationMs !== undefined && { totalDurationMs }),
            plannerTemperament: effectivePlannerTemperament,
            ...(finalTemperamentFromAssess !== undefined && {
                finalTemperament: finalTemperamentFromAssess,
            }),
            ...(temperamentFinalizationReasonCode !== undefined && {
                temperamentFinalizationReasonCode,
            }),
            ...(normalizedWorkflowLineage !== undefined && {
                workflow: normalizedWorkflowLineage,
            }),
            executionContext: {
                // Preserve upstream execution context and overlay runtime facts
                // (for example, generation duration + final resolved model).
                ...executionContext,
                ...(effectivePlannerExecutionContext !== undefined && {
                    planner: effectivePlannerExecutionContext,
                }),
                ...(effectiveGenerationExecutionContext !== undefined && {
                    generation: effectiveGenerationExecutionContext,
                }),
                ...(effectiveToolExecutionContext !== undefined && {
                    tool: effectiveToolExecutionContext,
                }),
            },
            ...(steerabilityControls !== undefined && { steerabilityControls }),
            ...(presentationMetadata !== undefined && {
                presentation: presentationMetadata,
            }),
            retrieval: {
                requested: hasSearchIntent || contextRetrievalRequested,
                used: retrievalUsed,
                ...(contextStepEvidenceUsed && { contextUsed: true }),
                intent: effectiveNormalizedGeneration?.search?.intent,
                contextSize: effectiveNormalizedGeneration?.search?.contextSize,
            },
            trustGraphEvidenceAvailable,
            trustGraphEvidenceUsed,
            ...(githubContext !== undefined && { githubContext }),
            ...(githubSource !== undefined && { githubSource }),
            ...(projectContext !== undefined && { projectContext }),
        };
        const finalToolExecutionTelemetry:
            FinalToolExecutionTelemetry | undefined =
            effectiveToolExecutionContext !== undefined
                ? {
                      toolName: effectiveToolExecutionContext.toolName,
                      status: effectiveToolExecutionContext.status,
                      ...(effectiveToolExecutionContext.reasonCode !==
                          undefined && {
                          reasonCode: effectiveToolExecutionContext.reasonCode,
                      }),
                      ...(toolRequest !== undefined && {
                          eligible: toolRequest.eligible,
                      }),
                      ...(toolRequest?.reasonCode !== undefined && {
                          requestReasonCode: toolRequest.reasonCode,
                      }),
                  }
                : undefined;

        // Metadata is the contract that downstream UIs and trace storage rely on.
        const responseMetadata = addDiscordAttachmentActivity(
            buildResponseMetadata(generationMetadata, runtimeContext),
            contextStepSources ?? [],
            modelInputAttachmentDispositions,
            attachmentActivityMetadata,
            discordAttachmentReadMetadata
        );
        const safetyTierRank: Record<SafetyTier, number> = {
            Low: 1,
            Medium: 2,
            High: 3,
        };
        const shouldRaiseSafetyTier =
            safetyTier &&
            (!responseMetadata.safetyTier ||
                safetyTierRank[safetyTier] >
                    safetyTierRank[responseMetadata.safetyTier]);
        // Planner may raise risk posture for this response, but we do not
        // downgrade a higher metadata risk tier that was already derived.
        const normalizedResponseMetadata: ResponseMetadata =
            shouldRaiseSafetyTier
                ? {
                      ...responseMetadata,
                      safetyTier,
                  }
                : responseMetadata;
        const metadataWithTrustGraph: ResponseMetadata =
            trustGraphResult !== undefined
                ? {
                      ...normalizedResponseMetadata,
                      trustGraph:
                          toTrustGraphMetadataEnvelope(trustGraphResult),
                  }
                : normalizedResponseMetadata;

        const publicationToken =
            terminalActionResponse === undefined &&
            answerProvenanceEligible &&
            effectiveOutputBoundary.surface === 'web'
                ? randomBytes(32).toString('base64url')
                : undefined;
        const publicationSource: PublicResponseSourceCredential | undefined =
            publicationToken === undefined
                ? undefined
                : {
                      // The web UI trims the displayed answer before adding it
                      // to the transcript; bind publication to that exact text.
                      answer: normalizedDeliveredMessage.content.trim(),
                      publicationToken,
                      expiresAt: new Date(
                          Date.now() + PUBLICATION_TOKEN_TTL_MS
                      ).toISOString(),
                  };

        // Persist the answer-bound publication capability before returning it
        // to the browser. Storage failure hides the share control but does not
        // block delivery of the answer.
        let availablePublicationToken: string | undefined;
        const voiceScope = realtimeWorkflowScope();
        if (voiceScope !== undefined) {
            await storeRealtimeWorkflowMetadata(
                metadataWithTrustGraph,
                storeTrace,
                terminalActionResponse === undefined
                    ? {
                          message: normalizedDeliveredMessage.content,
                          candidates: normalizedResponseCandidates,
                          answerProvenanceEligible,
                      }
                    : undefined
            );
        } else if (publicationSource !== undefined) {
            try {
                await storeTrace(
                    metadataWithTrustGraph,
                    normalizedResponseCandidates,
                    publicationSource,
                    modelDebugCaptures
                );
                availablePublicationToken = publicationToken;
            } catch (error) {
                logger.error(
                    `Failed to prepare response publication: ${error instanceof Error ? error.message : String(error)}`
                );
            }
        } else {
            void storeTrace(
                metadataWithTrustGraph,
                normalizedResponseCandidates,
                undefined,
                modelDebugCaptures
            ).catch((error) => {
                logger.error(
                    `Background trace storage error: ${error instanceof Error ? error.message : String(error)}`
                );
            });
        }

        if (terminalActionResponse !== undefined) {
            return {
                kind: 'terminal_action',
                response: terminalActionResponse,
                generationDurationMs,
            };
        }

        return {
            kind: 'message',
            message: normalizedDeliveredMessage.content,
            metadata: metadataWithTrustGraph,
            answerProvenanceEligible,
            ...(availablePublicationToken !== undefined && {
                publicationToken: availablePublicationToken,
            }),
            generationDurationMs,
            ...(workflowPlannerSummary !== undefined && {
                plannerSummary: workflowPlannerSummary,
            }),
            ...(workflowPlannerStepResult !== undefined && {
                plannerStepResult: workflowPlannerStepResult,
            }),
            ...(finalToolExecutionTelemetry !== undefined && {
                finalToolExecutionTelemetry,
            }),
        };
    };

    const runChatMessages = async (
        input: RunChatMessagesCompatibilityInput
    ): Promise<RunChatMessagesLegacyResult> => {
        // Compatibility seam for older internal/test callers that invoke
        // runChatMessages directly without orchestrator-owned context assembly.
        const compatibilityEnvelope: ConversationContextEnvelope =
            input.contextEnvelope ?? {
                participants: [],
                turns: [],
                diagnostics: {
                    surface: 'web',
                    totalInputMessages: 0,
                    projectedMessageCount: 0,
                    trimmedMessageCount: 0,
                    sanitizedTimestampCount: 0,
                    projectedSpeakerLabelCount: 0,
                },
            };
        const result = await runChatMessagesWithOutcome({
            ...input,
            contextEnvelope: compatibilityEnvelope,
        });
        if (
            result.kind !== 'message' ||
            result.message === undefined ||
            result.metadata === undefined
        ) {
            throw new Error(
                'runChatMessages received terminal action outcome; use runChatMessagesWithOutcome for action-aware orchestration.'
            );
        }

        return {
            message: result.message,
            metadata: result.metadata,
            answerProvenanceEligible: result.answerProvenanceEligible,
            generationDurationMs: result.generationDurationMs,
            ...(result.finalToolExecutionTelemetry !== undefined && {
                finalToolExecutionTelemetry: result.finalToolExecutionTelemetry,
            }),
        };
    };

    const runChat = async ({
        question,
    }: RunChatInput): Promise<PostChatResponse> => {
        const botProfileDisplayName = runtimeConfig.profile.displayName;
        const promptLayers = renderConversationPromptLayers('web-chat', {
            botProfileDisplayName,
        });
        const resolvedPresentationPersona = buildBalancedPresentationPersona(
            runtimeConfig.profile.id
        );
        // Keep prompt assembly here so the public web chat path stays stable.
        const messages: RuntimeMessage[] = [
            {
                role: 'system',
                content: promptLayers.systemPrompt,
                cacheable: true,
            },
            {
                role: 'system',
                content: promptLayers.personaPrompt,
                cacheable: true,
            },
            {
                role: 'system',
                content: resolvedPresentationPersona.expressionGuidance,
            },
            { role: 'user', content: question.trim() },
        ];
        const response = await runChatMessagesWithOutcome({
            messages,
            conversationSnapshot: question.trim(),
            contextEnvelope: {
                participants: [],
                turns: [],
                diagnostics: {
                    surface: 'web',
                    totalInputMessages: 1,
                    projectedMessageCount: 1,
                    trimmedMessageCount: 0,
                    sanitizedTimestampCount: 0,
                    projectedSpeakerLabelCount: 0,
                },
            },
            presentationPersona: resolvedPresentationPersona,
        });

        if (response.kind !== 'message') {
            if (response.response === undefined) {
                return {
                    action: 'ignore',
                    metadata: null,
                };
            }
            return response.response;
        }

        return {
            action: 'message',
            message: response.message,
            modality: 'text',
            metadata: response.metadata,
            answerProvenanceEligible: response.answerProvenanceEligible,
            ...(response.publicationToken !== undefined && {
                publicationToken: response.publicationToken,
            }),
        };
    };

    return {
        runChat,
        runChatMessages,
        runChatMessagesWithOutcome,
    };
};
