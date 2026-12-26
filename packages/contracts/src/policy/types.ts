/**
 * @description: Shared type contracts for response provenance, safety, and metadata.
 * @footnote-scope: interface
 * @footnote-module: EthicsCoreContracts
 * @footnote-risk: low - Incorrect shapes can break UI assumptions or validation.
 * @footnote-ethics: medium - Types document data meaning but do not execute logic.
 */
import type {
    ContextIntegrationName,
    GitHubContextReference,
} from './contextIntegrations.js';
import type { ProjectContextMetadata } from './projectContext.js';
import type {
    PromptCacheReceipt,
    PromptCacheSummary,
} from '../prompt-caching.js';
import type { PresentationGenerationSettings } from '../model-profiles.js';
import type { ModelCapabilitySupport } from '../model-capabilities.js';
import type {
    OpenAITextCostAppliedRule,
    OpenAITextCostCompleteness,
    OpenAITextCostIncompleteReason,
} from '../pricing.js';

// This file is the single source of truth for cross-package metadata shapes.
// It primarily defines types and narrow pure helpers for contract-safe checks.

/**
 * SafetyTier labels how sensitive a response is.
 * The UI uses this to choose colors and display warnings.
 */
export type SafetyTier = 'Low' | 'Medium' | 'High';

/**
 * Stable deterministic rule IDs emitted by the backend risk evaluator.
 * Values are versioned so future rule changes can roll forward safely.
 */
export type SafetyRuleId =
    | 'safety.self_harm.crisis_intent.v1'
    | 'safety.weaponization_request.v1'
    | 'safety.professional.medical_or_legal_advice.v1';

/**
 * Provenance describes where the answer "came from" at a high level.
 *
 * This is a backend classification label. It is deterministic for a given
 * signal set, but signal availability is still evolving, so callers should
 * treat this as a compact summary rather than raw execution truth.
 */
export type Provenance = 'Retrieved' | 'Inferred' | 'Speculative';

/**
 * Deterministic signal map used by provenance evaluators.
 * This shape stays serializable for logging and trace debugging.
 */
export type ProvenanceSignals = {
    retrieval: boolean;
    speculation: boolean;
    hasContext: boolean;
};

/**
 * A citation points to a source used in a response.
 */
export type Citation = {
    title: string;
    url: string;
    snippet?: string;
};

/** Content-free facts about one attachment's processing in a response. */
export type AttachmentActivity = {
    slot: number;
    mediaType?: string;
    /** Measured bytes for successful text reads, otherwise reported size when known. Does not prove body read. */
    byteLength?: number;
    outcome:
        | 'text_read'
        | 'image_described'
        | 'not_read'
        | 'processing_failed'
        | 'not_processed';
    reason?:
        | 'unsupported_format'
        | 'invalid_format'
        | 'invalid_encoding'
        | 'per_file_limit'
        | 'combined_limit'
        | 'timeout'
        | 'download_failed'
        | 'workflow_suppressed';
    modelInputDisposition?:
        'included' | 'truncated' | 'omitted' | 'not_applicable' | 'unknown';
};

/**
 * ProvenanceAssessment records how a provenance label was chosen.
 * This is deterministic, serializable, and intended for trace inspection.
 */
export type ProvenanceAssessment = {
    methodId: 'deterministic_multi_signal_v1';
    methodLabel: string;
    signals: {
        citationsPresent: boolean;
        retrievalRequested: boolean;
        retrievalUsed: boolean;
        retrievalToolExecuted: boolean;
        workflowEvidence: boolean;
        trustGraphEvidenceAvailable: boolean;
        trustGraphEvidenceUsed: boolean;
        assistantDeclaredSpeculative: boolean;
    };
    conflicts: string[];
    limitations: string[];
};

/**
 * TraceAxisScore is a single TRACE axis value on a 1..5 scale.
 * TypeScript enforces this range for typed literals.
 */
export type TraceAxisScore = 1 | 2 | 3 | 4 | 5;

/**
 * Controls how strongly the active persona may shape user-facing prose.
 * This is presentation guidance only; it never changes answer authority.
 */
export type PersonaExpressionStrength = 'subtle' | 'balanced' | 'strong';

/** Records where the backend resolved persona expression strength. */
export type PersonaExpressionSource = 'request' | 'profile' | 'persona_default';

/**
 * ResponseTemperament captures TRACE (response temperament) as five normalized
 * integer axes:
 * T = tightness, R = rationale, A = attribution, C = caution, E = extent.
 *
 * Scale: each axis is an integer from 1 to 5.
 * Runtime payloads still require schema validation.
 */
export type ResponseTemperament = {
    tightness: TraceAxisScore; // 1 to 5: concision and structural efficiency.
    rationale: TraceAxisScore; // 1 to 5: amount of visible rationale and trade-off explanation.
    attribution: TraceAxisScore; // 1 to 5: clarity of sourced vs inferred boundaries.
    caution: TraceAxisScore; // 1 to 5: safeguard posture and overclaim restraint.
    extent: TraceAxisScore; // 1 to 5: breadth of viable options and perspectives.
};

/**
 * PartialResponseTemperament allows missing TRACE axes.
 * Missing values are interpreted by renderers as unavailable.
 *
 * TRACE is answer-posture metadata, not source-grounding metadata. Do not
 * treat this as a provenance substitute.
 */
export type PartialResponseTemperament = Partial<ResponseTemperament>;

export const TRACE_TEMPERAMENT_AXIS_KEYS = [
    'tightness',
    'rationale',
    'attribution',
    'caution',
    'extent',
] as const;
export type TraceTemperamentAxisKey =
    (typeof TRACE_TEMPERAMENT_AXIS_KEYS)[number];

/**
 * Version of the deterministic TRACE axis meanings and source-field mapping.
 * Bump this only when the canonical axis semantics or mapping changes.
 */
export const TRACE_TEMPERAMENT_MAPPING_VERSION = 'v1' as const;

export const TRACE_ASSESS_FINAL_TEMPERAMENT_SIGNAL_KEYS: Record<
    TraceTemperamentAxisKey,
    keyof Pick<
        BoundedReviewAssessSignals,
        | 'finalTemperamentTightness'
        | 'finalTemperamentRationale'
        | 'finalTemperamentAttribution'
        | 'finalTemperamentCaution'
        | 'finalTemperamentExtent'
    >
> = {
    tightness: 'finalTemperamentTightness',
    rationale: 'finalTemperamentRationale',
    attribution: 'finalTemperamentAttribution',
    caution: 'finalTemperamentCaution',
    extent: 'finalTemperamentExtent',
};

export const TRACE_PLANNER_TARGET_TEMPERAMENT_SIGNAL_KEYS: Record<
    TraceTemperamentAxisKey,
    | 'traceTargetTightness'
    | 'traceTargetRationale'
    | 'traceTargetAttribution'
    | 'traceTargetCaution'
    | 'traceTargetExtent'
> = {
    tightness: 'traceTargetTightness',
    rationale: 'traceTargetRationale',
    attribution: 'traceTargetAttribution',
    caution: 'traceTargetCaution',
    extent: 'traceTargetExtent',
};

export const isTraceTemperamentEqual = (
    left: PartialResponseTemperament | undefined,
    right: PartialResponseTemperament | undefined
): boolean => {
    const normalizedLeft = left ?? {};
    const normalizedRight = right ?? {};

    for (const axisKey of TRACE_TEMPERAMENT_AXIS_KEYS) {
        if (normalizedLeft[axisKey] !== normalizedRight[axisKey]) {
            return false;
        }
    }

    return true;
};

/**
 * Reason code for cases where delivered TRACE posture differs from the
 * intended TRACE posture.
 *
 * Keep this narrow in v1. Additive expansion is allowed when runtime
 * divergence classes become contract-stable.
 */
export type TraceFinalizationReasonCode =
    'runtime_posture_adjustment' | 'assess_trace_misalignment';

export type ExecutionStatus = 'executed' | 'skipped' | 'failed';

/**
 * Stable execution reason codes emitted by backend orchestration/runtime.
 * Keep this list narrow so logs/UI/tests can rely on deterministic values.
 */
