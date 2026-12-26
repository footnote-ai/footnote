/**
 * @description: Applies planner output under backend policy and prepares
 * downstream workflow inputs without granting planner authority.
 * @footnote-scope: core
 * @footnote-module: ChatOrchestratorPlannerResultApplier
 * @footnote-risk: high - Incorrect policy application can route execution to wrong profiles/tools.
 * @footnote-ethics: high - Keeps planner suggestions advisory and backend policy authoritative.
 */
import type { ModelProfile } from '@footnote/contracts';
import type { PostChatRequest } from '@footnote/contracts/web';
import type { ChatPlan } from '../chatPlanner.js';
import type { ChatGenerationPlan } from '../chatGenerationTypes.js';
import { coercePlanForSurface } from '../chatSurfacePolicy.js';
import { applySingleToolPolicy } from '../tools/toolPolicy.js';
import { resolveToolSelection } from '../tools/toolRegistry.js';
import type { WeatherForecastTool } from '../contextIntegrations/weather/index.js';
import { GITHUB_CONTEXT_NAME } from '../contextIntegrations/github/index.js';
import { PROJECT_CONTEXT_NAME } from '../contextIntegrations/projectContext/index.js';
import { FILE_SCAN_INTEGRATION_NAME } from '../contextIntegrations/fileScanning/index.js';
import { REVERSE_IMAGE_SEARCH_INTEGRATION_NAME } from '../contextIntegrations/reverseImageSearch/index.js';
import { isImageAttachment } from '../attachments/attachmentContext.js';
import { isImageContextReference } from '../contextIntegrations/fileScanning/conversationImageContextStore.js';
import { runtimeConfig } from '../../config.js';
import { resolveExecutionProfile } from './profileResolution.js';
import type {
    PlannerApplicationInput,
    PlannerApplicationResult,
} from '../plannerWorkflowSeams.js';
import type { ResponseTemperament } from '@footnote/contracts/policy';

type PlannerSelectionSource = 'default' | 'planner' | 'request';

const DEFAULT_REQUEST_TRACE_TEMPERAMENT: ResponseTemperament = {
    tightness: 3,
    rationale: 3,
    attribution: 3,
    caution: 3,
    extent: 3,
};

const applyRequestTraceTargetOverride = (input: {
    generation: ChatGenerationPlan;
    traceTarget: PostChatRequest['traceTarget'] | undefined;
}): ChatGenerationPlan => {
    if (input.traceTarget === undefined) {
        return input.generation;
    }
    const traceTarget = input.traceTarget;
    const hasAnyTraceAxisOverride =
        traceTarget.tightness !== undefined ||
        traceTarget.rationale !== undefined ||
        traceTarget.attribution !== undefined ||
        traceTarget.caution !== undefined ||
        traceTarget.extent !== undefined;
    if (!hasAnyTraceAxisOverride) {
        return input.generation;
    }
    const baseTemperament =
        input.generation.temperament ?? DEFAULT_REQUEST_TRACE_TEMPERAMENT;
    return {
        ...input.generation,
        temperament: {
            tightness: traceTarget.tightness ?? baseTemperament.tightness,
            rationale: traceTarget.rationale ?? baseTemperament.rationale,
            attribution: traceTarget.attribution ?? baseTemperament.attribution,
            caution: traceTarget.caution ?? baseTemperament.caution,
            extent: traceTarget.extent ?? baseTemperament.extent,
        },
    };
};

export type CreatePlannerResultApplierInput = {
    enabledProfiles: ModelProfile[];
    searchCapableProfiles: ModelProfile[];
    enabledProfilesById: Map<string, ModelProfile>;
    defaultResponseProfile: ModelProfile;
    /** Whether this chat flow requires provider-native search capability. */
    nativeSearchRequired: boolean;
    weatherForecastTool?: WeatherForecastTool;
    logger: {
        debug: (message: string, meta?: Record<string, unknown>) => void;
        warn: (message: string, meta?: Record<string, unknown>) => void;
    };
};

