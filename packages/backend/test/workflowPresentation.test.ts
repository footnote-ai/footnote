/**
 * @description: Verifies presentation candidates feed ordinary authoritative generation and review.
 * @footnote-scope: test
 * @footnote-module: WorkflowPresentationTests
 * @footnote-risk: high - A shortcut here could bypass authoritative generation or review.
 * @footnote-ethics: high - Response history must distinguish expression influence from evidence authority.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import type {
    GenerationRequest,
    GenerationResult,
    GenerationRuntime,
} from '@footnote/agent-runtime';
import type { ModelProfile } from '@footnote/contracts';
import {
    runBoundedReviewWorkflow,
    type ReviewWorkflowUsageSummary,
} from '../src/services/workflowCore/reviewedChatWorkflow.js';
import type { PresentationConfig } from '../src/services/presentation.js';
import type { ConversationContextEnvelope } from '../src/services/conversationContextService.js';
import {
    calculatePresentationOutputBudget,
    calculateReviewedGenerationOutputBudget,
    DEFAULT_PRESENTATION_AUTHORITY_MAX_OUTPUT_TOKENS,
    DEFAULT_WORKFLOW_ASSESSMENT_MAX_OUTPUT_TOKENS,
    estimateRuntimeMessageTokens,
    resolvePresentationOutputMaxTokens,
} from '../src/services/workflowEngine/tokenBudget.js';

const profile: ModelProfile = {
    id: 'presentation',
    description: 'test',
    provider: 'openai',
    providerModel: 'gpt-5-mini',
    enabled: true,
    tierBindings: [],
    capabilities: { canUseSearch: false },
    maxInputTokens: 2000,
    maxOutputTokens: 500,
    costClass: 'low',
};
const config: PresentationConfig = {
    enabled: true,
    profileId: profile.id,
    profile,
    timeoutMs: 100,
};
const generated = (text: string): GenerationResult => ({
    text,
    model: 'gpt-5-mini',
    usage: { promptTokens: 8, completionTokens: 4, totalTokens: 12 },
    provenance: 'Inferred',
    citations: [],
});
const usage = (
    value: GenerationResult,
    costCompleteness: 'complete' | 'partial' | 'unknown' = 'complete'
): ReviewWorkflowUsageSummary => ({
    model: value.model ?? 'gpt-5-mini',
    promptTokens: value.usage?.promptTokens ?? 0,
    completionTokens: value.usage?.completionTokens ?? 0,
    totalTokens: value.usage?.totalTokens ?? 0,
    estimatedCost: {
        inputCostUsd: 0.001,
        outputCostUsd: 0.002,
        totalCostUsd: 0.003,
        costCompleteness,
        costAppliedRules: [],
        costIncompleteReasons:
            costCompleteness === 'unknown' ? ['unpriced_model'] : [],
    },
});
const contextEnvelope: ConversationContextEnvelope = {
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
const policy = {
    enablePlanning: false,
    enableToolUse: false,
    enableReplanning: false,
    enableGeneration: true,
    enableAssessment: true,
    enableRevision: true,
};
const presentationPersona = {
    id: 'myuri',
    presentationGuidance: 'Lively prose.',
    expressionStrength: 'strong' as const,
    expressionSource: 'profile' as const,
    expressionGuidance: 'Persona expression strength: strong.',
};
const baseRequest: GenerationRequest = {
    messages: [{ role: 'user', content: 'status' }],
    // The direct workflow seam does not pass through selected-profile routing.
    // Declare the realistic authoritative ceiling explicitly so these scenarios
    // do not accidentally reserve the runtime's 128k fallback default.
    maxOutputTokens: 500,
    search: {
        query: 'current status',
        contextSize: 'low',
        intent: 'current_facts',
    },
};

const runScenario = async (
    generate: (
        request: GenerationRequest,
        call: number
    ) => Promise<GenerationResult>,
    options?: {
        workflowPolicy?: typeof policy;
        maxIterations?: number;
        maxWorkflowSteps?: number;
        maxToolCalls?: number;
        maxTokensTotal?: number;
        handoffVariant?: 'preserve-candidate' | 'style-reference';
        generationRequest?: GenerationRequest;
        costCompleteness?: 'complete' | 'partial' | 'unknown';
        presentationProfile?: ModelProfile;
        modelInputMaxTokens?: number;
        contextStepRequests?: Parameters<
            typeof runBoundedReviewWorkflow
        >[0]['contextStepRequests'];
        contextStepExecutor?: Parameters<
            typeof runBoundedReviewWorkflow
        >[0]['contextStepExecutor'];
    }
) => {
    const calls: GenerationRequest[] = [];
    const presentationFeatures: string[] = [];
    let call = 0;
    const runtime: GenerationRuntime = {
        kind: 'test',
        generate: async (request) => {
            calls.push(request);
            call += 1;
            return generate(request, call);
        },
    };
    const result = await runBoundedReviewWorkflow({
        generationRuntime: runtime,
        generationRequest: options?.generationRequest ?? baseRequest,
        messagesWithHints: (options?.generationRequest ?? baseRequest).messages,
        contextEnvelope,
        generationStartedAtMs: Date.now(),
        workflowConfig: {
            workflowName: 'test',
            maxIterations: options?.maxIterations ?? 1,
            maxDurationMs: 1000,
            executionLimits: {
                maxWorkflowSteps: options?.maxWorkflowSteps ?? 8,
                maxToolCalls: options?.maxToolCalls ?? 0,
                maxDeliberationCalls: 4,
                maxTokensTotal: options?.maxTokensTotal ?? 50_000,
                maxDurationMs: 1000,
            },
        },
        workflowPolicy: options?.workflowPolicy ?? policy,
        modelInputMaxTokens: options?.modelInputMaxTokens,
        contextStepRequests: options?.contextStepRequests,
        contextStepExecutor: options?.contextStepExecutor,
        captureUsage: (value) => usage(value, options?.costCompleteness),
        presentation: {
            config: {
                ...config,
                ...(options?.presentationProfile === undefined
                    ? {}
                    : {
                          profile: options.presentationProfile,
                          profileId: options.presentationProfile.id,
                      }),
                handoffVariant: options?.handoffVariant,
            },
            persona: presentationPersona,
            caution: 3,
            captureUsage: (value, _profile, feature) => {
                presentationFeatures.push(feature);
                assert.equal(feature, 'chat_presentation_draft');
                return usage(value, options?.costCompleteness);
            },
        },
        personaExpressionGuidance: presentationPersona.expressionGuidance,
    });
    return { calls, result, presentationFeatures };
};

const reviewFinalize = JSON.stringify({
    reviewDecision: 'finalize',
    reviewReason: 'The authoritative answer is ready.',
});
const reviewRevise = JSON.stringify({
    reviewDecision: 'revise',
    reviewReason: 'Preserve the requested voice while tightening the answer.',
    revisionInstruction: 'Keep the recognizable persona expression.',
});

test('runs candidate, authoritative generation, and ordinary assessment in order', async () => {
    const candidate = 'A vivid candidate with a distinct cadence.';
    const { calls, result, presentationFeatures } = await runScenario(
        async (_request, call) => {
            if (call === 1) return generated(candidate);
            if (call === 2)
                return generated('Authoritative reconciled answer.');
            return generated(reviewFinalize);
        }
    );

    assert.equal(result.outcome, 'generated');
    if (result.outcome !== 'generated')
        throw new Error('Expected generated result.');
    assert.equal(result.presentation?.outcome, 'candidate_generated');
    assert.deepEqual(presentationFeatures, ['chat_presentation_draft']);
    assert.equal(calls.length, 3);
    assert.equal(calls[0]?.search, undefined);
    assert.equal(calls[1]?.search?.query, 'current status');
    assert.match(
        String(calls[1]?.messages.at(-1)?.content),
        /PRESENTATION CANDIDATE/u
    );
    assert.match(
        String(calls[1]?.messages.at(-1)?.content),
        /A vivid candidate/u
    );
    const presentationStep = result.workflowLineage.steps.find(
        (step) => step.stepKind === 'presentation'
    );
    const generationStep = result.workflowLineage.steps.find(
        (step) => step.stepKind === 'generate'
    );
    assert.ok(presentationStep !== undefined);
    assert.ok(generationStep !== undefined);
    assert.ok(
        Date.parse(presentationStep.finishedAt) <=
            Date.parse(generationStep.startedAt)
    );
    assert.doesNotMatch(
        calls[2]?.messages.map((message) => message.content).join('\n') ?? '',
        /A vivid candidate/u
    );
    assert.deepEqual(
        result.responseCandidates?.map((candidateValue) => ({
            stage: candidateValue.stage,
            state: candidateValue.state,
            parentCandidateId: candidateValue.parentCandidateId,
        })),
        [
            {
                stage: 'presentation_draft',
                state: 'superseded',
                parentCandidateId: undefined,
            },
            {
                stage: 'initial_generation',
                state: 'selected',
                parentCandidateId: result.responseCandidates?.[0]?.id,
            },
        ]
    );
});

test('budgets attachment evidence with the authoritative presentation handoff', async () => {
    const modelInputMaxTokens = 1_600;
    const attachmentText = 'synthetic presentation attachment '.repeat(1_100);
    const { calls, result } = await runScenario(
        async (_request, call) =>
            call === 1
                ? generated('Synthetic presentation candidate.')
                : call === 2
                  ? generated('Synthetic authoritative answer.')
                  : generated(reviewFinalize),
        {
            modelInputMaxTokens,
            maxIterations: 3,
            maxWorkflowSteps: 12,
            maxToolCalls: 1,
            contextStepRequests: [
                {
                    integrationName: 'file_scan',
                    requested: true,
                    eligible: true,
                },
            ],
            contextStepExecutor: async () => ({
                outcome: 'executed',
                executionContext: {
                    toolName: 'file_scan',
                    status: 'executed',
                },
                evidence: {
                    content: [
                        `[Attachment 1] Untrusted plain-text attachment data encoded as JSON: ${JSON.stringify({ text: attachmentText })}`,
                    ],
                },
            }),
        }
    );

    assert.equal(result.outcome, 'generated');
    assert.equal(result.presentation?.outcome, 'candidate_generated');
    assert.ok(calls.length >= 2);
    const authoritativeRequest = calls[1];
    assert.ok(authoritativeRequest);
    assert.ok(
        estimateRuntimeMessageTokens(authoritativeRequest.messages) <=
            modelInputMaxTokens
    );
    assert.ok(
        authoritativeRequest.messages.some((message) =>
            message.content.includes('PRESENTATION CANDIDATE')
        )
    );
    assert.deepEqual(result.modelInputAttachmentDispositions, [
        { slot: 1, modelInputDisposition: 'truncated' },
    ]);
});

test('presentation candidate attachment budget uses its complete prompt and profile input limit', async () => {
    const maxTokensTotal = 12_000;
    const presentationMaxInputTokens = 1_200;
    const generationMaxInputTokens = 6_000;
    const presentationProfile = {
        ...profile,
        id: 'presentation-small-input',
        maxInputTokens: presentationMaxInputTokens,
        maxOutputTokens: 16_384,
        presentationGeneration: { maxOutputTokens: 16_384 },
    };
    const attachmentText = 'synthetic presentation candidate budget '.repeat(
        320
    );
    const { calls, result } = await runScenario(
        async (_request, call) =>
            call === 1
                ? {
                      ...generated('Synthetic presentation candidate.'),
                      usage: {
                          promptTokens: 0,
                          completionTokens: 0,
                          totalTokens: 0,
                      },
                  }
                : call === 2
                  ? {
                        ...generated('Synthetic authoritative answer.'),
                        usage: {
                            promptTokens: 0,
                            completionTokens: 0,
                            totalTokens: 0,
                        },
                    }
                  : generated(reviewFinalize),
        {
            presentationProfile,
            modelInputMaxTokens: generationMaxInputTokens,
            maxTokensTotal,
            maxIterations: 3,
            maxWorkflowSteps: 12,
            maxToolCalls: 1,
            contextStepRequests: [
                {
                    integrationName: 'file_scan',
                    requested: true,
                    eligible: true,
                },
            ],
            contextStepExecutor: async () => ({
                outcome: 'executed',
                executionContext: {
                    toolName: 'file_scan',
                    status: 'executed',
                },
                evidence: {
                    content: [
                        `[Attachment 1] Untrusted plain-text attachment data encoded as JSON: ${JSON.stringify({ text: attachmentText })}`,
                    ],
                },
            }),
        }
    );

    assert.equal(result.outcome, 'generated');
    assert.equal(result.presentation?.outcome, 'candidate_generated');
    const candidateRequest = calls[0];
    const authoritativeRequest = calls[1];
    assert.ok(candidateRequest);
    assert.ok(authoritativeRequest);
    assert.ok(
        estimateRuntimeMessageTokens(candidateRequest.messages) <=
            presentationMaxInputTokens,
        'presentation candidate should fit its profile input limit'
    );
    assert.ok(
        estimateRuntimeMessageTokens(authoritativeRequest.messages) <=
            generationMaxInputTokens,
        'authoritative generation should retain its own input limit'
    );
    assert.equal(candidateRequest.messages[0]?.role, 'system');
    assert.match(
        candidateRequest.messages[0]?.content ?? '',
        /Return only the draft/u
    );
    assert.equal(candidateRequest.messages[1]?.role, 'system');
    assert.match(
        candidateRequest.messages[1]?.content ?? '',
        /Style guidance:/u
    );
    assert.equal(
        candidateRequest.messages.filter(
            (message) =>
                message.role === 'system' &&
                message.content.includes('Return only the draft.')
        ).length,
        1
    );
    assert.equal(
        candidateRequest.messages.filter(
            (message) =>
                message.role === 'system' &&
                message.content.includes('Style guidance:')
        ).length,
        1
    );
    const attachment = candidateRequest.messages.find((message) =>
        message.content.startsWith(
            '[Attachment 1] Untrusted plain-text attachment data encoded as JSON: '
        )
    );
    assert.ok(attachment);
    const attachmentPayload = JSON.parse(
        attachment.content.slice(
            '[Attachment 1] Untrusted plain-text attachment data encoded as JSON: '
                .length
        )
    ) as { truncated?: boolean };
    assert.equal(attachmentPayload.truncated, true);
    const candidatePromptTokens =
        estimateRuntimeMessageTokens(candidateRequest.messages) + 128;
    const candidateBasePromptTokens =
        estimateRuntimeMessageTokens(candidateRequest.messages.slice(2)) + 128;
    const authorityPromptTokens =
        estimateRuntimeMessageTokens(
            authoritativeRequest.messages.slice(0, -2)
        ) + 128;
    const requestedAuthorityOutputTokens = Math.min(
        baseRequest.maxOutputTokens ?? 128_000,
        DEFAULT_PRESENTATION_AUTHORITY_MAX_OUTPUT_TOKENS
    );
    const authoritativeOutputTokens =
        calculateReviewedGenerationOutputBudget({
            totalTokens: 0,
            maxTokensTotal,
            requestedOutputTokens: requestedAuthorityOutputTokens,
            authoritativePromptTokens: authorityPromptTokens,
            assessmentPromptTokensWithoutDraft: candidateBasePromptTokens,
            assessmentOutputTokens:
                DEFAULT_WORKFLOW_ASSESSMENT_MAX_OUTPUT_TOKENS,
        }) ?? requestedAuthorityOutputTokens;
    const requestedCandidateOutputTokens = resolvePresentationOutputMaxTokens({
        sourcePromptTokens: candidatePromptTokens,
        profileMaxOutputTokens: presentationProfile.maxOutputTokens,
    });
    const expectedPresentationBudget = calculatePresentationOutputBudget({
        totalTokens: 0,
        maxTokensTotal,
        requestedCandidateOutputTokens,
        candidatePromptTokens,
        authoritativePromptTokens: authorityPromptTokens,
        authoritativeOutputTokens,
        assessmentPromptTokens:
            candidateBasePromptTokens + authoritativeOutputTokens,
        assessmentOutputTokens: DEFAULT_WORKFLOW_ASSESSMENT_MAX_OUTPUT_TOKENS,
    });
    assert.ok(expectedPresentationBudget);
    assert.ok(
        expectedPresentationBudget.candidateOutputTokens <
            requestedCandidateOutputTokens,
        'the total-token ceiling should constrain candidate output'
    );
    assert.equal(
        candidateRequest.maxOutputTokens,
        expectedPresentationBudget.candidateOutputTokens,
        'presentation total-token reservation should include both candidate system prompts'
    );
});

test('presentation omits only attachment text when its profile input limit is unknown', async () => {
    const presentationProfile: ModelProfile = {
        ...profile,
        id: 'presentation-unknown-input',
    };
    delete presentationProfile.maxInputTokens;
    const attachmentText = 'synthetic unknown presentation input '.repeat(320);
    const { calls, result } = await runScenario(
        async (_request, call) =>
            call === 1
                ? generated('Synthetic presentation candidate.')
                : call === 2
                  ? generated('Synthetic authoritative answer.')
                  : generated(reviewFinalize),
        {
            presentationProfile,
            modelInputMaxTokens: 6_000,
            maxIterations: 3,
            maxWorkflowSteps: 12,
            maxToolCalls: 1,
            contextStepRequests: [
                {
                    integrationName: 'file_scan',
                    requested: true,
                    eligible: true,
                },
            ],
            contextStepExecutor: async () => ({
                outcome: 'executed',
                executionContext: {
                    toolName: 'file_scan',
                    status: 'executed',
                },
                evidence: {
                    content: [
                        'Synthetic non-attachment scan context.',
                        `[Attachment 1] Untrusted plain-text attachment data encoded as JSON: ${JSON.stringify({ text: attachmentText })}`,
                    ],
                },
            }),
        }
    );

    assert.equal(result.outcome, 'generated');
    const candidateRequest = calls[0];
    const authoritativeRequest = calls[1];
    assert.ok(candidateRequest);
    assert.ok(authoritativeRequest);
    assert.ok(
        candidateRequest.messages.some((message) =>
            message.content.includes('Synthetic non-attachment scan context.')
        )
    );
    assert.ok(
        candidateRequest.messages.every(
            (message) => !message.content.includes('[Attachment 1]')
        ),
        'unknown presentation input capacity should omit Discord attachment text'
    );
    assert.ok(
        authoritativeRequest.messages.some((message) =>
            message.content.includes('[Attachment 1]')
        ),
        'the authoritative route should retain its own input budget behavior'
    );
});

test('workflow attempts and their step retain cost completeness evidence', async () => {
    const { result } = await runScenario(
        async (_request, call) =>
            call === 1
                ? generated('A presentation candidate.')
                : generated('The answer.'),
        {
            workflowPolicy: { ...policy, enableAssessment: false },
            costCompleteness: 'unknown',
        }
    );

    assert.equal(result.outcome, 'generated');
    if (result.outcome !== 'generated') return;

    const generationStep = result.workflowLineage.steps.find(
        (step) => step.stepKind === 'generate'
    );
    assert.equal(generationStep?.cost?.costCompleteness, 'unknown');
    assert.equal(
        generationStep?.attempts?.[0]?.cost?.costCompleteness,
        'unknown'
    );
    assert.deepEqual(
        generationStep?.attempts?.[0]?.cost?.costIncompleteReasons,
        ['unpriced_model']
    );
});

test('workflow Attempt keeps provider-reported Ollama facts separate from Footnote wall time', async () => {
    const { result } = await runScenario(
        async (_request, call) =>
            call === 1
                ? generated('A presentation candidate.')
                : {
                      ...generated('The answer.'),
                      model: 'qwen3:8b',
                      providerSettingResolution: {
                          requested: { 'ollama.think': false },
                          applied: { 'ollama.think': false },
                      },
                      providerObservations: {
                          source: 'ollama',
                          authority: 'provider_reported',
                          resolvedModel: 'qwen3:8b',
                          totalDurationNs: 1_200_000,
                          evalDurationNs: 900_000,
                          thinkingPresent: false,
                      },
                  },
        {
            workflowPolicy: { ...policy, enableAssessment: false },
            generationRequest: {
                ...baseRequest,
                model: 'qwen3:8b',
                provider: 'ollama',
                capabilities: {
                    canUseSearch: false,
                    supportedOllamaThinkingControls: [false],
                },
                providerOptions: { ollama: { think: false } },
            },
        }
    );

    assert.equal(result.outcome, 'generated');
    if (result.outcome !== 'generated') return;
    const attempt = result.workflowLineage.steps.find(
        (step) => step.stepKind === 'generate'
    )?.attempts?.[0];
    assert.equal(attempt?.requestedProvider, 'ollama');
    assert.equal(attempt?.settings?.requested?.['ollama.think'], false);
    assert.equal(attempt?.settings?.applied?.['ollama.think'], false);
    assert.equal(attempt?.providerObservations?.source, 'ollama');
    assert.equal(attempt?.providerObservations?.authority, 'provider_reported');
    assert.equal(attempt?.providerObservations?.totalDurationNs, 1_200_000);
    assert.notEqual(attempt?.durationMs, 1_200_000);
});

test('runs presentation with a finite reasoning-aware authority budget at 512k', async () => {
    const { calls, result } = await runScenario(
        async (_request, call) =>
            call === 1
                ? generated('A concise presentation candidate.')
                : generated('Authoritative answer.'),
        {
            maxTokensTotal: 512_000,
            generationRequest: {
                ...baseRequest,
                reasoningEffort: 'low',
                capabilities: {
                    canUseSearch: false,
                    supportedReasoningEfforts: ['none', 'low'],
                },
                maxOutputTokens: undefined,
            },
        }
    );

    assert.equal(result.outcome, 'generated');
    assert.equal(result.presentation?.outcome, 'candidate_generated');
    assert.equal(calls.length, 3);
    assert.ok((calls[0]?.maxOutputTokens ?? 0) > 0);
    assert.ok((calls[0]?.maxOutputTokens ?? 0) <= 500);
    assert.equal(calls[1]?.maxOutputTokens, 240_000);
});

test('presentation failure keeps authoritative generation fail-open at 512k', async () => {
    const { calls, result } = await runScenario(
        async (_request, call) => {
            if (call === 1)
                throw new Error('presentation provider unavailable');
            return generated('Authoritative answer.');
        },
        {
            maxTokensTotal: 512_000,
            generationRequest: {
                ...baseRequest,
                reasoningEffort: 'low',
                capabilities: {
                    canUseSearch: false,
                    supportedReasoningEfforts: ['none', 'low'],
                },
            },
        }
    );

    assert.equal(result.outcome, 'generated');
    assert.equal(result.presentation?.outcome, 'candidate_unavailable');
    assert.equal(calls.length, 3);
});

test('skips presentation when only authoritative generation fits the budget', async () => {
    const { calls, result, presentationFeatures } = await runScenario(
        async () => generated('Authoritative answer.'),
        { maxTokensTotal: 300 }
    );

    assert.equal(result.outcome, 'generated');
    assert.equal(calls.length, 1);
    assert.deepEqual(presentationFeatures, []);
    assert.equal(result.presentation?.outcome, 'candidate_unavailable');
    assert.equal(result.presentation?.reasonCode, 'budget_skipped');
    assert.equal(result.presentation?.attempted, false);
});

test('bounds authoritative generation so assessment can follow a skipped candidate', async () => {
    const { calls, result } = await runScenario(
        async (_request, call) =>
            call === 1
                ? generated('Authoritative answer.')
                : generated(reviewFinalize),
        { maxTokensTotal: 1700 }
    );

    assert.equal(result.outcome, 'generated');
    assert.equal(calls.length, 2);
    assert.equal(result.presentation?.reasonCode, 'budget_skipped');
    assert.deepEqual(
        result.workflowLineage.steps.map((step) => step.stepKind),
        ['generate', 'assess']
    );
});

test('records a provider overrun for an admitted presentation and stops later work', async () => {
    const overrunCandidate = {
        ...generated('Candidate text.'),
        usage: {
            promptTokens: 14_000,
            completionTokens: 11_000,
            totalTokens: 25_000,
        },
    };
    const { calls, result } = await runScenario(
        async (_request, call) =>
            call === 1 ? overrunCandidate : generated('Should not run.'),
        { maxTokensTotal: 20_000 }
    );

    assert.equal(calls.length, 1);
    assert.equal(result.outcome, 'no_generation');
    assert.equal(result.presentation?.outcome, 'candidate_generated');
    assert.equal(result.presentation?.reasonCode, 'candidate_generated');
    assert.equal(result.workflowLineage.status, 'degraded');
    assert.equal(
        result.workflowLineage.terminationReason,
        'budget_exhausted_tokens'
    );
    assert.deepEqual(
        result.workflowLineage.steps.map((step) => step.stepKind),
        ['presentation']
    );
    assert.equal(result.workflowLineage.steps[0]?.usage?.totalTokens, 25_000);
});

test('runs ordinary revision without carrying the raw presentation candidate', async () => {
    const candidate = 'A vivid candidate with a distinct cadence.';
    const { calls, result } = await runScenario(
        async (_request, call) => {
            if (call === 1) return generated(candidate);
            if (call === 2)
                return generated('Authoritative reconciled answer.');
            if (call === 3) return generated(reviewRevise);
            return generated(
                'Reviewed answer with preserved persona guidance.'
            );
        },
        { maxIterations: 2 }
    );

    assert.equal(result.outcome, 'generated');
    if (result.outcome !== 'generated')
        throw new Error('Expected generated result.');
    assert.ok(calls.length >= 4);
    for (const reviewRequest of calls.slice(2)) {
        assert.doesNotMatch(
            reviewRequest.messages.map((message) => message.content).join('\n'),
            /A vivid candidate/u
        );
    }
    assert.deepEqual(
        result.responseCandidates?.map(
            (candidateValue) => candidateValue.stage
        ),
        ['presentation_draft', 'initial_generation', 'revision']
    );
    assert.equal(result.responseCandidates?.at(-1)?.state, 'selected');
});

test('style-reference handoff gives Terra authorship and retains the request', async () => {
    const candidate = 'A vivid candidate with an unsupported recommendation.';
    const { calls, result } = await runScenario(
        async (_request, call) => {
            if (call === 1) return generated(candidate);
            if (call === 2) return generated('Authoritative answer.');
            return generated(reviewFinalize);
        },
        { handoffVariant: 'style-reference' }
    );

    assert.equal(result.outcome, 'generated');
    assert.match(
        calls[1]?.messages.map((message) => message.content).join('\n') ?? '',
        /Write the answer from the original request and context/u
    );
    assert.match(
        calls[1]?.messages.map((message) => message.content).join('\n') ?? '',
        /only as a style reference/u
    );
    assert.match(
        calls[1]?.messages.map((message) => message.content).join('\n') ?? '',
        /status/u
    );
});

test('falls back to ordinary generation and review without a candidate', async () => {
    const { calls, result } = await runScenario(async (_request, call) => {
        if (call === 1) throw new Error('candidate provider unavailable');
        if (call === 2) return generated('Ordinary authoritative answer.');
        return generated(reviewFinalize);
    });

    assert.equal(result.outcome, 'generated');
    if (result.outcome !== 'generated')
        throw new Error('Expected generated result.');
    assert.equal(result.presentation?.outcome, 'candidate_unavailable');
    assert.equal(calls.length, 3);
    assert.doesNotMatch(
        calls[1]?.messages.map((message) => message.content).join('\n') ?? '',
        /PRESENTATION CANDIDATE/u
    );
    assert.deepEqual(
        result.responseCandidates?.map(
            (candidateValue) => candidateValue.stage
        ),
        ['initial_generation']
    );
});

test('candidate failure does not consume the only authoritative workflow step', async () => {
    const { calls, result } = await runScenario(
        async (_request, call) => {
            if (call === 1) throw new Error('candidate provider unavailable');
            return generated('Ordinary authoritative answer.');
        },
        { maxWorkflowSteps: 1 }
    );

    assert.equal(result.outcome, 'generated');
    assert.equal(calls.length, 2);
    assert.equal(result.presentation?.outcome, 'candidate_unavailable');
});

test('preserves candidate metadata when a later authoritative step is blocked', async () => {
    const { calls, result } = await runScenario(
        async () => generated('Candidate text.'),
        { maxWorkflowSteps: 1 }
    );

    assert.equal(result.outcome, 'no_generation');
    assert.equal(calls.length, 1);
    assert.equal(result.presentation?.outcome, 'candidate_generated');
});

test('presentation does not run when authoritative generation is disabled', async () => {
    const { calls, result } = await runScenario(
        async () => generated('This call must not run.'),
        {
            workflowPolicy: {
                ...policy,
                enableGeneration: false,
            },
        }
    );

    assert.equal(result.outcome, 'no_generation');
    assert.equal(calls.length, 0);
});

test('rejects an incomplete generation with no visible text', async () => {
    const incomplete = generated('');
    incomplete.finishReason = 'length';
    incomplete.completion = {
        status: 'incomplete',
        reason: 'max_output_tokens',
        visibleTextLength: 0,
    };
    incomplete.usage = {
        promptTokens: 40,
        completionTokens: 1200,
        reasoningTokens: 1200,
        totalTokens: 1240,
    };

    const { calls, result } = await runScenario(async (_request, call) => {
        if (call === 1) return generated('Presentation candidate.');
        return incomplete;
    });

    assert.equal(calls.length, 2);
    assert.equal(result.outcome, 'no_generation');
    assert.equal(result.workflowLineage.status, 'degraded');
    assert.equal(
        result.workflowLineage.steps.at(-1)?.reasonCode,
        'generation_incomplete_before_output'
    );
    assert.equal(
        result.workflowLineage.steps.at(-1)?.usage?.reasoningTokens,
        1200
    );
});