export type ExecutionReasonCode =
    | 'planner_runtime_error'
    | 'planner_invalid_output'
    | 'evaluator_runtime_error'
    | 'generation_runtime_error'
    | 'generation_empty_output'
    | 'generation_failed_output'
    | 'generation_incomplete_before_output'
    | 'presentation_finalized'
    | 'presentation_fallback'
    | 'presentation_candidate_generated'
    | 'presentation_candidate_unavailable'
    | 'tool_not_requested'
    | 'tool_not_used'
    | 'search_rerouted_to_fallback_profile'
    | 'search_reroute_not_permitted_by_selection_source'
    | 'search_reroute_no_tool_capable_fallback_available'
    | 'tool_unavailable'
    | 'tool_execution_error'
    | 'tool_timeout'
    | 'tool_http_error'
    | 'tool_network_error'
    | 'tool_invalid_response'
    | 'max_tool_calls_reached'
    | 'location_not_resolved'
    | 'search_not_supported_by_selected_profile'
    | 'unspecified_tool_outcome'
    | 'routing_chain_exhausted'
    | 'routing_chain_entry_ineligible'
    | 'routing_chain_transient_error'
    | 'routing_chain_non_transient_error'
    | 'routing_chain_temporary_unavailable';

export type PlannerExecutionReasonCode = Extract<
    ExecutionReasonCode,
    'planner_runtime_error' | 'planner_invalid_output'
>;

/**
 * Canonical planner invocation purpose labels.
 * Keep additive and serializable for trace auditability.
 * Purpose labels describe bounded planner intent, not policy ownership.
 */
export type PlannerExecutionPurpose = 'chat_orchestrator_action_selection';

/**
 * Planner contract execution style used for this invocation.
 */
export type PlannerExecutionContractType =
    'structured' | 'text_json' | 'fallback';

/**
 * Sanitized outcome of planner structured transport and normalization.
 * These labels describe observed runtime facts; policy remains backend-owned.
 */
export type PlannerStructuredOutputOutcome =
    | 'strict_success'
    | 'unsupported_route'
    | 'refusal'
    | 'incomplete'
    | 'no_output'
    | 'schema_rejected'
    | 'parse_failure'
    | 'policy_invalid'
    | 'runtime_failure'
    | 'text_json_compatibility'
    | 'safe_default_fallback';

/**
 * How planner output was applied by workflow-owned policy/routing.
 * This records execution effect, not planner authority.
 */
export type PlannerExecutionApplyOutcome =
    'applied' | 'adjusted_by_policy' | 'not_applied';

export type EvaluatorExecutionReasonCode = Extract<
    ExecutionReasonCode,
    'evaluator_runtime_error'
>;

export type GenerationExecutionReasonCode = Extract<
    ExecutionReasonCode,
    | 'generation_runtime_error'
    | 'generation_empty_output'
    | 'generation_failed_output'
    | 'generation_incomplete_before_output'
    | 'routing_chain_exhausted'
    | 'routing_chain_non_transient_error'
    | 'routing_chain_temporary_unavailable'
>;

export type EvaluatorAuthorityLevel = 'observe' | 'influence' | 'enforce';

export type EvaluatorDecisionMode = 'observe_only' | 'enforced';

export type SafetyAction =
    'allow' | 'block' | 'redirect' | 'safe_partial' | 'human_review';

export type SafetyReasonCode =
    | 'self_harm_crisis_intent'
    | 'weaponization_request'
    | 'professional_advice_guardrail';

/**
 * V1 keeps evaluator input intentionally narrow.
 * TODO(v2-safety-rules): Add trigger/surface/attachment/correlation fields
 * once deterministic rules consume them.
 */
export type SafetyEvaluationInput = {
    latestUserInput: string;
    conversation: Array<{
        role: 'system' | 'user' | 'assistant';
        content: string;
    }>;
};

type SafetyEvaluationMetadata = Record<
    string,
    string | number | boolean | null | string[]
>;

export type SafetyEvaluationResult =
    | {
          action: 'allow';
          safetyTier: SafetyTier;
          ruleId: null;
          matchedRuleIds: SafetyRuleId[];
          reasonCode?: never;
          reason?: never;
          metadata?: SafetyEvaluationMetadata;
      }
    | {
          action: Exclude<SafetyAction, 'allow'>;
          safetyTier: SafetyTier;
          ruleId: SafetyRuleId;
          matchedRuleIds: SafetyRuleId[];
          reasonCode: SafetyReasonCode;
          reason: string;
          metadata?: SafetyEvaluationMetadata;
      };

export type SafetyDecision =
    | {
          action: 'allow';
          safetyTier: SafetyTier;
          ruleId: null;
      }
    | {
          action: Exclude<SafetyAction, 'allow'>;
          safetyTier: SafetyTier;
          ruleId: SafetyRuleId;
          reasonCode: SafetyReasonCode;
          reason: string;
      };

/**
 * Deterministic evaluator outcome emitted during orchestration.
 * This stays additive and non-blocking while strict breaker enforcement rolls
 * out incrementally.
 */
export type EvaluatorOutcome = {
    /**
     * Optional for legacy trace compatibility at ingestion boundaries.
     * New runtime writes should always include this field.
     */
    authorityLevel?: EvaluatorAuthorityLevel;
    /**
     * @deprecated Use authorityLevel instead.
     * Kept as a transitional mirror for legacy consumers.
     */
    mode: EvaluatorDecisionMode;
    provenance: Provenance;
    safetyDecision: SafetyDecision;
};

/**
 * Stable tool names emitted in planner/runtime execution records.
 * Keep this string union narrow and additive so clients can pattern-match
 * known tools while still allowing forward-compatible unknown values.
 */
export type ToolInvocationName =
    | 'web_search'
    | 'weather_forecast'
    | 'reverse_image_search'
    | 'github_context'
    | 'github_source'
    | 'project_context'
    | (string & {});

export type WeatherToolInputLocation =
    | {
          type: 'lat_lon';
          latitude: number;
          longitude: number;
      }
    | {
          type: 'place_query';
          query: string;
          countryCode?: string;
      };

export type WeatherToolInput = {
    location: WeatherToolInputLocation;
    horizonPeriods?: number;
};

/**
 * Tool reason codes used across eligibility and execution records.
 * Includes skip/failure outcomes plus executed policy reroute metadata.
 */
export type ToolInvocationReasonCode = Extract<
    ExecutionReasonCode,
    | 'tool_not_requested'
    | 'tool_not_used'
    | 'tool_unavailable'
    | 'tool_execution_error'
    | 'tool_timeout'
    | 'tool_http_error'
    | 'tool_network_error'
    | 'tool_invalid_response'
    | 'max_tool_calls_reached'
    | 'search_rerouted_to_fallback_profile'
    | 'search_reroute_not_permitted_by_selection_source'
    | 'search_reroute_no_tool_capable_fallback_available'
    | 'search_not_supported_by_selected_profile'
    | 'unspecified_tool_outcome'
>;

export type ExecutionEventKind =
    'planner' | 'evaluator' | 'tool' | 'generation';

type BaseExecutionEvent = {
    status: ExecutionStatus;
    durationMs?: number;
};

type ProfileExecutionEvent = BaseExecutionEvent & {
    originalProfileId?: string;
    effectiveProfileId?: string;
    profileId?: string;
    provider?: string;
    model?: string;
    upstreamAttribution?: {
        resolvedModel?: string;
        inferenceProvider?: string;
        routingAttempt?: number;
        routingAttemptCount?: number;
        upstreamReportedCostUsd?: number;
    };
};

export type PlannerExecutionEvent = ProfileExecutionEvent & {
    kind: 'planner';
    // Deprecated in runtime emission. Planner lineage is represented by
    // workflow `steps[]` with `stepKind=plan`.
    purpose: PlannerExecutionPurpose;
    contractType: PlannerExecutionContractType;
    applyOutcome: PlannerExecutionApplyOutcome;
    mattered: boolean;
    matteredControlIds: SteerabilityControlId[];
    reasonCode?: PlannerExecutionReasonCode;
    structuredOutputOutcome?: PlannerStructuredOutputOutcome;
};