export type PlannerResultApplierBootstrap = {
    normalizedRequest: PostChatRequest;
    clarificationContinuation:
        | {
              kind: 'resolved';
              selectedOption: { input: Record<string, unknown> };
          }
        | { kind: 'none' | 'unresolved' };
    resolvedExecutionPolicy: Parameters<
        typeof resolveExecutionProfile
    >[0]['resolvedExecutionPolicy'];
};

const buildAttachmentContextStep = (input: {
    integrationName: string;
    surface?: PostChatRequest['surface'];
    attachments: PostChatRequest['attachments'];
    latestUserInput: string;
    imageContextScope?: {
        surface: PostChatRequest['surface'];
        sessionId: string;
        userId?: string;
    };
}):
    | {
          integrationName: string;
          requested: true;
          eligible: true;
          input: {
              attachments: Record<string, unknown>[];
              latestUserInput: string;
              surface?: PostChatRequest['surface'];
              imageContextScope?: NonNullable<typeof input.imageContextScope>;
          };
      }
    | undefined => {
    if (
        (input.attachments === undefined || input.attachments.length === 0) &&
        input.imageContextScope === undefined
    ) {
        return undefined;
    }
    return {
        integrationName: input.integrationName,
        requested: true,
        eligible: true,
        input: {
            attachments: (input.attachments ?? []) as Record<string, unknown>[],
            latestUserInput: input.latestUserInput,
            ...(input.surface !== undefined && { surface: input.surface }),
            ...(input.imageContextScope !== undefined && {
                imageContextScope: input.imageContextScope,
            }),
        },
    };
};