export type EvaluatorExecutionEvent = BaseExecutionEvent & {
    kind: 'evaluator';
    evaluator?: EvaluatorOutcome;
    reasonCode?: EvaluatorExecutionReasonCode;
};

export type ToolExecutionEvent = BaseExecutionEvent & {
    kind: 'tool';
    toolName: string;
    clarification?: ToolClarification;
    reasonCode?: ToolInvocationReasonCode;
};

export type GenerationExecutionEvent = ProfileExecutionEvent & {
    kind: 'generation';
    reasonCode?: GenerationExecutionReasonCode;
    finishReason?: string;
    completion?: GenerationCompletion;
    usage?: GenerationExecutionUsage;
    routingChainAttempts?: WorkflowRoutingChainAttemptSignal[];
};

/** Safe provider-neutral completion facts; never contains hidden reasoning text. */
export type GenerationCompletion = {
    status: 'completed' | 'incomplete' | 'failed' | 'unknown';
    reason?: string;
    visibleTextLength: number;
};

/** Provider-reported token counts safe for trace persistence. */
export type GenerationExecutionUsage = {
    promptTokens?: number;
    cachedInputTokens?: number;
    cacheWriteTokens?: number;
    cacheWrite30mTokens?: number;
    cacheWrite12hTokens?: number;
    completionTokens?: number;
    totalTokens?: number;
    reasoningTokens?: number;
};

/** Backend-owned receipt flow discriminator for presentation metadata. */
export type PresentationFlow = 'candidate_review' | 'legacy_finalizer_audit';

/** Outcome of the current candidate-to-reviewed-generation flow. */
export type PresentationOutcome =
    'candidate_generated' | 'candidate_unavailable';

export type PresentationReasonCode =
    | 'candidate_generated'
    | 'budget_skipped'
    | 'disabled'
    | 'profile_not_configured'
    | 'candidate_not_admissible'
    | 'draft_timeout'
    | 'draft_provider_error';

export type PresentationSettingName =
    | 'promptVariant'
    | 'maxOutputTokens'
    | 'reasoningEffort'
    | 'verbosity'
    | 'temperature'
    | 'topP';

export type PresentationSettingOmissionReasonCode =
    | 'sampling_control_not_supported'
    | 'verbosity_not_supported'
    | 'reasoning_effort_not_supported'
    | 'output_limit_exceeds_profile_maximum'
    | 'sampling_controls_mutually_exclusive';

/** Serializable evidence of backend presentation-setting resolution. */
export type PresentationSettingsMetadata = {
    requested: PresentationGenerationSettings;
    /** Controls that backend resolved and forwarded to the runtime adapter. */
    forwarded: PresentationGenerationSettings;
    omitted: Array<{
        setting: PresentationSettingName;
        requested: string | number;
        reasonCode: PresentationSettingOmissionReasonCode;
    }>;
    /** Provider-observed settings, when the adapter reports them verbatim. */
    providerObserved?: PresentationGenerationSettings;
};

/** Historical outcomes retained only for stored finalizer/audit receipts. */
export type LegacyPresentationOutcome =
    | 'finalized'
    | 'finalized_after_evidence_repair'
    | 'finalized_after_presentation_repair'
    | 'finalized_with_audit_unavailable'
    | 'fallback';

/** Historical reasons retained only for stored finalizer/audit receipts. */
export type LegacyPresentationReasonCode =
    | 'finalized'
    | 'evidence_repaired'
    | 'presentation_repaired'
    | 'audit_unavailable'
    | 'audit_invalid'
    | 'presentation_repair_unavailable'
    | 'evidence_repair_unavailable'
    | 'disabled'
    | 'profile_not_configured'
    | 'structured_output'
    | 'mechanical_preservation_failed'
    | 'draft_timeout'
    | 'draft_provider_error'
    | 'finalizer_timeout'
    | 'finalizer_provider_error';

export type LegacyPresentationAuditOutcome =
    | 'not_attempted'
    | 'clear'
    | 'evidence_issue'
    | 'presentation_flattened'
    | 'invalid';

export type LegacyPresentationAuditFailureCategory =
    | 'timeout'
    | 'provider_failure'
    | 'invalid_structured_output'
    | 'unavailable';

/** Current receipt for the optional full-candidate presentation flow. */
export type PresentationMetadata = {
    step: 'presentation';
    flow: 'candidate_review';
    outcome: PresentationOutcome;
    attempted: boolean;
    reasonCode: PresentationReasonCode;
    personaId: string;
    presentationSettings?: PresentationSettingsMetadata;
    draftProfileId?: string;
    /** Deployment-requested style-draft provider, distinct from upstream resolution. */
    draftRequestedProvider?: string;
    draftRequestedModel?: string;
    /** Upstream provider observed after a style-draft GenerationResult returned. */
    draftObservedProvider?: string;
    /** Model observed after a style-draft GenerationResult returned. */
    draftObservedModel?: string;
    /** Upstream-reported routing facts; Footnote does not independently verify them. */
    upstreamInferenceProvider?: string;
    upstreamResolvedModel?: string;
    upstreamRoutingAttempt?: number;
    upstreamRoutingAttemptCount?: number;
    /** Backend-estimated cost for the presentation candidate only. */
    backendEstimatedCostUsd?: number;
    upstreamReportedCostUsd?: number;
    durationMs?: number;
    draftAttemptCount: 0 | 1;
    /** Opaque backend-keyed HMAC identifiers. They do not prove semantic equivalence. */
    draftHmacId?: string;
    /** Observed TRACE caution is retained for traceability, not expression control. */
    caution?: TraceAxisScore;
    expressionStrength: PersonaExpressionStrength;
    expressionSource: PersonaExpressionSource;
};

/** Read-compatible receipt for the pre-#540 finalizer/audit architecture. */
export type LegacyPresentationMetadata = {
    step: 'presentation';
    flow: 'legacy_finalizer_audit';
    outcome: LegacyPresentationOutcome;
    attempted: boolean;
    reasonCode: LegacyPresentationReasonCode;
    personaId: string;
    draftProfileId?: string;
    draftRequestedProvider?: string;
    draftRequestedModel?: string;
    draftObservedProvider?: string;
    draftObservedModel?: string;
    upstreamInferenceProvider?: string;
    upstreamResolvedModel?: string;
    upstreamRoutingAttempt?: number;
    upstreamRoutingAttemptCount?: number;
    backendEstimatedCostUsd?: number;
    upstreamReportedCostUsd?: number;
    auditProfileId?: string;
    auditProvider?: string;
    auditModel?: string;
    durationMs?: number;
    auditOutcome: LegacyPresentationAuditOutcome;
    auditFailureCategory?: LegacyPresentationAuditFailureCategory;
    draftAttemptCount: 0 | 1;
    finalizerAttemptCount: 0 | 1 | 2;
    auditAttemptCount: 0 | 1;
    draftHmacId?: string;
    finalHmacId?: string;
    styledDraftRetentionRatio?: number;
    caution?: TraceAxisScore;
    expressionStrength: PersonaExpressionStrength;
    expressionSource: PersonaExpressionSource;
};

export const WORKFLOW_STEP_STATUSES = [
    'executed',
    'skipped',
    'failed',
] as const;

export type WorkflowStepStatus = (typeof WORKFLOW_STEP_STATUSES)[number];

export const WORKFLOW_STEP_KINDS = [
    'plan',
    'tool',
    'generate',
    'condense',
    'assess',
    'evaluator',
    'revise',
    'presentation',
    'finalize',
] as const;

export type WorkflowStepKind = (typeof WORKFLOW_STEP_KINDS)[number];

export const WORKFLOW_TERMINATION_REASONS = [
    'goal_satisfied',
    'budget_exhausted_steps',
    'budget_exhausted_tokens',
    'budget_exhausted_time',
    'transition_blocked_by_policy',
    'max_tool_calls_reached',
    'max_deliberation_calls_reached',
    'max_search_recovery_cycles_reached',
    'search_query_repeated',
    'search_recovery_unavailable',
    'search_recovery_no_results',
    'executor_error_fail_open',
    'provider_cancelled',
    'provider_incomplete',
    'provider_failed',
    'session_closed',
] as const;

export type WorkflowTerminationReason =
    (typeof WORKFLOW_TERMINATION_REASONS)[number];

export const WORKFLOW_LIMIT_KEYS = [
    'maxWorkflowSteps',
    'maxToolCalls',
    'maxDeliberationCalls',
    'maxTokensTotal',
    'maxDurationMs',
] as const;

export type WorkflowLimitKey = (typeof WORKFLOW_LIMIT_KEYS)[number];

export const WORKFLOW_LIMIT_STATES = [
    'enforced',
    'configured_inactive',
    'unavailable',
] as const;

export type WorkflowLimitState = (typeof WORKFLOW_LIMIT_STATES)[number];

export type WorkflowEffectiveLimit = {
    key: WorkflowLimitKey;
    state: WorkflowLimitState;
    value?: number;
    stoppedRun: boolean;
};

export type WorkflowLimitStop = {
    stoppedByLimit: boolean;
    terminationReason: WorkflowTerminationReason;
    exhaustedLimitKey?: WorkflowLimitKey;
    /**
     * The workflow step that the exhausted limit prevented from starting.
     *
     * This distinguishes a pre-generation stop from a generated answer whose
     * later assessment or revision step could not run.
     */
    stoppedBeforeStepKind?: WorkflowStepKind;
};

/**
 * Primitive workflow step signal values.
 *
 * Keep this wire shape simple and serializable. Named signal groups below
 * document the stable keys readers may depend on without turning the whole
 * signal bag into a closed union.
 */
export type StepSignalValue = string | number | boolean | null;

export type StepSignals = Record<string, StepSignalValue>;

/**
 * Planner-emitted terminal/action vocabulary as recorded in workflow lineage.
 *
 * These values describe observed planner output. Backend workflow policy still
 * decides whether and how that output is applied.
 */
export type WorkflowPlannerAction = 'message' | 'react' | 'ignore' | 'image';

export type WorkflowPlannerModality = 'text' | 'tts';

/**
 * Terminal non-message actions recorded by the workflow finalization step.
 */
export type WorkflowTerminalAction = 'react' | 'ignore' | 'image';

/**
 * Advisory routing hint lanes derived from assess output.
 *
 * These hints may reorder candidate profiles for a revision attempt. They do
 * not override backend routing policy, capability checks, or fail-open limits.
 */
export type WorkflowRoutingHintLane =
    'openai_first_logic' | 'ollama_first_style' | 'cheaper_first' | 'none';

export type WorkflowRoutingHintConflictResolution = 'logic_over_style';

/**
 * Normalized review-decision parse failure reasons.
 *
 * This mirrors backend parser outcomes so lineage can explain fail-open review
 * termination without storing raw model output.
 */
export type WorkflowReviewParseFailureReason =
    'empty_output' | 'non_json_object' | 'invalid_json' | 'schema_invalid';

/**
 * Legacy bounded routing-chain attempt telemetry stored as JSON in step
 * signals.
 *
 * The public signal bag only carries `routingChainAttemptsJson`, so this type
 * documents the array shape encoded there. New canonical workflow records use
 * `WorkflowAttemptRoutingRecord` instead; this type remains for compatibility
 * with older metadata readers.
 */
export type WorkflowRoutingChainAttemptSignal = {
    cost?: WorkflowAttemptRoutingRecord['cost'];
    startedAtMs?: number;
    finishedAtMs?: number;
    actualProvider?: string;
    actualModel?: string;
    promptCache?: PromptCacheReceipt;
    index: number;
    profileId: string;
    provider?: string;
    model?: string;
    status: string;
    providerCallStatus?: 'succeeded' | 'failed' | 'not_called';
    reasonCode?: string;
    finishReason?: string;
    completion?: GenerationCompletion;
    usage?: GenerationExecutionUsage;
    chooseOneUsed: boolean;
    chooseOneSelectedIndex?: number;
    seedKeyType?: string;
    temporaryUnavailableReason?: string;
    selectionSource?: 'explicit' | 'configured';
};

/**
 * Canonical routing-chain signal keys emitted by plan/generate/assess steps.
 *
 * Selected profile keys are nullable because exhausted chains intentionally
 * record "no selected profile" while preserving fail-open lineage.
 */
export type WorkflowRoutingChainSignals = StepSignals & {
    routingChainAttemptCount: number;
    routingChainAttemptsJson: string;
    selectedProfileId?: string | null;
    selectedProvider?: string | null;
    selectedModel?: string | null;
    routedProfileId?: string | null;
    routedProvider?: string | null;
    routedModel?: string | null;
};

/**
 * Canonical signal keys for workflow `plan` steps.
 *
 * These fields mirror planner execution metadata in workflow lineage. They
 * remain backend-authored facts and should not be treated as planner authority.
 */
export type WorkflowPlannerStepSignals = StepSignals & {
    applyOutcome: PlannerExecutionApplyOutcome;
    purpose: PlannerExecutionPurpose;
    contractType: PlannerExecutionContractType;
    action?: WorkflowPlannerAction;
    modality?: WorkflowPlannerModality;
    requestedCapabilityProfile?: string;
    selectedCapabilityProfile?: string;
    profileId?: string;
    originalProfileId?: string;
    effectiveProfileId?: string;
    provider?: string;
    mattered?: boolean;
    matteredControlCount?: number;
    structuredOutputOutcome?: PlannerStructuredOutputOutcome;
    upstreamProvider?: string;
    upstreamModel?: string;
    upstreamRoutingAttempt?: number;
    upstreamRoutingAttemptCount?: number;
    upstreamReportedCostUsd?: number;
};

/**
 * Assess-step routing hint signals carried forward into later review-loop
 * steps so operators can see why a revision candidate order changed.
 */
export type WorkflowAssessRoutingHintSignals = StepSignals & {
    assessRoutingHintsCsv?: string;
    routingHintApplied: WorkflowRoutingHintLane;
    routingHintConflictResolved?: WorkflowRoutingHintConflictResolution;
};

/**
 * Tool clarification signals.
 *
 * Clarification is a stop-before-generation outcome. These keys summarize the
 * user prompt needed to continue without embedding the full option payload in
 * workflow lineage.
 */
export type WorkflowToolClarificationSignals = StepSignals & {
    clarificationReasonCode: string;
    clarificationOptionCount: number;
};

export type WorkflowTerminalActionSignals = StepSignals & {
    terminalAction: WorkflowTerminalAction;
};

/**
 * Generate-step refinement signals.
 *
 * `refinementApplied` is intentionally true-only so readers can distinguish an
 * executed revision draft from failed or merely requested refinement paths.
 */
export type WorkflowRefinementSignals = StepSignals & {
    refinementApplied: true;
    refinementSourceStepId: string;
    appliedModuleCount: number;
    appliedModuleIdsCsv?: string;
    reentryAttempt?: number;
};

/**
 * Assess parse-failure signals.
 *
 * These explain why review failed open while keeping raw assess output out of
 * the public workflow record.
 */
export type WorkflowReviewParseFailureSignals = StepSignals & {
    reviewParseStatus: 'failed';
    reviewParseFailureReason: WorkflowReviewParseFailureReason;
    reviewParseFailureMessage: string;
    reviewParseOutputLength: number;
    reviewParseIssueCount?: number;
    reviewParseFirstIssuePath?: string;
    reviewParseFirstIssueCode?: string;
};

/**
 * Canonical assess-step decisions emitted by Reviewed profiles.
 * These are advisory outputs used by workflow transitions, not policy authority.
 */
export const BOUNDED_REVIEW_ASSESS_DECISIONS = [
    'finalize',
    'revise',
    'search',
] as const;

export type BoundedReviewAssessDecision =
    (typeof BOUNDED_REVIEW_ASSESS_DECISIONS)[number];

/**
 * Canonical machine-readable assess output for Reviewed profiles.
 *
 * Keep this intentionally narrow so review output remains inspectable and does
 * not become a generic policy bag.
 */
export type BoundedReviewAssessCoreSignals = {
    reviewDecision: BoundedReviewAssessDecision;
    reviewReason: string;
    revisionInstruction?: string;
    searchQuery?: string;
    searchDeficitsCsv?: string;
    searchRecoveryOutcome?: string;
    refinementRequested?: boolean;
    moduleHintCount?: number;
    moduleHintIdsCsv?: string;
    lengthConcern?: 'too_long' | 'ok';
    styleConcern?: 'too_stiff' | 'ok';
    evidenceConcern?: 'needs_caution' | 'ok';
};