export const createPlannerResultApplier = (
    input: CreatePlannerResultApplierInput
): ((
    plannerInput: PlannerApplicationInput & PlannerResultApplierBootstrap
) => PlannerApplicationResult) => {
    return (plannerInput) => {
        const plannerPlan = plannerInput.plannerStepResult.plan;
        const fallbackReasons: string[] = [];
        if (plannerInput.plannerStepResult.execution.status === 'failed') {
            const plannerFailureReason =
                plannerInput.plannerStepResult.execution.reasonCode ===
                'planner_invalid_output'
                    ? 'planner_execution_failed_planner_invalid_output'
                    : plannerInput.plannerStepResult.execution.reasonCode ===
                        'planner_runtime_error'
                      ? 'planner_execution_failed_planner_runtime_error'
                      : 'planner_execution_failed_unknown';
            fallbackReasons.push(plannerFailureReason);
        }
        const { plan, surfacePolicy } = coercePlanForSurface(
            plannerInput.normalizedRequest,
            plannerPlan,
            input.logger
        );
        let generationForExecution: ChatGenerationPlan =
            applyRequestTraceTargetOverride({
                generation: plan.generation,
                traceTarget: plannerInput.normalizedRequest.traceTarget,
            });
        if (plannerInput.clarificationContinuation.kind === 'resolved') {
            generationForExecution = {
                ...generationForExecution,
                toolIntent: {
                    toolName: 'weather_forecast',
                    requested: true,
                    input: plannerInput.clarificationContinuation.selectedOption
                        .input,
                },
            };
        }
        const toolPolicyDecision = applySingleToolPolicy(
            generationForExecution
        );
        generationForExecution = toolPolicyDecision.generation;
        if (toolPolicyDecision.logEvent) {
            input.logger.warn(
                'planner requested both weather and search; applying single-tool policy with weather priority',
                {
                    ...toolPolicyDecision.logEvent,
                    surface: plannerInput.normalizedRequest.surface,
                }
            );
        }
        const profileResolution = resolveExecutionProfile(
            {
                normalizedRequest: plannerInput.normalizedRequest,
                plan,
                enabledProfiles: input.enabledProfiles,
                searchCapableProfiles: input.searchCapableProfiles,
                enabledProfilesById: input.enabledProfilesById,
                defaultResponseProfile: input.defaultResponseProfile,
                generationForExecution,
                nativeSearchRequired: input.nativeSearchRequired,
                resolvedExecutionPolicy: plannerInput.resolvedExecutionPolicy,
                generateProfileOverrideId:
                    plannerInput.normalizedRequest.generateProfileId,
            },
            input.logger
        );
        generationForExecution = profileResolution.generationForExecution;
        fallbackReasons.push(...profileResolution.fallbackReasons);
        const selectedResponseProfile =
            profileResolution.selectedResponseProfile;
        const toolSelection = resolveToolSelection({
            generation: generationForExecution,
            weatherForecastTool: input.weatherForecastTool,
            webSearchToolRequestOverride:
                profileResolution.webSearchToolRequestContextOverride,
            inheritedToolExecution: profileResolution.toolExecutionContext,
        });

        const toolContextStepRequest =
            (toolSelection.toolRequest.toolName === 'weather_forecast' ||
                toolSelection.toolRequest.toolName === 'web_search') &&
            toolSelection.toolRequest.requested
                ? {
                      integrationName: toolSelection.toolRequest.toolName,
                      requested: toolSelection.toolRequest.requested,
                      eligible: toolSelection.toolRequest.eligible,
                      ...(toolSelection.toolRequest.reasonCode !==
                          undefined && {
                          reasonCode: toolSelection.toolRequest.reasonCode,
                      }),
                      ...(toolSelection.toolIntent.input !== undefined && {
                          input: toolSelection.toolIntent.input as Record<
                              string,
                              unknown
                          >,
                      }),
                  }
                : undefined;
        const reverseImageSearchRequestedByPlanner =
            toolSelection.toolRequest.toolName ===
                REVERSE_IMAGE_SEARCH_INTEGRATION_NAME &&
            toolSelection.toolRequest.requested;
        const reverseImageSearchExplicitlyDisabledByPlanner =
            toolSelection.toolRequest.toolName ===
                REVERSE_IMAGE_SEARCH_INTEGRATION_NAME &&
            !toolSelection.toolRequest.requested;
        const hasAttachments =
            plannerInput.normalizedRequest.attachments !== undefined &&
            plannerInput.normalizedRequest.attachments.length > 0;
        const hasImageAttachments =
            plannerInput.normalizedRequest.attachments?.some((attachment) =>
                isImageAttachment(attachment)
            ) ?? false;
        const imageContextScope =
            plannerInput.normalizedRequest.sessionId !== undefined
                ? {
                      surface: plannerInput.normalizedRequest.surface,
                      sessionId: plannerInput.normalizedRequest.sessionId,
                      ...(plannerInput.normalizedRequest.surfaceContext
                          ?.userId && {
                          userId: plannerInput.normalizedRequest.surfaceContext
                              .userId,
                      }),
                  }
                : undefined;
        const hasImageFollowUpReference =
            imageContextScope !== undefined &&
            isImageContextReference(
                plannerInput.normalizedRequest.latestUserInput
            );
        const reverseImageSearchConfig =
            runtimeConfig.chatWorkflow.contextIntegrations.reverseImageSearch;
        const reverseImageSearchAttachmentContextStep =
            buildAttachmentContextStep({
                integrationName: REVERSE_IMAGE_SEARCH_INTEGRATION_NAME,
                attachments: plannerInput.normalizedRequest.attachments,
                latestUserInput: plannerInput.normalizedRequest.latestUserInput,
                imageContextScope:
                    hasImageAttachments || hasImageFollowUpReference
                        ? imageContextScope
                        : undefined,
            });
        const reverseImageSearchContextStepRequest =
            reverseImageSearchConfig.enabled &&
            (hasImageAttachments || hasImageFollowUpReference) &&
            !reverseImageSearchExplicitlyDisabledByPlanner &&
            (reverseImageSearchRequestedByPlanner ||
                reverseImageSearchConfig.autoRunWithImageAttachments)
                ? reverseImageSearchAttachmentContextStep
                : undefined;
        // File scan is backend-owned attachment grounding and should run for
        // any attachment payload (image or non-image) when attachments exist.
        const fileScanContextStepRequest =
            hasAttachments || hasImageFollowUpReference
                ? buildAttachmentContextStep({
                      integrationName: FILE_SCAN_INTEGRATION_NAME,
                      surface: plannerInput.normalizedRequest.surface,
                      attachments: plannerInput.normalizedRequest.attachments,
                      latestUserInput:
                          plannerInput.normalizedRequest.latestUserInput,
                      imageContextScope:
                          hasImageAttachments || hasImageFollowUpReference
                              ? imageContextScope
                              : undefined,
                  })
                : undefined;
        // The planner suggests GitHub scope and sections. The backend creates
        // the request that can run.
        const githubContextStepRequest = generationForExecution.githubContext
            ? {
                  integrationName: GITHUB_CONTEXT_NAME,
                  requested: true,
                  eligible: true,
                  input: {
                      repository:
                          generationForExecution.githubContext.repository,
                      ...(generationForExecution.githubContext.sections !==
                          undefined && {
                          sections:
                              generationForExecution.githubContext.sections,
                      }),
                      ...(generationForExecution.githubContext.reference !==
                          undefined && {
                          reference:
                              generationForExecution.githubContext.reference,
                      }),
                  },
              }
            : undefined;
        const githubSourceStepRequest = generationForExecution.githubSource
            ? {
                  integrationName: 'github_source' as const,
                  requested: true,
                  eligible: true,
                  input: { ...generationForExecution.githubSource },
              }
            : {
                  integrationName: 'github_source' as const,
                  requested: false,
                  eligible: false,
                  input: {},
              };
        // A Footnote project-context suggestion does not need a user-supplied
        // slug. The backend still checks the route and setting before creating
        // a step that can run.
        const projectDocsConfig =
            runtimeConfig.chatWorkflow.contextIntegrations.projectDocs;
        const projectContextStepRequest =
            generationForExecution.projectContext && projectDocsConfig.enabled
                ? {
                      integrationName: PROJECT_CONTEXT_NAME,
                      requested: true,
                      eligible: true,
                      input: {
                          repository:
                              generationForExecution.projectContext.repository,
                          query: generationForExecution.projectContext.query,
                      },
                  }
                : undefined;
        const contextStepRequests = [
            ...(githubContextStepRequest !== undefined
                ? [githubContextStepRequest]
                : []),
            ...(projectContextStepRequest !== undefined
                ? [projectContextStepRequest]
                : []),
            ...(toolContextStepRequest !== undefined
                ? [toolContextStepRequest]
                : []),
            ...(fileScanContextStepRequest !== undefined
                ? [fileScanContextStepRequest]
                : []),
            ...(reverseImageSearchContextStepRequest !== undefined
                ? [reverseImageSearchContextStepRequest]
                : []),
            githubSourceStepRequest,
        ];
        const plannerApplyOutcome =
            plannerInput.plannerStepResult.execution.status !== 'executed'
                ? 'not_applied'
                : fallbackReasons.length > 0
                  ? 'adjusted_by_policy'
                  : 'applied';
        const plannerMattered = plannerApplyOutcome !== 'not_applied';
        const plannerMatteredControlIds: PlannerApplicationResult['plannerMatteredControlIds'] =
            plannerApplyOutcome === 'adjusted_by_policy'
                ? ['provider_preference']
                : [];

        return {
            plan: {
                ...plan,
                generation: generationForExecution,
                profileId: selectedResponseProfile.id,
                provider: selectedResponseProfile.provider,
                capabilities: selectedResponseProfile.capabilities,
            } as ChatPlan,
            ...(surfacePolicy !== undefined && { surfacePolicy }),
            generationForExecution,
            selectedResponseProfile,
            originalSelectedProfileId:
                profileResolution.originalSelectedProfileId,
            effectiveSelectedProfileId:
                profileResolution.effectiveSelectedProfileId,
            rerouteApplied: profileResolution.rerouteApplied,
            ...(profileResolution.selectedCapabilityProfile !== undefined && {
                selectedCapabilityProfile:
                    profileResolution.selectedCapabilityProfile,
            }),
            ...(profileResolution.capabilityReasonCode !== undefined && {
                capabilityReasonCode: profileResolution.capabilityReasonCode,
            }),
            toolRequestContext: toolSelection.toolRequest,
            toolExecutionContext: toolSelection.toolExecution,
            ...(contextStepRequests.length > 0 && { contextStepRequests }),
            plannerApplyOutcome,
            plannerMattered,
            plannerMatteredControlIds,
            fallbackReasons,
            fallbackRollupSelectionSource:
                profileResolution.fallbackRollupSelectionSource as PlannerSelectionSource,
        };
    };
};

export type PlannerResultApplierBootstrapContext =
    PlannerResultApplierBootstrap;