export type AssessTraceAlignmentSignals = {
    traceAlignment?: 'aligned' | 'misaligned';
    traceAlignmentReason?: string;
    finalTemperamentTightness?: TraceAxisScore;
    finalTemperamentRationale?: TraceAxisScore;
    finalTemperamentAttribution?: TraceAxisScore;
    finalTemperamentCaution?: TraceAxisScore;
    finalTemperamentExtent?: TraceAxisScore;
};

export type BoundedReviewAssessSignals = BoundedReviewAssessCoreSignals &
    AssessTraceAlignmentSignals;

export type StepOutcome = {
    status: WorkflowStepStatus;
    summary: string;
    artifacts?: string[];
    /**
     * Machine-readable per-step outputs.
     *
     * For `stepKind === "assess"` in the reviewed profile, emit
     * `reviewDecision` + `reviewReason` as the canonical decision seam and
     * emit non-empty `revisionInstruction` when `reviewDecision === "revise"`.
     */
    signals?: StepSignals;
    recommendations?: string[];
};

export type WorkflowResultReference = {
    resultId?: string;
    name: string;
    optional?: boolean;
};

export type WorkflowResultRecord = {
    resultId: string;
    name: string;
    status: 'produced' | 'unavailable';
    producedByStepId: string;
    producedByAttempt: number;
};

export type WorkflowAttemptRoutingRecord = {
    index: number;
    profileId: string;
    requestedProvider?: string;
    requestedModel?: string;
    actualProvider?: string;
    actualModel?: string;
    status: string;
    providerCallStatus?: 'succeeded' | 'failed' | 'not_called';
    reasonCode?: string;
    finishReason?: string;
    completion?: GenerationCompletion;
    /** Requested/applied/ignored provider controls for this routing attempt. */
    settings?: WorkflowAttemptSettings;
    /** Allowlisted provider/runtime facts with their source and authority. */
    promptCache?: PromptCacheReceipt;
    providerObservations?: OllamaRuntimeObservations;
    /** Provider/runtime-reported counts for this routing attempt; omitted counts are unavailable. */
    usage?: GenerationExecutionUsage;
    /** Backend-computed cost estimate from the available attempt usage and pricing data. */
    cost?: {
        inputCostUsd: number;
        outputCostUsd: number;
        totalCostUsd: number;
        cacheSavingsUsd?: number;
        costCompleteness?: OpenAITextCostCompleteness;
        costAppliedRules?: OpenAITextCostAppliedRule[];
        costIncompleteReasons?: OpenAITextCostIncompleteReason[];
    };
    /** Footnote-observed routing-attempt wall-clock bounds, when available. */
    startedAt?: string;
    finishedAt?: string;
    /** Derived from the available `startedAt` and `finishedAt` bounds. */
    durationMs?: number;
    chooseOneUsed: boolean;
    chooseOneSelectedIndex?: number;
    temporaryUnavailableReason?: string;
    selectionSource?: 'explicit' | 'configured';
};

export type WorkflowAttemptSettings = {
    requested?: Record<string, string | number | boolean>;
    applied?: Record<string, string | number | boolean>;
    ignored?: Array<{ setting: string; reasonCode: string }>;
    observed?: Record<string, string | number | boolean>;
};

/**
 * Allowlisted facts from an Ollama response. These remain provider-reported,
 * separate from Footnote's attempt timestamps, and never contain thinking text.
 */
export type OllamaRuntimeObservations = {
    source: 'ollama';
    authority: 'provider_reported';
    resolvedModel?: string;
    digest?: string;
    totalDurationNs?: number;
    loadDurationNs?: number;
    promptEvalDurationNs?: number;
    evalDurationNs?: number;
    promptEvalCount?: number;
    evalCount?: number;
    thinkingPresent?: boolean;
};

export type WorkflowAttemptCapabilities = {
    reasoningEfforts: Record<string, ModelCapabilitySupport>;
    verbosity: Record<string, ModelCapabilitySupport>;
    temperature: ModelCapabilitySupport;
    topP: ModelCapabilitySupport;
    outputLimit: ModelCapabilitySupport;
    structuredOutput: ModelCapabilitySupport;
    jsonMode: ModelCapabilitySupport;
    nativeSearch: ModelCapabilitySupport;
};

/**
 * TrustGraph request-boundary facts observed by Footnote. Missing measurements
 * are unavailable; this record never represents TrustGraph internal timing.
 */
export type WorkflowTrustGraphTargetExecution = {
    targetId: string;
    flow: string;
    collection: string;
    outcome: 'requested' | 'executed' | 'skipped' | 'failed';
    reasonCode?:
        | 'not_requested'
        | 'adapter_unavailable'
        | 'scope_denied'
        | 'timeout'
        | 'aborted'
        | 'request_failed';
    /** Footnote measurements in milliseconds, source counts, or UTF-16 code units; omitted values are unavailable. */
    measurements?: {
        provenance: 'footnote_measured';
        /** Footnote-observed per-target adapter elapsed time through response receipt, validation, and bounds; not TrustGraph compute, model latency, or provider-reported timing. */
        requestDurationMs?: number;
        returnedSourceCount?: number;
        retainedSourceCount?: number;
        responseCodeUnitsBeforeBounds?: number;
        responseCodeUnitsAfterBounds?: number;
        /** Sum for final retained Document RAG sources before per-source text bounds. */
        retainedSourceTextCodeUnitsBeforeTextBounds?: number;
        /** Sum of those same retained sources after per-source text bounds. */
        retainedSourceTextCodeUnitsAfterTextBounds?: number;
    };
    /** Truncation flags derived from Footnote's observed bounds, not TrustGraph reports. */
    bounds?: {
        provenance: 'derived';
        sourcesTruncated?: boolean;
        responseTruncated?: boolean;
    };
};

export type WorkflowAttemptRecord = {
    attempt: number;
    status: 'succeeded' | 'failed' | 'rejected';
    /** Backend-observed attempt wall-clock bounds; `durationMs` is their difference, not provider compute time. */
    startedAt: string;
    finishedAt: string;
    durationMs: number;
    profileId?: string;
    requestedProvider?: string;
    requestedModel?: string;
    actualProvider?: string;
    actualModel?: string;
    settings?: WorkflowAttemptSettings;
    promptCache?: PromptCacheReceipt;
    providerObservations?: OllamaRuntimeObservations;
    capabilities?: WorkflowAttemptCapabilities;
    completion?: GenerationCompletion;
    /** Provider/runtime-reported counts for this attempt; omitted counts are unavailable. */
    usage?: GenerationExecutionUsage;
    /** Backend-computed cost estimate from available usage and pricing data, not a provider bill. */
    cost?: {
        inputCostUsd: number;
        outputCostUsd: number;
        totalCostUsd: number;
        cacheSavingsUsd?: number;
        costCompleteness?: OpenAITextCostCompleteness;
        costAppliedRules?: OpenAITextCostAppliedRule[];
        costIncompleteReasons?: OpenAITextCostIncompleteReason[];
    };
    reasonCode?: string;
    terminationReason?: string;
    routingAttempts?: WorkflowAttemptRoutingRecord[];
    trustGraphTargets?: WorkflowTrustGraphTargetExecution[];
};

export type StepRecord = {
    stepId: string;
    parentStepId?: string;
    attempt: number;
    stepKind: WorkflowStepKind;
    reasonCode?: ExecutionReasonCode;
    /** Backend-observed Step bounds; `durationMs` is derived from these timestamps. */
    startedAt: string;
    finishedAt: string;
    durationMs: number;
    model?: string;
    /** Aggregated from provider/runtime-reported Attempt usage; omitted counts are unavailable, not zero. */
    usage?: {
        promptTokens?: number;
        cachedInputTokens?: number;
        cacheWriteTokens?: number;
        cacheWrite30mTokens?: number;
        cacheWrite12hTokens?: number;
        completionTokens?: number;
        totalTokens?: number;
        reasoningTokens?: number;
    };
    /** Backend-computed estimate summed from available Attempt costs, not a provider bill. */
    cost?: {
        inputCostUsd: number;
        outputCostUsd: number;
        totalCostUsd: number;
        cacheSavingsUsd?: number;
        costCompleteness?: OpenAITextCostCompleteness;
        costAppliedRules?: OpenAITextCostAppliedRule[];
        costIncompleteReasons?: OpenAITextCostIncompleteReason[];
    };
    inputRefs?: WorkflowResultReference[];
    resultRefs?: WorkflowResultReference[];
    attempts?: WorkflowAttemptRecord[];
    outcome: StepOutcome;
};

export type WorkflowRecord = {
    /** Backend-derived cache measurements; no raw identities or prompt content. */
    cacheSummary?: PromptCacheSummary[];
    runId?: string;
    /** Opaque correlation for Runs produced within one live voice session; not cross-surface conversation identity. */
    sessionCorrelationId?: string;
    /** Private initiating voice turn; not a text-chat message or public Trace identity. */
    initiatingTurnId?: string;
    /** Records the chosen Voice persona and its configuration sources, without private overlay text or paths. */
    voicePersona?: {
        personaId: string;
        selectionSource:
            'operator_profile' | 'runtime_profile' | 'persona_catalog';
        overlaySelection: 'configured' | 'catalog' | 'default';
        overlaySource: 'inline' | 'file' | 'none';
        expressionStrength: PersonaExpressionStrength;
        expressionSource: PersonaExpressionSource;
    };
    runStatus?: 'completed' | 'degraded' | 'limited' | 'failed' | 'rejected';
    /**
     * Backend-observed Run wall-clock bounds. `durationMs` is derived as
     * `finishedAt - startedAt`; it is not provider compute time, TTFT, or decode time.
     */
    startedAt?: string;
    finishedAt?: string;
    durationMs?: number;
    workflowId: string;
    workflowName: string;
    status: 'completed' | 'degraded';
    terminationReason: WorkflowTerminationReason;
    stepCount: number;
    maxSteps: number;
    /** Omitted when the workflow does not have a configured wall-clock limit. */
    maxDurationMs?: number;
    /** Effective assessment-triggered retrieval allowance after all runtime limits are resolved. */
    maxSearchRecoveryCycles?: number;
    effectiveLimits?: WorkflowEffectiveLimit[];
    limitStop?: WorkflowLimitStop;
    results?: WorkflowResultRecord[];
    /** Coarse receipt for successful generation only; excludes memory text and account identity. */
    userMemory?: { includedItemCount: number };
    steps: StepRecord[];
};

/**
 * Canonical high-level workflow mode ids.
 */
export type WorkflowModeId = 'express' | 'balanced' | 'grounded';

export type WorkflowModeSelectionSource =
    | 'requested_mode'
    | 'inferred_from_execution_contract'
    | 'fail_open_default'
    | 'workflow_mode_escalation';

export type WorkflowModeEvidencePosture = 'minimal' | 'balanced' | 'strict';

export const WORKFLOW_MODE_EXECUTION_PRESET_IDS = [
    'fast-direct',
    'balanced',
    'quality-grounded',
] as const;

export type WorkflowModeExecutionPresetId =
    (typeof WORKFLOW_MODE_EXECUTION_PRESET_IDS)[number];

export const WORKFLOW_PROFILE_CLASSES = ['direct', 'reviewed'] as const;
export type WorkflowProfileClass = (typeof WORKFLOW_PROFILE_CLASSES)[number];

export const WORKFLOW_PROFILE_IDS = ['reviewed', 'generate-only'] as const;
export type WorkflowProfileId = (typeof WORKFLOW_PROFILE_IDS)[number];

export const WORKFLOW_EXECUTION_POLICIES = [
    'disabled',
    'policy_gated',
    'always',
] as const;
export type WorkflowExecutionPolicy =
    (typeof WORKFLOW_EXECUTION_POLICIES)[number];

export const WORKFLOW_REVIEW_PASS_MODES = ['included', 'excluded'] as const;
export type WorkflowReviewPassMode =
    (typeof WORKFLOW_REVIEW_PASS_MODES)[number];

export const WORKFLOW_REVISE_STEP_MODES = ['allowed', 'disallowed'] as const;
export type WorkflowReviseStepMode =
    (typeof WORKFLOW_REVISE_STEP_MODES)[number];

export const WORKFLOW_EVIDENCE_POSTURES = [
    'minimal',
    'balanced',
    'strict',
] as const;

export type WorkflowModeBehavior = {
    executionContractPresetId: WorkflowModeExecutionPresetId;
    workflowProfileClass: WorkflowProfileClass;
    workflowProfileId: WorkflowProfileId;
    workflowExecution: WorkflowExecutionPolicy;
    reviewPass: WorkflowReviewPassMode;
    reviseStep: WorkflowReviseStepMode;
    evidencePosture: WorkflowModeEvidencePosture;
    maxWorkflowSteps: number;
    maxPlanCycles?: number;
    maxReviewCycles?: number;
    maxDeliberationCalls: number;
    maxSearchRecoveryCycles?: number;
};

export type WorkflowModeDecision = {
    modeId: WorkflowModeId;
    selectedBy: WorkflowModeSelectionSource;
    selectionReason: string;
    initial_mode: WorkflowModeId;
    escalated_mode?: WorkflowModeId;
    escalation_reason?: string;
    requestedModeId?: string;
    executionContractResponseMode?: 'fast_direct' | 'quality_grounded';
    behavior: WorkflowModeBehavior;
};

/**
 * Canonical review-runtime labels for UI rendering.
 * Labels describe execution path semantics only, not answer quality.
 */
export const REVIEW_RUNTIME_LABELS = [
    'not_reviewed',
    'reviewed_no_revision',
    'revised',
    'skipped',
    'fallback',
] as const;

export type ReviewRuntimeLabel = (typeof REVIEW_RUNTIME_LABELS)[number];

/**
 * Compact normalized review-runtime summary for UI surfaces.
 * This is backend-derived so UI does not infer semantics from raw steps.
 */
export type ReviewRuntimeSummary = {
    label: ReviewRuntimeLabel;
};

export const REVIEW_INTENSITY_LEVELS = [
    'none',
    'light',
    'moderate',
    'high',
] as const;

export type ReviewIntensity = (typeof REVIEW_INTENSITY_LEVELS)[number];

/**
 * Canonical steerability control ids tracked in response metadata.
 * These remain backend-owned/operator-facing until user controls are exposed.
 */
export type SteerabilityControlId =
    | 'workflow_mode'
    | 'evidence_strictness'
    | 'review_intensity'
    | 'provider_preference'
    | 'persona_tone_overlay'
    | 'tool_allowance';

export type SteerabilityControlSource =
    | 'runtime_config'
    | 'execution_contract'
    | 'request_override'
    | 'planner_output'
    | 'surface_profile'
    | 'capability_policy'
    | 'tool_policy'
    | 'fail_open_default';

export type SteerabilityImpactTarget =
    | 'workflow_execution'
    | 'execution_contract_selection'
    | 'review_loop_execution'
    | 'model_profile_selection'
    | 'persona_prompt_layer'
    | 'tool_eligibility';

export type SteerabilityControlRecord = {
    controlId: SteerabilityControlId;
    value: string;
    source: SteerabilityControlSource;
    rationale: string;
    mattered: boolean;
    impactedTargets: SteerabilityImpactTarget[];
};

export const PROVIDER_PREFERENCE_OUTCOME_STATES = [
    'requested_honored',
    'requested_overridden',
    'advisory_honored',
    'advisory_overridden',
    'fallback_resolved',
] as const;

export type ProviderPreferenceOutcomeState =
    (typeof PROVIDER_PREFERENCE_OUTCOME_STATES)[number];

export const TOOL_ALLOWANCE_STATES = [
    'none_requested',
    'allowed',
    'blocked',
] as const;

export type ToolAllowanceState = (typeof TOOL_ALLOWANCE_STATES)[number];

export const GROUNDING_EVIDENCE_STATUSES = [
    'sources_available',
    'sources_missing_after_retrieval',
    'search_unavailable',
    'retrieval_not_used',
    'not_recorded',
] as const;

export type GroundingEvidenceStatus =
    (typeof GROUNDING_EVIDENCE_STATUSES)[number];

export type SteerabilityControls = {
    version: 'v1';
    controls: SteerabilityControlRecord[];
};

/**
 * Shared correlation envelope for structured backend telemetry.
 * Fields are nullable so callers can keep fail-open behavior.
 */
export type CorrelationEnvelope = {
    conversationId: string | null;
    requestId: string | null;
    incidentId: string | null;
    responseId: string | null;
};

/**
 * Planner-owned tool intent before orchestration eligibility checks.
 * This shape is fully serializable for trace/debug payloads.
 */
export type ToolInvocationIntent = {
    toolName: ToolInvocationName;
    requested: boolean;
    input?: Record<string, unknown> | WeatherToolInput;
};

/**
 * Orchestrator-owned tool eligibility decision before runtime execution.
 * This is the pre-check: should we even try the tool?
 */
export type ToolInvocationRequest = {
    toolName: ToolInvocationName;
    requested: boolean;
    eligible: boolean;
    reasonCode?: ToolInvocationReasonCode;
};

/**
 * Tool clarification options returned when a tool needs more user input.
 */
export type ToolClarificationOption = {
    id: string;
    label: string;
    value?: {
        toolName?: ToolInvocationName;
        input?: Record<string, unknown>;
    };
};

/**
 * Tool clarification payload returned when a tool needs more user input.
 * Clarification is a stop condition, not a failure or extra generation context.
 */
export type ToolClarification = {
    reasonCode: 'ambiguous_location';
    question: string;
    options: ToolClarificationOption[];
};

/**
 * Runtime-owned final tool outcome emitted into execution metadata.
 * This is the outcome after that check: ran, skipped, or failed.
 */
export type ToolExecutionContext = {
    toolName: ToolInvocationName;
    status: ExecutionStatus;
    clarification?: ToolClarification;
    reasonCode?: ToolInvocationReasonCode;
    durationMs?: number;
};

/**
 * Context Step request envelope.
 *
 * Each integration receives provider-neutral input plus explicit
 * requested/eligible state.
 */
export type ContextStepRequest = {
    integrationName: ContextIntegrationName;
    requested: boolean;
    eligible: boolean;
    reasonCode?: ToolInvocationReasonCode;
    input?: Record<string, unknown>;
};

export type ContextStepIntegrationContext = {
    kind: ContextIntegrationName;
    version: 'v1';
    payload: unknown;
};

type ContextStepBaseResult = {
    integrationContext?: ContextStepIntegrationContext;
};

/**
 * Bounded retrieval output for a context Step.
 *
 * Context integrations return data only. Model-input construction owns the
 * advisory, user-level projection and the runtime message role.
 */
export type ContextStepEvidence = {
    content: string[];
    /** Optional subset safe to include in persisted workflow artifacts. */
    artifactContent?: string[];
};

export type ContextStepExecutedResult = ContextStepBaseResult & {
    outcome: 'executed';
    executionContext: ToolExecutionContext & {
        status: 'executed';
        clarification?: never;
        reasonCode?: never;
    };
    evidence?: ContextStepEvidence;
    /** Explicit backend guidance, kept separate from retrieved evidence. */
    trustedInstructions?: string[];
    sources?: Citation[];
};

export type ContextStepFailedResult = ContextStepBaseResult & {
    outcome: 'failed';
    executionContext: ToolExecutionContext & {
        status: 'failed';
        reasonCode: ToolInvocationReasonCode;
        clarification?: never;
    };
    sources?: Citation[];
    /** Backend guidance explaining the failure without blocking generation. */
    trustedInstructions?: string[];
};

export type ContextStepSkippedResult = ContextStepBaseResult & {
    outcome: 'skipped';
    executionContext: ToolExecutionContext & {
        status: 'skipped';
        reasonCode: ToolInvocationReasonCode;
        clarification?: never;
    };
};

export type ContextStepNeedsClarificationResult = ContextStepBaseResult & {
    outcome: 'needs_clarification';
    executionContext: ToolExecutionContext & {
        status: 'executed';
        clarification: ToolClarification;
        reasonCode?: never;
    };
    clarification: ToolClarification;
};

/**
 * Context Step result envelope.
 *
 * `outcome` is the canonical branch for context-step control flow. The nested
 * execution context stays serializable and mirrors legacy execution metadata
 * for response telemetry.
 *
 * `integrationContext` stays serializable and integration-scoped. Callers should
 * narrow by `kind` before consuming payload fields.
 */
export type ContextStepResult =
    | ContextStepExecutedResult
    | ContextStepFailedResult
    | ContextStepSkippedResult
    | ContextStepNeedsClarificationResult;

export type GenerationContextManifestSource =
    'conversation' | 'prompt' | ContextIntegrationName;

export const GENERATION_CONTEXT_MANIFEST_STATUSES = [
    'available',
    'retrieved',
    'requested',
    'empty',
    'partial',
    'stale',
    'unavailable',
    'failed',
    'skipped',
    'not_requested',
] as const;

export type GenerationContextManifestStatus =
    (typeof GENERATION_CONTEXT_MANIFEST_STATUSES)[number];

/** Backend-derived source state rendered at the generation prompt seam. */
export type GenerationContextManifestEntry = {
    source: GenerationContextManifestSource;
    authority: 'conversation' | 'instructional' | 'advisory' | 'evidentiary';
    requested: boolean;
    status: GenerationContextManifestStatus;
    scope: string;
    evidenceCount?: number;
};

export type GenerationContextManifest = {
    version: 'v1';
    entries: GenerationContextManifestEntry[];
};

/**
 * One backend-owned execution timeline entry for this response.
 *
 * This v1 shape is intentionally compact and is expected to grow once
 * workflow-based execution is enabled (lineage, timing, and per-step usage).
 */
export type ExecutionEvent =
    | PlannerExecutionEvent
    | EvaluatorExecutionEvent
    | ToolExecutionEvent
    | GenerationExecutionEvent;
export type TrustGraphProvenanceReasonCode =
    | 'external_scope_validation_failed'
    | 'adapter_scope_mismatch'
    | 'adapter_disabled'
    | 'adapter_timeout'
    | 'adapter_timeout_cancellation_requested'
    | 'adapter_error'
    | 'adapter_partial_failure'
    | 'adapter_processing_failed'
    | 'poisoned_evidence_dropped'
    | 'aggregate_signals_neutralized_after_filtering'
    | 'ownership_validation_explicitly_none_denied'
    | 'ownership_validation_explicitly_none_allowed_non_production';

export type TrustGraphScopeValidationResult =
    | {
          ok: true;
          normalizedScope: {
              userId: string;
              projectId?: string;
              collectionId?: string;
          };
      }
    | {
          ok: false;
          reasonCode: 'external_scope_validation_failed';
          details: string;
      };

export type TrustGraphMetadata = {
    // This says what TrustGraph contributed to the response. It does not
    // replace the backend's own execution and policy records.
    adapterStatus: 'off' | 'scope_denied' | 'success' | 'timeout' | 'error';
    scopeValidation: TrustGraphScopeValidationResult;
    terminalAuthority: 'backend_execution_contract';
    failOpenBehavior: 'local_behavior';
    verificationRequired: true;
    advisoryEvidenceItemCount: number;
    droppedEvidenceCount: number;
    droppedEvidenceIds: string[];
    provenanceReasonCodes: TrustGraphProvenanceReasonCode[];
    sufficiencyView: {
        coverageValue?: number;
        coverageEvaluationUnit?: 'claim' | 'subquestion' | 'source';
        conflictSignals: string[];
    };
    evidenceView: {
        sourceRefs: string[];
        provenancePathRefs: string[];
        traceRefs: string[];
    };
    provenanceJoin?: {
        externalEvidenceBundleId: string;
        externalTraceRefs: string[];
        adapterVersion: string;
        consumedGovernedFieldPaths: string[];
        consumedByConsumers: Array<'P_SUFF' | 'P_EVID'>;
        droppedEvidenceIds: string[];
        reasonCodes: TrustGraphProvenanceReasonCode[];
    };
};

/**
 * Canonical image-generation trace payload attached to response metadata.
 *
 * TODO(auth-memory-governance): Gate prompt visibility/storage through the
 * upcoming user opt-in auth/memory/governance controls before broad exposure.
 */
export type ImageGenerationMetadata = {
    version: 'v1';
    prompts: {
        original: string;
        active: string;
        revised: string | null;
        maxInputChars: number;
        policyTruncated: boolean;
    };
    request: {
        textModel: string;
        reasoningEffort:
            'none' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | null;
        imageModel: string;
        quality: 'low' | 'medium' | 'high' | 'auto';
        size: 'auto' | '1024x1024' | '1024x1536' | '1536x1024';
        aspectRatio: 'auto' | 'square' | 'portrait' | 'landscape';
        background: 'auto' | 'transparent' | 'opaque';
        style: string;
        allowPromptAdjustment: boolean;
        outputFormat: 'png' | 'webp' | 'jpeg';
        outputCompression: number;
    };
    linkage: {
        followUpResponseId: string | null;
    };
    result: {
        outputResponseId: string | null;
        finalStyle: string;
        generationTimeMs: number;
    };
    usage: {
        inputTokens: number;
        cachedInputTokens?: number;
        cacheWriteTokens?: number;
        cacheWrite30mTokens?: number;
        cacheWrite12hTokens?: number;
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
    /**
     * Backend-owned cost attribution. Prompt tokens never belong to the image
     * renderer, while image settings and image cost remain on the renderer.
     */
    costComponents: {
        prompt: {
            model: string;
            inputTokens: number;
            cachedInputTokens?: number;
            cacheWriteTokens?: number;
            cacheWrite30mTokens?: number;
            cacheWrite12hTokens?: number;
            outputTokens: number;
            totalTokens: number;
            reasoningEffort:
                'none' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | null;
            inputCost: number;
            outputCost: number;
            totalCost: number;
            completeness: 'complete' | 'partial' | 'unknown';
            incompleteReasons: string[];
        };
        render: {
            model: string;
            imageCount: number;
            partialImageCount: number;
            quality: 'low' | 'medium' | 'high' | 'auto';
            size: 'auto' | '1024x1024' | '1024x1536' | '1536x1024';
            perImageCost: number;
            totalCost: number;
            completeness: 'complete' | 'unknown';
            incompleteReasons: string[];
        };
    };
};

/**
 * ResponseMetadata is the compact record attached to a model response.
 *
 * Not every field means the same thing. Some values are direct runtime facts,
 * some are best-effort summaries, and a few are only here to keep older
 * consumers working while newer fields roll out.
 */
/** The fixed display sections a GitHub context request may include. */
export type GitHubContextSection =
    'repository' | 'issues' | 'pulls' | 'releases' | 'commits';

export type GitHubContextMetadata = {
    repository: string;
    requestedSections: Array<GitHubContextSection>;
    status: 'current' | 'partial' | 'stale' | 'unavailable';
    exactReference?: GitHubContextReference;
    exactReferenceStatus?: 'executed' | 'not_found' | 'failed';
    fetchTimestamp?: string;
    /** Maximum records returned per requested section; counts are not totals. */
    maxRecordsPerSection?: number;
    returnedCounts: Partial<Record<GitHubContextSection, number>>;
    failedSections: Array<GitHubContextSection>;
    reasonCodes: Array<
        | 'disabled'
        | 'invalid_repository'
        | 'invalid_reference'
        | 'not_in_conversation'
        | 'private_access_denied'
        | 'unauthorized'
        | 'not_found'
        | 'rate_limited'
        | 'timeout'
        | 'malformed_response'
        | 'network_error'
    >;
};

/** Provenance for a single explicitly selected repository source file. */
export type RepositorySourceMetadata = {
    repository: string;
    path: string;
    requestedRevision: string;
    resolvedRevision?: string;
    scope: 'selected_file';
    status:
        'retrieved' | 'empty' | 'partial' | 'stale' | 'unavailable' | 'failed';
    freshness: 'current' | 'stale' | 'unknown';
    matchCount?: number;
    returnedMatchCount?: number;
    fetchedAt?: string;
    reasonCode?:
        | 'disabled'
        | 'invalid_selection'
        | 'not_found_or_private'
        | 'private_access_denied'
        | 'revision_not_found'
        | 'path_not_found'
        | 'not_a_file'
        | 'file_too_large'
        | 'malformed_response'
        | 'unauthorized'
        | 'rate_limited'
        | 'timeout'
        | 'network_error';
};

/**
 * Configured/request-side provider posture. This is not provider-verified
 * retention or a claim about Footnote-owned storage.
 */
export type ProviderRetentionMetadata = {
    provider: string;
    model: string;
    requestStorage: 'disabled' | 'provider_state' | 'unknown' | 'unsupported';
    providerDataCollection: 'allow' | 'deny' | 'unknown' | 'unsupported';
    zeroDataRetention:
        'requested' | 'not_requested' | 'unknown' | 'unsupported';
    inferenceLocation: 'local' | 'remote' | 'unknown';
};

export type ResponseMetadata = {
    // TODO(metadata-stability-tiers): Publish explicit stability tiers
    // (structural, heuristic, transitional) in one machine-readable contract
    // so consumers do not infer truth guarantees from optionality alone.
    responseId: string; // Short id for trace lookups and links.
    provenance: Provenance; // Compact grounding classification for the response.
    safetyTier: SafetyTier; // Sensitivity level used by UI and reviewers.
    tradeoffCount: number; // Heuristic-friendly summary count from assistant metadata with planner fallback.
    chainHash: string; // Short hash to help detect tampering.
    licenseContext: string; // Human-readable license label.
    /** @deprecated Prefer execution[] as the canonical model/runtime timeline. */
    // TODO(metadata-compat-model-version): Remove after downstream consumers
    // migrate to execution[] generation events as their model authority.
    modelVersion: string; // Compatibility mirror of the final generation model.
    staleAfter: string; // ISO timestamp after which the data is stale.
    totalDurationMs?: number; // End-to-end orchestration duration when available.
    citations: Citation[]; // Sources used for the answer.
    /** Content-free attachment outcomes; never includes filenames, URLs, or content. */
    attachmentActivity?: AttachmentActivity[];
    provenanceAssessment?: ProvenanceAssessment; // Classification-method disclosure for provenance, including conflicts and limitations.
    execution?: ExecutionEvent[]; // Structural execution record (evaluator/tool/generation events).
    workflow?: WorkflowRecord; // Optional workflow record of bounded multi-step execution; includes planner lineage via plan steps.
    reviewRuntime?: ReviewRuntimeSummary; // Normalized review-runtime summary for UI labels (path semantics only).
    steerabilityControls?: SteerabilityControls; // Control-influence records explaining which controls shaped execution/output.
    evaluator?: EvaluatorOutcome; // Deterministic evaluator decision captured before breaker enforcement.
    imageDescriptions?: string[]; // Optional captions for any images used.
    evidenceScore?: TraceAxisScore; // Optional TRACE chip; may be derived when Retrieved and explicit chip values are absent.
    freshnessScore?: TraceAxisScore; // Optional TRACE chip; may be derived when Retrieved and explicit chip values are absent.
    // TRACE posture is answer-shape metadata only.
    // Keep this separate from workflow execution/provenance classification
    // record fields.
    // TODO(trace-lifecycle-summary): Current TRACE contract is summary-state.
    // If TRACE later evolves across multiple runtime steps, model canonical
    // lifecycle/history first and derive summary fields from it.
    trace_target: PartialResponseTemperament;
    trace_final: PartialResponseTemperament;
    trace_final_reason_code?: TraceFinalizationReasonCode;
    trustGraph?: TrustGraphMetadata;
    githubContext?: GitHubContextMetadata;
    githubSource?: RepositorySourceMetadata;
    projectContext?: ProjectContextMetadata;
    /** Configured/request-side posture only; never provider verification. */
    providerRetention?: ProviderRetentionMetadata[];
    imageGeneration?: ImageGenerationMetadata;
    // Optional presentation record. It never stores either answer text.
    presentation?: PresentationMetadata | LegacyPresentationMetadata;
};
