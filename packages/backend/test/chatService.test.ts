/**
 * @description: Covers backend cost recording in the shared chat service.
 * @footnote-scope: test
 * @footnote-module: ChatServiceTests
 * @footnote-risk: medium - Missing tests could let backend chat stop recording usage silently.
 * @footnote-ethics: medium - Cost accounting is part of responsible backend AI operation.
 */
import test from 'node:test';
import { textUsageCostCases } from './fixtures/textUsageCostCases.js';
import assert from 'node:assert/strict';

import type {
    GenerationRequest,
    GenerationResult,
    GenerationRuntime,
} from '@footnote/agent-runtime';
import {
    createVoltAgentRuntime,
    GenerationRuntimeError,
} from '@footnote/agent-runtime';
import type { ModelProfile } from '@footnote/contracts';
import type { ResponseMetadata, StepRecord } from '@footnote/contracts/policy';
import { ResponseMetadataSchema } from '@footnote/contracts/web';
import { createMetadata } from './fixtures/responseMetadataFixture.js';
import {
    buildResponseMetadata,
    type ResponseMetadataRetrievalContext,
    type ResponseMetadataRuntimeContext,
} from '../src/services/responseMetadata.js';
import {
    createChatService,
    pickProjectContextMetadata,
} from '../src/services/chatService.js';
import type { ContextStepResult } from '@footnote/contracts/policy';
import { resolveExecutionContract } from '../src/services/executionContractResolver.js';
import {
    createScopeOwnershipValidatorFromTenancyService,
    StubTrustGraphEvidenceAdapter,
    TrustGraphOwnershipValidationPolicy,
} from '../src/services/executionContractTrustGraph/index.js';
import type { BackendLLMCostRecord } from '../src/services/llmCostRecorder.js';
import type { RunBoundedReviewWorkflowResult } from '../src/services/workflowCore/reviewedChatWorkflow.js';
import { runBoundedReviewWorkflow } from '../src/services/workflowCore/reviewedChatWorkflow.js';
import type { ConversationContextEnvelope } from '../src/services/conversationContextService.js';
import { createProviderAvailabilityStore } from '../src/services/providerAvailability.js';
import { buildServiceSections } from '../src/config/sections/services.js';
import { createFileScanningContextStepExecutor } from '../src/services/contextIntegrations/fileScanning/fileScanningContextStepExecutor.js';
import { projectTraceMetadataForDisplay } from '../src/storage/traces/traceDisplayProjection.js';

const createRuntime = (
    overrides: Partial<GenerationResult> = {}
): GenerationRuntime => ({
    kind: 'test-runtime',
    async generate() {
        return {
            text: 'chat response',
            model: 'gpt-5-mini',
            usage: {
                promptTokens: 120,
                completionTokens: 80,
                totalTokens: 200,
            },
            provenance: 'Inferred',
            citations: [],
            ...overrides,
        };
    },
});

const TEST_TIMESTAMP = new Date('2026-04-04T00:00:00.000Z').toISOString();
const TEST_CONTEXT_ENVELOPE: ConversationContextEnvelope = {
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

const projectContextStep = (metadata: unknown): ContextStepResult => ({
    outcome: 'executed',
    executionContext: {
        toolName: 'project_context',
        status: 'executed',
    },
    integrationContext: {
        kind: 'project_context',
        version: 'v1',
        payload: { metadata },
    },
});

test('pickProjectContextMetadata validates valid and malformed payloads', () => {
    const valid = {
        repository: 'footnote-ai/footnote',
        provider: 'openai',
        model: 'text-embedding-3-small',
        chunkerVersion: 1,
        indexVersion: 1,
        requestedCategories: ['current_state'],
        returnedCounts: { current_state: 1 },
        maxChunks: 200,
        topKPerCategory: 5,
        status: 'current',
        reasonCodes: [],
    };
    assert.deepEqual(
        pickProjectContextMetadata([projectContextStep(valid)]),
        valid
    );
    assert.equal(
        pickProjectContextMetadata([
            projectContextStep({ ...valid, unexpected: true }),
        ]),
        undefined
    );
    assert.equal(
        pickProjectContextMetadata([
            projectContextStep({ ...valid, returnedCounts: 'invalid' }),
        ]),
        undefined
    );
});

test('createChatService records backend token usage and estimated cost', async () => {
    const usageRecords: BackendLLMCostRecord[] = [];
    const chatService = createChatService({
        generationRuntime: createRuntime(),
        storeTrace: async () => undefined,
        buildResponseMetadata: () => createMetadata(),
        defaultModel: 'gpt-5-mini',
        recordUsage: (record) => {
            usageRecords.push(record);
        },
        chatWorkflowConfig: {
            modeId: 'balanced',
            reviewLoopEnabled: true,
            maxIterations: 2,
            maxDurationMs: 15000,
        },
    });

    const response = await chatService.runChat({
        question: 'What changed?',
    });

    assert.equal(response.action, 'message');
    assert.equal(response.message, 'chat response');
    assert.equal(response.answerProvenanceEligible, true);
    assert.ok(usageRecords.length >= 1);
    assert.equal(usageRecords[0].feature, 'chat');
    assert.equal(usageRecords[0].model, 'gpt-5-mini');
    assert.equal(usageRecords[0].promptTokens, 120);
    assert.equal(usageRecords[0].completionTokens, 80);
    assert.equal(usageRecords[0].totalTokens, 200);
    assert.equal(usageRecords[0].inputCostUsd, 0.00003);
    assert.equal(usageRecords[0].outputCostUsd, 0.00016);
    assert.equal(usageRecords[0].totalCostUsd, 0.00019);
});

test('chat generation records incomplete usage without claiming a complete zero estimate', async () => {
    for (const reviewed of [false, true]) {
        for (const [
            usage,
            model,
            completeness,
            expectedCost,
        ] of textUsageCostCases) {
            const records: BackendLLMCostRecord[] = [];
            const response = await createChatService({
                generationRuntime: createRuntime({ usage, model }),
                defaultModel: model,
                storeTrace: async () => undefined,
                buildResponseMetadata,
                recordUsage: (record) => records.push(record),
                chatWorkflowConfig: {
                    modeId: reviewed ? 'balanced' : 'express',
                    reviewLoopEnabled: reviewed,
                    maxIterations: 0,
                    maxDurationMs: 15_000,
                },
                runReviewWorkflow: (input) =>
                    runBoundedReviewWorkflow({
                        ...input,
                        workflowPolicy: {
                            ...input.workflowPolicy,
                            enableAssessment: false,
                        },
                        stepRoutingChainSet: undefined,
                    }),
            }).runChat({ question: 'What changed?' });

            assert.equal(response.action, 'message');
            assert.equal(records.length, 1);
            assert.equal(records[0].totalCostUsd, expectedCost);
            assert.equal(records[0].costCompleteness, completeness);
            assert.deepEqual(
                records[0].costIncompleteReasons,
                completeness === 'complete'
                    ? []
                    : [
                          completeness === 'unknown'
                              ? 'unpriced_model'
                              : 'provider_usage_unavailable',
                      ]
            );
            if (reviewed && response.action === 'message') {
                const step = response.metadata.workflow?.steps.find(
                    (step) => step.stepKind === 'generate'
                );
                assert.equal(step?.cost?.costCompleteness, completeness);
                assert.equal(
                    step?.attempts?.[0]?.cost?.costCompleteness,
                    completeness
                );
                assert.equal(step?.cost?.totalCostUsd, expectedCost);
            }
        }
    }
});

test('routed generation keeps missing usage partial through fallback without double counting', async () => {
    const profiles: ModelProfile[] = ['gpt-5-mini', 'gpt-5.6-terra'].map(
        (model) => ({
            id: model,
            description: model,
            provider: 'openai',
            providerModel: model,
            enabled: true,
            tierBindings: [],
            maxOutputTokens: 2000,
            capabilities: {
                canUseSearch: false,
                supportedReasoningEfforts: ['none'],
            },
        })
    );
    const records: BackendLLMCostRecord[] = [];
    let calls = 0;
    const response = await createChatService({
        defaultModel: 'gpt-5-mini',
        generationRuntime: {
            kind: 'test-runtime',
            async generate(request) {
                calls += 1;
                return calls === 1
                    ? {
                          text: '',
                          model: request.model,
                          completion: {
                              status: 'incomplete',
                              reason: 'max_output_tokens',
                              visibleTextLength: 0,
                          },
                      }
                    : {
                          text: 'A complete answer.',
                          model: request.model,
                          usage: {
                              promptTokens: 2000,
                              cachedInputTokens: 1000,
                              cacheWriteTokens: 0,
                              completionTokens: 100,
                              reasoningTokens: 64,
                              totalTokens: 2100,
                          },
                          upstreamAttribution: {
                              upstreamReportedCostUsd: 0.42,
                          },
                      };
            },
        },
        storeTrace: async () => undefined,
        buildResponseMetadata,
        recordUsage: (record) => records.push(record),
        chatWorkflowConfig: {
            modeId: 'balanced',
            reviewLoopEnabled: true,
            maxIterations: 0,
            maxDurationMs: 15_000,
        },
        runReviewWorkflow: (input) =>
            runBoundedReviewWorkflow({
                ...input,
                workflowPolicy: {
                    ...input.workflowPolicy,
                    enableAssessment: false,
                },
                stepRoutingChainSet: {
                    enabledProfilesById: new Map(
                        profiles.map((profile) => [profile.id, profile])
                    ),
                    generateCandidates: profiles.map((profile) => ({
                        profileId: profile.id,
                        chooseOneUsed: false,
                    })),
                    assessCandidates: [],
                },
            }),
    }).runChat({ question: 'Reply briefly.' });
    assert.equal(response.action, 'message');
    if (response.action !== 'message') return;
    assert.equal(response.message, 'A complete answer.');
    assert.equal(calls, 2);
    assert.equal(records.length, 2);
    assert.equal(records[0].costCompleteness, 'partial');
    assert.equal(records[1].costCompleteness, 'complete');
    assert.equal(records[1].cachedInputTokens, 1000);
    assert.equal(records[1].cacheWriteTokens, 0);
    const step = response.metadata.workflow?.steps.find(
        (step) => step.stepKind === 'generate'
    );
    assert.equal(step?.cost?.costCompleteness, 'partial');
    assert.ok(Math.abs((step?.cost?.totalCostUsd ?? 0) - 0.0017) < 1e-12);
    const attempts = step?.attempts?.[0]?.routingAttempts;
    assert.equal(attempts?.length, 2);
    assert.equal(attempts?.[0].cost?.costCompleteness, 'partial');
    assert.equal(attempts?.[0].usage, undefined);
    assert.equal(attempts?.[1].cost?.costCompleteness, 'complete');
    assert.equal(attempts?.[1].usage?.reasoningTokens, 64);
});

test('web chat issues a publication capability bound to the delivered answer', async () => {
    let storedAnswer: string | undefined;
    let storedPublicationToken: string | undefined;
    const chatService = createChatService({
        generationRuntime: createRuntime({
            text: '  Delivered, normalized answer.  ',
        }),
        storeTrace: async (_metadata, _candidates, publicationSource) => {
            storedAnswer = publicationSource?.answer;
            storedPublicationToken = publicationSource?.publicationToken;
        },
        buildResponseMetadata: () => createMetadata(),
        defaultModel: 'gpt-5-mini',
        chatWorkflowConfig: {
            modeId: 'balanced',
            reviewLoopEnabled: true,
            maxIterations: 2,
            maxDurationMs: 15000,
        },
    });

    const response = await chatService.runChat({ question: 'Share this?' });

    assert.equal(response.action, 'message');
    if (response.action !== 'message') return;
    assert.match(response.publicationToken ?? '', /^[A-Za-z0-9_-]{43}$/u);
    assert.equal(storedAnswer, response.message.trim());
    assert.equal(storedPublicationToken, response.publicationToken);
});

test('web chat does not return a publication capability before source persistence succeeds', async () => {
    let finishStorage: (() => void) | undefined;
    let storageStarted = false;
    const storageGate = new Promise<void>((resolve) => {
        finishStorage = resolve;
    });
    const chatService = createChatService({
        generationRuntime: createRuntime(),
        storeTrace: async () => {
            storageStarted = true;
            await storageGate;
        },
        buildResponseMetadata: () => createMetadata(),
        defaultModel: 'gpt-5-mini',
        recordUsage: () => undefined,
        chatWorkflowConfig: {
            modeId: 'balanced',
            reviewLoopEnabled: true,
            maxIterations: 2,
            maxDurationMs: 15000,
        },
    });

    const responsePromise = chatService.runChat({ question: 'Publish?' });
    for (let attempt = 0; attempt < 20 && !storageStarted; attempt += 1) {
        await new Promise<void>((resolve) => setImmediate(resolve));
    }
    assert.equal(storageStarted, true);

    let responseReady = false;
    void responsePromise.then(() => {
        responseReady = true;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(responseReady, false);

    finishStorage?.();
    const response = await responsePromise;
    assert.equal(response.action, 'message');
    if (response.action === 'message') {
        assert.match(response.publicationToken ?? '', /^[A-Za-z0-9_-]{43}$/u);
    }
});

test('web chat still delivers its answer when publication-source storage fails', async () => {
    const chatService = createChatService({
        generationRuntime: createRuntime(),
        storeTrace: async () => {
            throw new Error('isolated persistence failure');
        },
        buildResponseMetadata: () => createMetadata(),
        defaultModel: 'gpt-5-mini',
        recordUsage: () => undefined,
    });

    const response = await chatService.runChat({ question: 'Still answer?' });

    assert.equal(response.action, 'message');
    if (response.action === 'message') {
        assert.equal(response.message, 'chat response');
        assert.equal(response.publicationToken, undefined);
    }
});

test('runChatMessages normalizes Discord output at the backend boundary', async () => {
    const chatService = createChatService({
        generationRuntime: {
            kind: 'test-runtime',
            async generate() {
                return {
                    text: 'Ari: Current answer.',
                    model: 'gpt-5-mini',
                    usage: {
                        promptTokens: 10,
                        completionTokens: 5,
                        totalTokens: 15,
                    },
                    provenance: 'Inferred',
                    citations: [],
                };
            },
        },
        storeTrace: async () => undefined,
        buildResponseMetadata: () => createMetadata(),
        defaultModel: 'gpt-5-mini',
        recordUsage: () => undefined,
        chatWorkflowConfig: {
            modeId: 'fast',
            reviewLoopEnabled: false,
            maxIterations: 0,
            maxDurationMs: 15000,
        },
    });

    const response = await chatService.runChatMessages({
        messages: [
            { role: 'assistant', content: 'Ari: Earlier answer.' },
            { role: 'user', content: 'Continue.' },
        ],
        conversationSnapshot: 'Continue.',
        outputBoundary: {
            surface: 'discord',
            assistantIdentity: {
                displayName: 'Ari Vendor',
                mentionAliases: ['Ari'],
            },
            preserveLeadingBotLabel: false,
        },
    });

    assert.equal(response.message, 'Current answer.');
});

test('runChat surfaces a controlled message when reasoning exhausts output before visible text', async () => {
    let capturedGeneration:
        | NonNullable<
              ResponseMetadataRuntimeContext['executionContext']
          >['generation']
        | undefined;
    const chatService = createChatService({
        generationRuntime: createRuntime({
            text: '',
            completion: {
                status: 'incomplete',
                reason: 'max_output_tokens',
                visibleTextLength: 0,
            },
            finishReason: 'length',
            usage: {
                promptTokens: 2400,
                completionTokens: 1200,
                reasoningTokens: 1200,
                totalTokens: 3600,
            },
        }),
        storeTrace: async () => undefined,
        buildResponseMetadata: (_generationMetadata, runtimeContext) => {
            capturedGeneration = runtimeContext.executionContext?.generation;
            return createMetadata();
        },
        defaultModel: 'gpt-5.6-terra',
        recordUsage: () => undefined,
        chatWorkflowConfig: {
            modeId: 'express',
            reviewLoopEnabled: false,
            maxIterations: 0,
            maxDurationMs: 15000,
        },
    });

    const response = await chatService.runChat({
        question: 'Explain this briefly.',
    });

    assert.equal(
        response.action === 'message' ? response.message : undefined,
        'I could not complete a response within the model generation budget. Please try again.'
    );
    assert.equal(
        response.action === 'message'
            ? response.answerProvenanceEligible
            : undefined,
        false
    );
    assert.deepEqual(capturedGeneration?.completion, {
        status: 'incomplete',
        reason: 'max_output_tokens',
        visibleTextLength: 0,
    });
    assert.equal(capturedGeneration?.status, 'failed');
    assert.equal(capturedGeneration?.finishReason, 'length');
    assert.equal(
        capturedGeneration?.reasonCode,
        'generation_incomplete_before_output'
    );
});

test('runChat surfaces a controlled message when a provider reports empty completed text', async () => {
    const chatService = createChatService({
        generationRuntime: createRuntime({
            text: '',
            completion: {
                status: 'completed',
                visibleTextLength: 0,
            },
            finishReason: 'stop',
        }),
        storeTrace: async () => undefined,
        buildResponseMetadata,
        defaultModel: 'deepseek-v4-flash-0731',
        recordUsage: () => undefined,
        chatWorkflowConfig: {
            modeId: 'express',
            reviewLoopEnabled: false,
            maxIterations: 0,
            maxDurationMs: 15000,
        },
    });

    const response = await chatService.runChat({
        question: 'Reply briefly.',
    });

    assert.equal(
        response.action === 'message' ? response.message : undefined,
        'I could not complete a response within the model generation budget. Please try again.'
    );
    assert.equal(
        response.action === 'message'
            ? response.answerProvenanceEligible
            : undefined,
        false
    );
});

test('runChat preserves rejected direct routing attempts in response metadata', async () => {
    let calls = 0;
    let traceMetadata: ResponseMetadata | undefined;
    const chatService = createChatService({
        generationRuntime: {
            kind: 'test-runtime',
            async generate(request) {
                calls += 1;
                return calls === 1
                    ? {
                          text: '\u200B\u2060\u00AD',
                          model: request.model,
                          finishReason: 'stop',
                          completion: {
                              status: 'completed' as const,
                              visibleTextLength: 3,
                          },
                          usage: {
                              promptTokens: 10,
                              completionTokens: 2,
                              totalTokens: 12,
                          },
                          provenance: 'Inferred' as const,
                          citations: [],
                      }
                    : {
                          text: 'direct fallback response',
                          model: request.model,
                          finishReason: 'stop',
                          completion: {
                              status: 'completed' as const,
                              visibleTextLength: 24,
                          },
                          usage: {
                              promptTokens: 10,
                              completionTokens: 4,
                              totalTokens: 14,
                          },
                          provenance: 'Inferred' as const,
                          citations: [],
                      };
            },
        },
        storeTrace: async (metadata) => {
            traceMetadata = metadata;
        },
        buildResponseMetadata,
        defaultModel: 'gpt-5-mini',
        recordUsage: () => undefined,
        chatWorkflowConfig: {
            modeId: 'express',
            reviewLoopEnabled: false,
            maxIterations: 0,
            maxDurationMs: 15000,
        },
    });

    const response = await chatService.runChat({
        question: 'Reply briefly.',
    });

    assert.equal(response.action, 'message');
    assert.equal(response.message, 'direct fallback response');
    assert.equal(response.answerProvenanceEligible, true);
    assert.equal(calls, 2);
    const generation = response.metadata.execution?.find(
        (event) => event.kind === 'generation'
    );
    assert.ok(generation?.kind === 'generation');
    assert.equal(generation.routingChainAttempts?.length, 2);
    assert.equal(
        generation.routingChainAttempts?.[0]?.reasonCode,
        'generation_empty_output'
    );
    assert.equal(generation.routingChainAttempts?.[1]?.status, 'executed');
    assert.doesNotThrow(() => ResponseMetadataSchema.parse(response.metadata));
    assert.deepEqual(
        traceMetadata?.execution?.find((event) => event.kind === 'generation'),
        generation
    );
});

test('runChat rejects partial text when the provider reports incomplete generation', async () => {
    let capturedGeneration:
        | NonNullable<
              ResponseMetadataRuntimeContext['executionContext']
          >['generation']
        | undefined;
    const chatService = createChatService({
        generationRuntime: createRuntime({
            text: 'unfinished answer',
            completion: {
                status: 'incomplete',
                reason: 'max_output_tokens',
                visibleTextLength: 17,
            },
            finishReason: 'length',
            usage: {
                promptTokens: 2400,
                completionTokens: 1200,
                reasoningTokens: 1200,
                totalTokens: 3600,
            },
        }),
        storeTrace: async () => undefined,
        buildResponseMetadata: (_generationMetadata, runtimeContext) => {
            capturedGeneration = runtimeContext.executionContext?.generation;
            return createMetadata();
        },
        defaultModel: 'gpt-5.6-terra',
        recordUsage: () => undefined,
        chatWorkflowConfig: {
            modeId: 'express',
            reviewLoopEnabled: false,
            maxIterations: 0,
            maxDurationMs: 15000,
        },
    });

    const response = await chatService.runChat({
        question: 'Explain this briefly.',
    });

    assert.equal(
        response.action === 'message' ? response.message : undefined,
        'I could not complete a response within the model generation budget. Please try again.'
    );
    assert.equal(capturedGeneration?.status, 'failed');
    assert.equal(
        capturedGeneration?.reasonCode,
        'generation_incomplete_before_output'
    );
});

test('runChat preserves balanced persona guidance for direct generation', async () => {
    let capturedMessages: string[] = [];
    const chatService = createChatService({
        generationRuntime: {
            kind: 'test-runtime',
            async generate(request) {
                capturedMessages = request.messages.map((message) =>
                    String(message.content)
                );
                return {
                    text: 'direct chat response',
                    model: 'gpt-5-mini',
                    provenance: 'Inferred',
                    citations: [],
                };
            },
        },
        storeTrace: async () => undefined,
        buildResponseMetadata: () => createMetadata(),
        defaultModel: 'gpt-5-mini',
        recordUsage: () => undefined,
        chatWorkflowConfig: {
            modeId: 'express',
            reviewLoopEnabled: false,
            maxIterations: 0,
            maxDurationMs: 15000,
        },
    });

    const response = await chatService.runChat({
        question: 'What changed?',
    });

    assert.equal(response.action, 'message');
    assert.match(
        capturedMessages[1] ?? '',
        /Persona expression strength: balanced/u
    );
});

test('createChatService passes the effective model to response metadata building', async () => {
    let capturedRuntimeContextModelVersion: string | null = null;

    const chatService = createChatService({
        generationRuntime: createRuntime({
            model: 'gpt-5.1',
            usage: {
                promptTokens: 12,
                completionTokens: 8,
                totalTokens: 20,
            },
        }),
        storeTrace: async () => undefined,
        buildResponseMetadata: (_generationMetadata, runtimeContext) => {
            capturedRuntimeContextModelVersion = runtimeContext.modelVersion;
            return createMetadata();
        },
        defaultModel: 'gpt-5-mini',
        recordUsage: () => undefined,
    });

    await chatService.runChat({
        question: 'What changed?',
    });

    assert.equal(capturedRuntimeContextModelVersion, 'gpt-5.1');
});

test('createChatService preserves the caller-requested model when the runtime omits one', async () => {
    const usageRecords: BackendLLMCostRecord[] = [];
    let capturedRuntimeContextModelVersion: string | null = null;

    const chatService = createChatService({
        generationRuntime: createRuntime({
            model: undefined,
            usage: {
                promptTokens: 12,
                completionTokens: 8,
                totalTokens: 20,
            },
        }),
        storeTrace: async () => undefined,
        buildResponseMetadata: (_generationMetadata, runtimeContext) => {
            capturedRuntimeContextModelVersion = runtimeContext.modelVersion;
            return createMetadata();
        },
        defaultModel: 'gpt-5-mini',
        recordUsage: (record) => {
            usageRecords.push(record);
        },
        chatWorkflowConfig: {
            modeId: 'balanced',
            reviewLoopEnabled: true,
            maxIterations: 2,
            maxDurationMs: 15000,
        },
    });

    await chatService.runChatMessages({
        messages: [{ role: 'user', content: 'What changed?' }],
        conversationSnapshot: 'What changed?',
        model: 'gpt-5.1',
    });

    assert.equal(capturedRuntimeContextModelVersion, 'gpt-5.1');
    assert.ok(usageRecords.length >= 1);
    assert.equal(usageRecords[0].model, 'gpt-5.1');
});

test('runChatMessages preserves runtime-reported model in workflow generation execution metadata', async () => {
    let capturedRuntimeContextModelVersion: string | null = null;
    let capturedGenerationExecutionModel: string | undefined;
    let capturedGenerationExecutionProfileId: string | undefined;
    let capturedGenerationExecutionProvider: string | undefined;
    let capturedGenerationExecutionUpstreamAttribution:
        | NonNullable<
              NonNullable<
                  ResponseMetadataRuntimeContext['executionContext']
              >['generation']
          >['upstreamAttribution']
        | undefined;
    let capturedWorkflowGenerationProfileId: string | undefined;
    let capturedGenerationMetadataUsage:
        | import('@footnote/contracts/policy').GenerationExecutionUsage
        | undefined;
    let capturedGenerationExecutionUsage:
        | import('@footnote/contracts/policy').GenerationExecutionUsage
        | undefined;

    const chatService = createChatService({
        generationRuntime: createRuntime(),
        storeTrace: async () => undefined,
        buildResponseMetadata: (generationMetadata, runtimeContext) => {
            capturedGenerationMetadataUsage = generationMetadata.usage;
            capturedRuntimeContextModelVersion = runtimeContext.modelVersion;
            capturedGenerationExecutionModel =
                runtimeContext.executionContext?.generation?.model;
            capturedGenerationExecutionUsage =
                runtimeContext.executionContext?.generation?.usage;
            capturedGenerationExecutionProfileId =
                runtimeContext.executionContext?.generation?.profileId;
            capturedGenerationExecutionProvider =
                runtimeContext.executionContext?.generation?.provider;
            capturedGenerationExecutionUpstreamAttribution =
                runtimeContext.executionContext?.generation
                    ?.upstreamAttribution;
            capturedWorkflowGenerationProfileId =
                typeof runtimeContext.workflow?.steps[0]?.outcome.signals
                    ?.routedProfileId === 'string'
                    ? runtimeContext.workflow.steps[0].outcome.signals
                          .routedProfileId
                    : undefined;
            return createMetadata();
        },
        defaultModel: 'gpt-5-mini',
        recordUsage: () => undefined,
        chatWorkflowConfig: {
            modeId: 'grounded',
            reviewLoopEnabled: true,
            maxIterations: 2,
            maxDurationMs: 15000,
        },
        runReviewWorkflow: async (input) =>
            ({
                outcome: 'generated',
                generationResult: {
                    text: 'workflow response',
                    model: 'openai/gpt-5-mini-2026-05-01',
                    upstreamAttribution: {
                        inferenceProvider: 'openrouter',
                        resolvedModel: 'openai/gpt-5-mini-2026-05-01',
                        routingAttempt: 1,
                        routingAttemptCount: 1,
                    },
                    usage: {
                        promptTokens: 10,
                        cachedInputTokens: 4,
                        cacheWriteTokens: 2,
                        completionTokens: 5,
                        totalTokens: 15,
                    },
                    provenance: 'Inferred',
                    citations: [],
                },
                workflowLineage: {
                    workflowId: 'wf_runtime_model',
                    workflowName: input.workflowConfig.workflowName,
                    status: 'completed',
                    terminationReason: 'goal_satisfied',
                    stepCount: 1,
                    maxSteps: 3,
                    maxDurationMs: input.workflowConfig.maxDurationMs,
                    steps: [
                        {
                            stepId: 'step_generate',
                            stepKind: 'generate',
                            attempt: 1,
                            startedAt: new Date().toISOString(),
                            finishedAt: new Date().toISOString(),
                            durationMs: 1,
                            outcome: {
                                status: 'executed',
                                summary: 'Generated workflow response.',
                                signals: {
                                    routedProfileId: 'openrouter-text-profile',
                                    routedProvider: 'openrouter',
                                },
                            },
                        },
                    ],
                },
                planContinuation: {
                    continuation: 'continue_message',
                    messagesWithHints: input.messagesWithHints,
                    generationRequest: input.generationRequest,
                    conversationSnapshot: 'workflow response snapshot',
                    contextEnvelope: input.contextEnvelope,
                    plannerSummary: {
                        executionPlan: {
                            action: 'message',
                            modality: 'text',
                            safetyTier: 'Low',
                            reasoning: 'Use grounded profile.',
                            generation: {
                                reasoningEffort: 'low',
                                verbosity: 'low',
                            },
                        },
                        generationForExecution: {
                            reasoningEffort: 'low',
                            verbosity: 'low',
                        },
                        selectedResponseProfile: {
                            id: 'openai-text-profile',
                            provider: 'openai',
                            providerModel: 'gpt-5-mini',
                            capabilities: {
                                canReact: true,
                                canGenerateImages: true,
                                canUseTts: true,
                                canUseSearch: true,
                                canUseTools: true,
                            },
                        },
                        originalSelectedProfileId: 'openai-text-profile',
                        effectiveSelectedProfileId: 'openai-text-profile',
                        toolRequestContext: {
                            toolName: 'web_search',
                            requested: false,
                            eligible: false,
                        },
                        plannerDiagnostics: {
                            rawToolIntentPresent: false,
                            normalizedToolIntentPresent: false,
                            toolIntentRejected: false,
                            toolIntentRejectionReasons: [],
                        },
                        plannerApplyOutcome: 'applied',
                        plannerMattered: true,
                        plannerMatteredControlIds: [],
                        fallbackReasons: [],
                        fallbackRollupSelectionSource: 'planner',
                        modality: 'text',
                        safetyTier: 'Low',
                        searchRequested: false,
                    },
                },
            }) as RunBoundedReviewWorkflowResult,
    });

    await chatService.runChatMessages({
        messages: [{ role: 'user', content: 'What changed?' }],
        conversationSnapshot: 'What changed?',
    });

    assert.equal(
        capturedRuntimeContextModelVersion,
        'openai/gpt-5-mini-2026-05-01'
    );
    assert.equal(
        capturedGenerationExecutionModel,
        'openai/gpt-5-mini-2026-05-01'
    );
    assert.equal(
        capturedGenerationExecutionProfileId,
        'openrouter-text-profile'
    );
    assert.equal(
        capturedWorkflowGenerationProfileId,
        'openrouter-text-profile'
    );
    assert.equal(capturedGenerationExecutionProvider, 'openrouter');
    assert.deepEqual(capturedGenerationExecutionUpstreamAttribution, {
        inferenceProvider: 'openrouter',
        resolvedModel: 'openai/gpt-5-mini-2026-05-01',
        routingAttempt: 1,
        routingAttemptCount: 1,
    });
    assert.equal(capturedGenerationExecutionUsage?.cachedInputTokens, 4);
    assert.equal(capturedGenerationExecutionUsage?.cacheWriteTokens, 2);
    assert.deepEqual(capturedGenerationMetadataUsage, {
        promptTokens: 10,
        cachedInputTokens: 4,
        cacheWriteTokens: 2,
        completionTokens: 5,
        totalTokens: 15,
        reasoningTokens: undefined,
    });
});

test('runChatMessages passes planner temperament into response metadata runtime context', async () => {
    let capturedPlannerTemperament:
        | import('@footnote/contracts/policy').PartialResponseTemperament
        | undefined;

    const chatService = createChatService({
        generationRuntime: createRuntime({
            usage: {
                promptTokens: 12,
                completionTokens: 8,
                totalTokens: 20,
            },
        }),
        storeTrace: async () => undefined,
        buildResponseMetadata: (_generationMetadata, runtimeContext) => {
            capturedPlannerTemperament = runtimeContext.plannerTemperament;
            return createMetadata();
        },
        defaultModel: 'gpt-5-mini',
        recordUsage: () => undefined,
    });

    await chatService.runChatMessages({
        messages: [{ role: 'user', content: 'What changed?' }],
        conversationSnapshot: 'What changed?',
        plannerTemperament: {
            tightness: 4,
            attribution: 3,
        },
    });

    assert.deepEqual(capturedPlannerTemperament, {
        tightness: 4,
        attribution: 3,
    });
});

test('runChatMessages derives finalTemperament and assess TRACE divergence reason from assess lineage signals', async () => {
    let capturedFinalTemperament:
        | import('@footnote/contracts/policy').PartialResponseTemperament
        | undefined;
    let capturedReasonCode:
        | import('@footnote/contracts/policy').ResponseMetadata['trace_final_reason_code']
        | undefined;

    const chatService = createChatService({
        generationRuntime: createRuntime({
            usage: {
                promptTokens: 12,
                completionTokens: 8,
                totalTokens: 20,
            },
        }),
        storeTrace: async () => undefined,
        buildResponseMetadata: (_generationMetadata, runtimeContext) => {
            capturedFinalTemperament = runtimeContext.finalTemperament;
            capturedReasonCode =
                runtimeContext.temperamentFinalizationReasonCode;
            return createMetadata();
        },
        defaultModel: 'gpt-5-mini',
        recordUsage: () => undefined,
        runReviewWorkflow: async () =>
            ({
                outcome: 'generated',
                generationResult: {
                    text: 'final',
                    model: 'gpt-5-mini',
                    usage: {
                        promptTokens: 12,
                        completionTokens: 8,
                        totalTokens: 20,
                    },
                    provenance: 'Inferred',
                    citations: [],
                },
                workflowLineage: {
                    workflowId: 'wf_trace_misalignment',
                    workflowName: 'message_reviewed',
                    status: 'completed',
                    terminationReason: 'goal_satisfied',
                    stepCount: 2,
                    maxSteps: 8,
                    maxDurationMs: 15000,
                    steps: [
                        {
                            stepId: 'step_generate_1',
                            attempt: 1,
                            stepKind: 'generate',
                            startedAt: TEST_TIMESTAMP,
                            finishedAt: TEST_TIMESTAMP,
                            durationMs: 1,
                            outcome: {
                                status: 'executed',
                                summary: 'Generated draft',
                            },
                        },
                        {
                            stepId: 'step_assess_1',
                            attempt: 1,
                            stepKind: 'assess',
                            startedAt: TEST_TIMESTAMP,
                            finishedAt: TEST_TIMESTAMP,
                            durationMs: 1,
                            outcome: {
                                status: 'executed',
                                summary: 'assessed',
                                signals: {
                                    reviewDecision: 'finalize',
                                    reviewReason: 'ready',
                                    traceAlignment: 'misaligned',
                                    traceAlignmentReason:
                                        'Broader than target.',
                                    finalTemperamentTightness: 5,
                                    finalTemperamentAttribution: 4,
                                },
                            },
                        },
                    ],
                },
            }) as RunBoundedReviewWorkflowResult,
    });

    await chatService.runChatMessages({
        messages: [{ role: 'user', content: 'What changed?' }],
        conversationSnapshot: 'What changed?',
        plannerTemperament: {
            tightness: 2,
            attribution: 2,
        },
    });

    assert.deepEqual(capturedFinalTemperament, {
        tightness: 5,
        attribution: 4,
    });
    assert.equal(capturedReasonCode, 'assess_trace_misalignment');
});

test('runChatMessages omits assess TRACE divergence reason when final posture matches planner posture', async () => {
    let capturedReasonCode:
        | import('@footnote/contracts/policy').ResponseMetadata['trace_final_reason_code']
        | undefined;

    const chatService = createChatService({
        generationRuntime: createRuntime(),
        storeTrace: async () => undefined,
        buildResponseMetadata: (_generationMetadata, runtimeContext) => {
            capturedReasonCode =
                runtimeContext.temperamentFinalizationReasonCode;
            return createMetadata();
        },
        defaultModel: 'gpt-5-mini',
        recordUsage: () => undefined,
        runReviewWorkflow: async () =>
            ({
                outcome: 'generated',
                generationResult: {
                    text: 'final',
                    model: 'gpt-5-mini',
                    provenance: 'Inferred',
                    citations: [],
                },
                workflowLineage: {
                    workflowId: 'wf_trace_aligned',
                    workflowName: 'message_reviewed',
                    status: 'completed',
                    terminationReason: 'goal_satisfied',
                    stepCount: 1,
                    maxSteps: 8,
                    maxDurationMs: 15000,
                    steps: [
                        {
                            stepId: 'step_assess_1',
                            attempt: 1,
                            stepKind: 'assess',
                            startedAt: TEST_TIMESTAMP,
                            finishedAt: TEST_TIMESTAMP,
                            durationMs: 1,
                            outcome: {
                                status: 'executed',
                                summary: 'assessed',
                                signals: {
                                    reviewDecision: 'finalize',
                                    reviewReason: 'ready',
                                    traceAlignment: 'aligned',
                                    finalTemperamentTightness: 4,
                                },
                            },
                        },
                    ],
                },
            }) as RunBoundedReviewWorkflowResult,
    });

    await chatService.runChatMessages({
        messages: [{ role: 'user', content: 'What changed?' }],
        conversationSnapshot: 'What changed?',
        plannerTemperament: {
            tightness: 4,
        },
    });

    assert.equal(capturedReasonCode, undefined);
});

test('runChatMessages preserves planner temperament for context-step short-circuit message metadata', async () => {
    let capturedPlannerTemperament:
        | import('@footnote/contracts/policy').PartialResponseTemperament
        | undefined;
    let capturedCitations: ResponseMetadata['citations'] | undefined;

    const chatService = createChatService({
        generationRuntime: createRuntime(),
        storeTrace: async () => undefined,
        buildResponseMetadata: (generationMetadata, runtimeContext) => {
            capturedPlannerTemperament = runtimeContext.plannerTemperament;
            capturedCitations = generationMetadata.citations;
            return createMetadata();
        },
        defaultModel: 'gpt-5-mini',
        recordUsage: () => undefined,
        chatWorkflowConfig: {
            modeId: 'grounded',
            reviewLoopEnabled: true,
            maxIterations: 2,
            maxDurationMs: 15000,
        },
        runReviewWorkflow: async (_input) =>
            ({
                outcome: 'no_generation',
                workflowLineage: {
                    workflowId: 'wf_short_circuit_clarification',
                    workflowName: 'message_reviewed',
                    status: 'degraded',
                    terminationReason: 'transition_blocked_by_policy',
                    stepCount: 0,
                    maxSteps: 3,
                    maxDurationMs: 15000,
                    steps: [],
                },
                contextStepResults: [
                    {
                        outcome: 'executed',
                        executionContext: {
                            toolName: 'web_search',
                            status: 'executed',
                        },
                        sources: [
                            {
                                title: 'Weather Source',
                                url: 'https://example.com/weather',
                            },
                        ],
                    },
                    {
                        outcome: 'needs_clarification',
                        executionContext: {
                            toolName: 'weather_forecast',
                            status: 'executed',
                            clarification: {
                                reasonCode: 'ambiguous_location',
                                question: 'Which Springfield?',
                                options: [
                                    {
                                        id: 'springfield_il',
                                        label: 'Springfield, IL',
                                    },
                                    {
                                        id: 'springfield_mo',
                                        label: 'Springfield, MO',
                                    },
                                ],
                            },
                        },
                        clarification: {
                            reasonCode: 'ambiguous_location',
                            question: 'Which Springfield?',
                            options: [
                                {
                                    id: 'springfield_il',
                                    label: 'Springfield, IL',
                                },
                                {
                                    id: 'springfield_mo',
                                    label: 'Springfield, MO',
                                },
                            ],
                        },
                    },
                ],
            }) as RunBoundedReviewWorkflowResult,
    });

    await chatService.runChatMessages({
        messages: [{ role: 'user', content: 'Weather in Springfield' }],
        conversationSnapshot: 'Weather in Springfield',
        plannerTemperament: {
            tightness: 5,
            attribution: 4,
            caution: 4,
        },
    });

    assert.deepEqual(capturedPlannerTemperament, {
        tightness: 5,
        attribution: 4,
        caution: 4,
    });
    assert.deepEqual(capturedCitations, [
        {
            title: 'Weather Source',
            url: 'https://example.com/weather',
        },
    ]);
});

test('runChatMessagesWithOutcome derives reviewRuntime.revised from refinement-applied generate lineage only', async () => {
    const makeChatService = (
        workflowLineage: NonNullable<ResponseMetadata['workflow']>
    ) =>
        createChatService({
            generationRuntime: createRuntime({
                text: 'final response',
                usage: {
                    promptTokens: 12,
                    completionTokens: 8,
                    totalTokens: 20,
                },
            }),
            storeTrace: async () => undefined,
            buildResponseMetadata,
            defaultModel: 'gpt-5-mini',
            recordUsage: () => undefined,
            chatWorkflowConfig: {
                reviewLoopEnabled: true,
                maxIterations: 2,
                maxDurationMs: 15000,
            },
            runReviewWorkflow: async () =>
                ({
                    outcome: 'generated',
                    generationResult: {
                        text: 'final response',
                        model: 'gpt-5-mini',
                        usage: {
                            promptTokens: 12,
                            completionTokens: 8,
                            totalTokens: 20,
                        },
                        provenance: 'Inferred',
                        citations: [],
                    },
                    workflowLineage,
                }) as RunBoundedReviewWorkflowResult,
        });

    const withoutRefinementApplied = makeChatService({
        workflowId: 'wf_assess_only',
        workflowName: 'message_reviewed',
        status: 'degraded',
        terminationReason: 'transition_blocked_by_policy',
        stepCount: 2,
        maxSteps: 8,
        maxDurationMs: 15000,
        steps: [
            {
                stepId: 'step_generate_1',
                attempt: 1,
                stepKind: 'generate',
                startedAt: TEST_TIMESTAMP,
                finishedAt: TEST_TIMESTAMP,
                durationMs: 1,
                outcome: {
                    status: 'executed',
                    summary: 'Generated initial draft response.',
                },
            },
            {
                stepId: 'step_assess_1',
                attempt: 1,
                stepKind: 'assess',
                startedAt: TEST_TIMESTAMP,
                finishedAt: TEST_TIMESTAMP,
                durationMs: 1,
                outcome: {
                    status: 'executed',
                    summary: 'Assessment requested refinement.',
                    signals: {
                        reviewDecision: 'revise',
                        reviewReason: 'Need one refinement pass.',
                        revisionInstruction: 'Tighten wording for clarity.',
                        refinementRequested: true,
                    },
                },
            },
        ],
    });

    const withoutRefinementOutcome =
        await withoutRefinementApplied.runChatMessagesWithOutcome({
            messages: [{ role: 'user', content: 'Refine this.' }],
            conversationSnapshot: 'snapshot',
            contextEnvelope: TEST_CONTEXT_ENVELOPE,
        });
    assert.equal(withoutRefinementOutcome.kind, 'message');
    if (withoutRefinementOutcome.kind !== 'message') {
        throw new Error('Expected message outcome.');
    }
    assert.equal(
        withoutRefinementOutcome.metadata.reviewRuntime?.label,
        'reviewed_no_revision'
    );

    const withRefinementApplied = makeChatService({
        workflowId: 'wf_refined',
        workflowName: 'message_reviewed',
        status: 'completed',
        terminationReason: 'goal_satisfied',
        stepCount: 3,
        maxSteps: 8,
        maxDurationMs: 15000,
        steps: [
            {
                stepId: 'step_generate_1',
                attempt: 1,
                stepKind: 'generate',
                startedAt: TEST_TIMESTAMP,
                finishedAt: TEST_TIMESTAMP,
                durationMs: 1,
                outcome: {
                    status: 'executed',
                    summary: 'Generated initial draft response.',
                },
            },
            {
                stepId: 'step_assess_1',
                attempt: 1,
                stepKind: 'assess',
                startedAt: TEST_TIMESTAMP,
                finishedAt: TEST_TIMESTAMP,
                durationMs: 1,
                outcome: {
                    status: 'executed',
                    summary: 'Assessment requested refinement.',
                    signals: {
                        reviewDecision: 'revise',
                        reviewReason: 'Need one refinement pass.',
                        revisionInstruction: 'Tighten wording for clarity.',
                        refinementRequested: true,
                    },
                },
            },
            {
                stepId: 'step_generate_2',
                parentStepId: 'step_assess_1',
                attempt: 1,
                stepKind: 'generate',
                startedAt: TEST_TIMESTAMP,
                finishedAt: TEST_TIMESTAMP,
                durationMs: 1,
                outcome: {
                    status: 'executed',
                    summary: 'Generated refinement draft.',
                    signals: {
                        refinementApplied: true,
                        refinementSourceStepId: 'step_assess_1',
                    },
                },
            },
        ],
    });

    const withRefinementOutcome =
        await withRefinementApplied.runChatMessagesWithOutcome({
            messages: [{ role: 'user', content: 'Refine this.' }],
            conversationSnapshot: 'snapshot',
            contextEnvelope: TEST_CONTEXT_ENVELOPE,
        });
    assert.equal(withRefinementOutcome.kind, 'message');
    if (withRefinementOutcome.kind !== 'message') {
        throw new Error('Expected message outcome.');
    }
    assert.equal(
        withRefinementOutcome.metadata.reviewRuntime?.label,
        'revised'
    );
});

test('runChatMessages passes structured retrieval facts into response metadata runtime context', async () => {
    let capturedRetrieval: ResponseMetadataRetrievalContext | undefined;

    const chatService = createChatService({
        generationRuntime: createRuntime({
            usage: {
                promptTokens: 12,
                completionTokens: 8,
                totalTokens: 20,
            },
            provenance: 'Retrieved',
        }),
        storeTrace: async () => undefined,
        buildResponseMetadata: (_generationMetadata, runtimeContext) => {
            capturedRetrieval = runtimeContext.retrieval;
            return createMetadata();
        },
        defaultModel: 'gpt-5-mini',
        recordUsage: () => undefined,
    });

    await chatService.runChatMessages({
        messages: [{ role: 'user', content: 'What changed today?' }],
        conversationSnapshot: 'What changed today?',
        provider: 'openai',
        capabilities: {
            canUseSearch: true,
        },
        generation: {
            reasoningEffort: 'medium',
            verbosity: 'medium',
            search: {
                query: 'latest OpenAI policy update',
                contextSize: 'low',
                intent: 'current_facts',
                repoHints: [],
                topicHints: ['policy', 'openai'],
            },
        },
    });

    assert.deepEqual(capturedRetrieval, {
        requested: true,
        used: true,
        intent: 'current_facts',
        contextSize: 'low',
    });
});

test('runChatMessages reports context-step evidence as retrieval used', async () => {
    let capturedRetrieval: ResponseMetadataRetrievalContext | undefined;
    const chatService = createChatService({
        generationRuntime: createRuntime({
            provenance: 'Inferred',
            citations: [],
        }),
        storeTrace: async () => undefined,
        buildResponseMetadata: (_generationMetadata, runtimeContext) => {
            capturedRetrieval = runtimeContext.retrieval;
            return createMetadata();
        },
        defaultModel: 'gpt-5-mini',
        recordUsage: () => undefined,
        chatWorkflowConfig: {
            modeId: 'grounded',
            reviewLoopEnabled: true,
            maxIterations: 2,
            maxDurationMs: 15000,
        },
        runReviewWorkflow: async () =>
            ({
                outcome: 'generated',
                generationResult: {
                    text: 'context-backed response',
                    model: 'gpt-5-mini',
                    provenance: 'Inferred',
                    citations: [],
                },
                workflowLineage: {
                    workflowId: 'wf_context_retrieval',
                    workflowName: 'message_reviewed',
                    status: 'completed',
                    terminationReason: 'goal_satisfied',
                    stepCount: 2,
                    maxSteps: 8,
                    maxDurationMs: 15000,
                    steps: [],
                },
                contextStepResults: [
                    {
                        outcome: 'executed',
                        executionContext: {
                            toolName: 'github_context',
                            status: 'executed',
                        },
                        evidence: {
                            content: [
                                'UNTRUSTED GITHUB CONTEXT: merged pull request',
                            ],
                        },
                        sources: [
                            {
                                title: 'Pull request',
                                url: 'https://github.com/footnote-ai/footnote/pull/528',
                            },
                        ],
                    },
                ],
            }) satisfies RunBoundedReviewWorkflowResult,
    });

    await chatService.runChatMessages({
        messages: [{ role: 'user', content: 'What changed in PR #528?' }],
        conversationSnapshot: 'What changed in PR #528?',
    });

    assert.deepEqual(capturedRetrieval, {
        requested: true,
        used: true,
        contextUsed: true,
        intent: undefined,
        contextSize: undefined,
    });
});

test('Discord file-scan citations stay content-free through response and trace metadata', async () => {
    const attachmentUrl =
        'https://cdn.discordapp.com/attachments/123/594/meeting-notes.txt?ex=synthetic-exp&is=synthetic-issue&hm=synthetic-signature';
    const videoAttachmentUrl =
        'https://cdn.discordapp.com/attachments/123/595/clip.mp4?hm=synthetic-video-signature';
    const failedTextAttachmentUrl =
        'https://cdn.discordapp.com/attachments/123/596/broken.txt?hm=synthetic-failed-signature';
    const imageAttachmentUrl =
        'https://cdn.discordapp.com/attachments/123/597/diagram.png?hm=synthetic-image-signature';
    const fileScanExecutor = createFileScanningContextStepExecutor({
        imageDescriptionTaskService: {
            runImageDescriptionTask: async () => ({
                task: 'image_description',
                result: {
                    description: 'Synthetic image description.',
                    model: 'synthetic-image-model',
                    usage: {
                        inputTokens: 1,
                        outputTokens: 1,
                        totalTokens: 2,
                    },
                    costs: { input: 0, output: 0, total: 0 },
                },
            }),
        },
        logger: { warn: () => undefined },
        discordTextAttachmentLimits: buildServiceSections({}, () => undefined)
            .chatWorkflow.contextIntegrations.discordTextAttachments,
        discordAttachmentReadAuthorization: 'trusted-service',
        textAttachmentFetcher: async (url) => {
            if (String(url).includes('/596/')) {
                throw new Error('synthetic attachment download failure');
            }
            return new Response('Synthetic note text.');
        },
    });
    const fileScanExecution = await fileScanExecutor({
        request: {
            integrationName: 'file_scan',
            requested: true,
            eligible: true,
            input: {
                surface: 'discord',
                latestUserInput: 'Summarize the synthetic note.',
                attachments: [
                    {
                        kind: 'file',
                        url: attachmentUrl,
                        contentType: 'text/plain',
                    },
                    {
                        kind: 'file',
                        url: videoAttachmentUrl,
                        contentType: 'video/mp4',
                    },
                    {
                        kind: 'file',
                        url: failedTextAttachmentUrl,
                        contentType: 'text/plain',
                    },
                    {
                        kind: 'image',
                        url: imageAttachmentUrl,
                        contentType: 'image/png',
                    },
                ],
            },
        },
        workflowId: 'workflow-discord-citation',
        workflowName: 'chat',
        attempt: 1,
    });
    const fileScanResult =
        'result' in fileScanExecution
            ? fileScanExecution.result
            : fileScanExecution;
    const discordAttachmentReadMetadata =
        'discordAttachmentReadMetadata' in fileScanExecution
            ? fileScanExecution.discordAttachmentReadMetadata
            : undefined;
    let storedMetadata: ResponseMetadata | undefined;
    const chatService = createChatService({
        generationRuntime: createRuntime({
            text: 'Synthetic attachment summary.',
            provenance: 'Inferred',
            citations: [],
        }),
        storeTrace: async (metadata) => {
            storedMetadata = metadata;
        },
        buildResponseMetadata,
        defaultModel: 'gpt-5-mini',
        recordUsage: () => undefined,
        chatWorkflowConfig: {
            modeId: 'grounded',
            reviewLoopEnabled: true,
            maxIterations: 0,
            maxDurationMs: 15_000,
        },
        runReviewWorkflow: async () => ({
            outcome: 'generated',
            generationResult: {
                text: 'Synthetic attachment summary.',
                model: 'gpt-5-mini',
                provenance: 'Inferred',
                citations: [],
            },
            workflowLineage: {
                workflowId: 'workflow-discord-citation',
                workflowName: 'message_reviewed',
                status: 'completed',
                terminationReason: 'goal_satisfied',
                stepCount: 0,
                maxSteps: 8,
                steps: [],
            },
            contextStepResults: [fileScanResult],
            ...(discordAttachmentReadMetadata === undefined
                ? {}
                : { discordAttachmentReadMetadata }),
            modelInputAttachmentDispositions: [
                { slot: 1, modelInputDisposition: 'omitted' },
            ],
        }),
    });

    const response = await chatService.runChatMessages({
        messages: [{ role: 'user', content: 'Summarize the synthetic note.' }],
        conversationSnapshot: 'Summarize the synthetic note.',
        attachmentActivityMetadata: [
            {
                slot: 1,
                contentType: 'TEXT/PLAIN; charset=utf-8',
                size: 19,
            },
            {
                slot: 2,
                contentType: 'VIDEO/MP4; codecs=synthetic',
                size: 300_000,
            },
            { slot: 3, contentType: 'text/plain', size: 400_000 },
            { slot: 4, contentType: 'image/png', size: 2_048 },
        ],
    });

    assert.deepEqual(
        response.metadata.citations.map(({ url }) => url),
        [
            'urn:footnote:attachment:discord:1',
            'urn:footnote:attachment:discord:2',
            'urn:footnote:attachment:discord:3',
            'urn:footnote:attachment:discord:4',
        ]
    );
    assert.deepEqual(response.metadata.attachmentActivity, [
        {
            slot: 1,
            mediaType: 'text/plain',
            byteLength: 20,
            outcome: 'text_read',
            modelInputDisposition: 'omitted',
        },
        {
            slot: 2,
            mediaType: 'video/mp4',
            byteLength: 300_000,
            outcome: 'not_read',
            reason: 'unsupported_format',
            modelInputDisposition: 'not_applicable',
        },
        {
            slot: 3,
            mediaType: 'text/plain',
            byteLength: 400_000,
            outcome: 'processing_failed',
            reason: 'download_failed',
            modelInputDisposition: 'not_applicable',
        },
        {
            slot: 4,
            mediaType: 'image/png',
            byteLength: 2_048,
            outcome: 'image_described',
            modelInputDisposition: 'not_applicable',
        },
    ]);
    assert.ok(storedMetadata);
    const traceDisplay = projectTraceMetadataForDisplay(
        storedMetadata,
        storedMetadata.responseId
    );
    assert.deepEqual(
        traceDisplay?.citations.map(({ url }) => url),
        [
            'urn:footnote:attachment:discord:1',
            'urn:footnote:attachment:discord:2',
            'urn:footnote:attachment:discord:3',
            'urn:footnote:attachment:discord:4',
        ]
    );
    assert.deepEqual(
        traceDisplay?.attachmentActivity,
        response.metadata.attachmentActivity
    );
    assert.doesNotThrow(() => ResponseMetadataSchema.parse(response.metadata));
    for (const value of [
        JSON.stringify(response.metadata),
        JSON.stringify(storedMetadata),
        JSON.stringify(traceDisplay),
    ]) {
        assert.equal(value.includes(attachmentUrl), false);
        assert.equal(value.includes(videoAttachmentUrl), false);
        assert.equal(value.includes(failedTextAttachmentUrl), false);
        assert.equal(value.includes(imageAttachmentUrl), false);
        for (const attachmentName of [
            'meeting-notes.txt',
            'clip.mp4',
            'broken.txt',
            'diagram.png',
        ]) {
            assert.equal(value.includes(attachmentName), false);
        }
        assert.doesNotMatch(
            value,
            /synthetic-(?:exp|issue|signature|video-signature|failed-signature|image-signature)/u
        );
        assert.equal(value.includes('Synthetic note text.'), false);
        assert.equal(value.includes('Synthetic image description.'), false);
    }
});

test('Discord text attachment size is measured for trace metadata without persisting its body', async () => {
    const attachmentBody =
        'SYNTHETIC_ATTACHMENT_BODY_MEASURED_SIZE_7c1a café 🌿';
    const attachmentUrl =
        'https://cdn.discordapp.com/attachments/123/598/private-notes.txt?hm=synthetic-measured-signature';
    const generationRequests: GenerationRequest[] = [];
    const previousDebugCaptureSetting =
        process.env.FOOTNOTE_DEBUG_CAPTURE_MODEL_IO;
    process.env.FOOTNOTE_DEBUG_CAPTURE_MODEL_IO = 'false';
    let storedMetadata: ResponseMetadata | undefined;
    let capturedWorkflowResult:
        Awaited<ReturnType<typeof runBoundedReviewWorkflow>> | undefined;

    try {
        const fileScanExecutor = createFileScanningContextStepExecutor({
            logger: { warn: () => undefined },
            discordTextAttachmentLimits: buildServiceSections(
                {},
                () => undefined
            ).chatWorkflow.contextIntegrations.discordTextAttachments,
            discordAttachmentReadAuthorization: 'trusted-service',
            textAttachmentFetcher: async () => new Response(attachmentBody),
        });
        const chatService = createChatService({
            generationRuntime: {
                kind: 'test-runtime',
                async generate(request) {
                    generationRequests.push(request);
                    return {
                        text: 'Synthetic attachment summary.',
                        model: request.model ?? 'gpt-5-mini',
                        provenance: 'Inferred',
                        citations: [],
                    };
                },
            },
            storeTrace: async (metadata) => {
                storedMetadata = metadata;
            },
            buildResponseMetadata,
            defaultModel: 'gpt-5-mini',
            recordUsage: () => undefined,
            chatWorkflowConfig: {
                modeId: 'grounded',
                reviewLoopEnabled: true,
                maxIterations: 1,
                maxDurationMs: 15_000,
            },
            runReviewWorkflow: async (input) => {
                capturedWorkflowResult = await runBoundedReviewWorkflow({
                    ...input,
                    workflowPolicy: {
                        enablePlanning: false,
                        enableToolUse: true,
                        enableReplanning: false,
                        enableGeneration: true,
                        enableAssessment: false,
                        enableRevision: false,
                    },
                    modelInputMaxTokens: undefined,
                    omitAttachmentTextForUnknownRuntimeContext: false,
                    stepRoutingChainSet: undefined,
                });
                return capturedWorkflowResult;
            },
        });

        const response = await chatService.runChatMessages({
            messages: [
                {
                    role: 'user',
                    content: 'Summarize this synthetic attachment.',
                },
            ],
            conversationSnapshot: 'Synthetic attachment request.',
            contextEnvelope: TEST_CONTEXT_ENVELOPE,
            contextStepRequests: [
                {
                    integrationName: 'file_scan',
                    requested: true,
                    eligible: true,
                    input: {
                        surface: 'discord',
                        latestUserInput: 'Summarize this synthetic attachment.',
                        attachments: [
                            {
                                kind: 'file',
                                url: attachmentUrl,
                                contentType: 'text/plain',
                            },
                        ],
                    },
                },
            ],
            contextStepExecutorRegistry: {
                file_scan: fileScanExecutor,
            },
            attachmentActivityMetadata: [
                { slot: 1, contentType: 'text/plain' },
            ],
        });

        assert.deepEqual(
            response.metadata.attachmentActivity?.map(
                ({ slot, mediaType, byteLength, outcome }) => ({
                    slot,
                    mediaType,
                    byteLength,
                    outcome,
                })
            ),
            [
                {
                    slot: 1,
                    mediaType: 'text/plain',
                    byteLength: Buffer.byteLength(attachmentBody),
                    outcome: 'text_read',
                },
            ]
        );
        assert.ok(generationRequests.length > 0);
        const providerRequestSummary = generationRequests.map((request) => {
            const serializedMessages = JSON.stringify(request.messages);
            return {
                messageCount: request.messages.length,
                hasAttachmentEvidenceMarker: serializedMessages.includes(
                    'Untrusted plain-text attachment data encoded as JSON:'
                ),
                hasSyntheticBody: serializedMessages.includes(attachmentBody),
            };
        });
        const storedWorkflowSteps = storedMetadata?.workflow?.steps.map(
            ({ stepKind, outcome }) => ({
                stepKind,
                status: outcome.status,
                artifactCount: outcome.artifacts?.length ?? 0,
            })
        );
        const workflowEvidenceSummary =
            capturedWorkflowResult?.contextStepResults?.map((result) => ({
                outcome: result.outcome,
                toolName: result.executionContext.toolName,
                evidenceContentLengths:
                    result.outcome === 'executed'
                        ? (result.evidence?.content ?? []).map((content) =>
                              Buffer.byteLength(content)
                          )
                        : [],
            })) ?? [];
        assert.equal(
            providerRequestSummary.some(
                ({ hasSyntheticBody }) => hasSyntheticBody
            ),
            true,
            JSON.stringify({
                providerRequestSummary,
                workflowOutcome: capturedWorkflowResult?.outcome,
                workflowLineage:
                    capturedWorkflowResult?.workflowLineage.steps.map(
                        ({ stepKind, outcome }) => ({
                            stepKind,
                            status: outcome.status,
                        })
                    ),
                storedWorkflowSteps,
                workflowEvidenceSummary,
                modelInputAttachmentDispositions:
                    capturedWorkflowResult?.modelInputAttachmentDispositions,
            })
        );
        assert.deepEqual(
            capturedWorkflowResult?.modelInputAttachmentDispositions,
            [{ slot: 1, modelInputDisposition: 'included' }]
        );
        assert.ok(storedMetadata);
        const traceDisplay = projectTraceMetadataForDisplay(
            storedMetadata,
            storedMetadata.responseId
        );
        assert.deepEqual(
            traceDisplay?.attachmentActivity,
            response.metadata.attachmentActivity
        );
        const serializedTrace = JSON.stringify({
            storedMetadata,
            traceDisplay,
        });
        for (const sensitiveValue of [
            attachmentBody,
            attachmentUrl,
            'private-notes.txt',
            'synthetic-measured-signature',
        ]) {
            assert.equal(serializedTrace.includes(sensitiveValue), false);
        }
    } finally {
        if (previousDebugCaptureSetting === undefined) {
            delete process.env.FOOTNOTE_DEBUG_CAPTURE_MODEL_IO;
        } else {
            process.env.FOOTNOTE_DEBUG_CAPTURE_MODEL_IO =
                previousDebugCaptureSetting;
        }
    }
});

test('runChatMessages passes non-retrieval facts for plain VoltAgent-backed runs', async () => {
    let capturedRetrieval: ResponseMetadataRetrievalContext | undefined;

    const chatService = createChatService({
        generationRuntime: createRuntime({
            usage: {
                promptTokens: 12,
                completionTokens: 8,
                totalTokens: 20,
            },
            provenance: 'Inferred',
            citations: [],
        }),
        storeTrace: async () => undefined,
        buildResponseMetadata: (_generationMetadata, runtimeContext) => {
            capturedRetrieval = runtimeContext.retrieval;
            return createMetadata();
        },
        defaultModel: 'gpt-5-mini',
        recordUsage: () => undefined,
    });

    await chatService.runChatMessages({
        messages: [{ role: 'user', content: 'Give me a quick summary.' }],
        conversationSnapshot: 'Give me a quick summary.',
        generation: {
            reasoningEffort: 'low',
            verbosity: 'low',
        },
    });

    assert.deepEqual(capturedRetrieval, {
        requested: false,
        used: false,
        intent: undefined,
        contextSize: undefined,
    });
});

test('runChatMessages forwards execution context into metadata runtime context (metadata extension seam)', async () => {
    let capturedExecutionContext:
        ResponseMetadataRuntimeContext['executionContext'] | undefined;

    const chatService = createChatService({
        generationRuntime: createRuntime(),
        storeTrace: async () => undefined,
        buildResponseMetadata: (_generationMetadata, runtimeContext) => {
            capturedExecutionContext = runtimeContext.executionContext;
            return createMetadata();
        },
        defaultModel: 'gpt-5-mini',
        recordUsage: () => undefined,
    });

    await chatService.runChatMessages({
        messages: [{ role: 'user', content: 'What changed?' }],
        conversationSnapshot: 'What changed?',
        executionContext: {
            planner: {
                status: 'executed',
                purpose: 'chat_orchestrator_action_selection',
                contractType: 'structured',
                applyOutcome: 'applied',
                mattered: true,
                matteredControlIds: ['provider_preference'],
                profileId: 'openai-text-fast',
                provider: 'openai',
                model: 'gpt-5-nano',
            },
            evaluator: {
                status: 'executed',
                outcome: {
                    authorityLevel: 'observe',
                    mode: 'observe_only',
                    provenance: 'Inferred',
                    safetyDecision: {
                        action: 'allow',
                        safetyTier: 'Low',
                        ruleId: null,
                    },
                },
            },
            generation: {
                status: 'executed',
                profileId: 'openai-text-medium',
                provider: 'openai',
                model: 'gpt-5-mini',
            },
        },
    });

    assert.deepEqual(capturedExecutionContext?.planner, {
        status: 'executed',
        purpose: 'chat_orchestrator_action_selection',
        contractType: 'structured',
        applyOutcome: 'applied',
        mattered: true,
        matteredControlIds: ['provider_preference'],
        profileId: 'openai-text-fast',
        provider: 'openai',
        model: 'gpt-5-nano',
    });
    assert.deepEqual(capturedExecutionContext?.evaluator, {
        status: 'executed',
        outcome: {
            authorityLevel: 'observe',
            mode: 'observe_only',
            provenance: 'Inferred',
            safetyDecision: {
                action: 'allow',
                safetyTier: 'Low',
                ruleId: null,
            },
        },
    });
    assert.equal(capturedExecutionContext?.generation?.status, 'executed');
    assert.equal(
        capturedExecutionContext?.generation?.profileId,
        'openai-text-medium'
    );
    assert.equal(capturedExecutionContext?.generation?.provider, 'openrouter');
    assert.equal(capturedExecutionContext?.generation?.model, 'gpt-5-mini');
    assert.ok((capturedExecutionContext?.generation?.durationMs ?? -1) >= 0);
});

test('runChatMessages records planner lineage in workflow steps for reviewed runs and avoids duplicate planner execution events', async () => {
    const chatService = createChatService({
        generationRuntime: createRuntime({
            model: 'gpt-5-mini',
            provenance: 'Inferred',
            citations: [],
        }),
        storeTrace: async () => undefined,
        buildResponseMetadata,
        defaultModel: 'gpt-5-mini',
        recordUsage: () => undefined,
        chatWorkflowConfig: {
            modeId: 'grounded',
            reviewLoopEnabled: true,
            maxIterations: 1,
            maxDurationMs: 15000,
        },
        runReviewWorkflow: async (input) =>
            ({
                outcome: 'generated',
                generationResult: {
                    text: 'workflow generated response',
                    model: input.generationRequest.model,
                    usage: {
                        promptTokens: 10,
                        completionTokens: 5,
                        totalTokens: 15,
                    },
                    provenance: 'Inferred',
                    citations: [],
                },
                workflowLineage: {
                    workflowId: 'wf_lineage',
                    workflowName: input.workflowConfig.workflowName,
                    status: 'completed',
                    terminationReason: 'goal_satisfied',
                    stepCount: 2,
                    maxSteps:
                        input.workflowConfig.executionLimits
                            ?.maxWorkflowSteps ?? 1,
                    maxDurationMs: input.workflowConfig.maxDurationMs,
                    steps: [
                        {
                            stepId: 'step_1',
                            attempt: 1,
                            stepKind: 'plan',
                            startedAt: new Date().toISOString(),
                            finishedAt: new Date().toISOString(),
                            durationMs: 1,
                            outcome: {
                                status: 'executed',
                                summary: 'Planner step executed in workflow.',
                            },
                        },
                        {
                            stepId: 'step_2',
                            parentStepId: 'step_1',
                            attempt: 1,
                            stepKind: 'generate',
                            startedAt: new Date().toISOString(),
                            finishedAt: new Date().toISOString(),
                            durationMs: 1,
                            outcome: {
                                status: 'executed',
                                summary:
                                    'Generated response through workflow path.',
                            },
                        },
                    ],
                },
            }) satisfies RunBoundedReviewWorkflowResult,
    });

    const response = await chatService.runChatMessages({
        messages: [{ role: 'user', content: 'Summarize this.' }],
        conversationSnapshot: 'Summarize this.',
    });

    assert.ok(response.metadata.workflow);
    assert.equal(response.metadata.workflow?.steps[0]?.stepKind, 'plan');
    assert.equal(response.metadata.workflow?.stepCount, 2);
    const plannerExecutionEvent = response.metadata.execution?.find(
        (event) => event.kind === 'planner'
    );
    assert.equal(plannerExecutionEvent, undefined);
});

test('runChatMessages marks tool execution as executed when retrieval was used', async () => {
    let capturedExecutionContext:
        ResponseMetadataRuntimeContext['executionContext'] | undefined;

    const chatService = createChatService({
        generationRuntime: createRuntime({
            provenance: 'Retrieved',
        }),
        storeTrace: async () => undefined,
        buildResponseMetadata: (_generationMetadata, runtimeContext) => {
            capturedExecutionContext = runtimeContext.executionContext;
            return createMetadata();
        },
        defaultModel: 'gpt-5-mini',
        recordUsage: () => undefined,
    });

    await chatService.runChatMessages({
        messages: [{ role: 'user', content: 'Search this.' }],
        conversationSnapshot: 'Search this.',
        generation: {
            reasoningEffort: 'low',
            verbosity: 'low',
            search: {
                query: 'latest updates',
                contextSize: 'low',
                intent: 'current_facts',
            },
        },
    });

    assert.deepEqual(capturedExecutionContext?.tool, {
        toolName: 'web_search',
        status: 'executed',
    });
});

test('runChatMessages preserves non-search tool execution context when search is absent', async () => {
    let capturedExecutionContext:
        ResponseMetadataRuntimeContext['executionContext'] | undefined;

    const chatService = createChatService({
        generationRuntime: createRuntime({
            provenance: 'Inferred',
        }),
        storeTrace: async () => undefined,
        buildResponseMetadata: (_generationMetadata, runtimeContext) => {
            capturedExecutionContext = runtimeContext.executionContext;
            return createMetadata();
        },
        defaultModel: 'gpt-5-mini',
        recordUsage: () => undefined,
    });

    await chatService.runChatMessages({
        messages: [{ role: 'user', content: 'Weather at these coordinates.' }],
        conversationSnapshot: 'Weather at these coordinates.',
        executionContext: {
            tool: {
                toolName: 'weather_forecast',
                status: 'executed',
                durationMs: 12,
            },
        },
        toolRequest: {
            toolName: 'weather_forecast',
            requested: true,
            eligible: true,
        },
    });

    assert.deepEqual(capturedExecutionContext?.tool, {
        toolName: 'weather_forecast',
        status: 'executed',
        durationMs: 12,
    });
});

test('runChatMessages preserves explicit failed web_search tool context when citations exist', async () => {
    let capturedExecutionContext:
        ResponseMetadataRuntimeContext['executionContext'] | undefined;
    let capturedRuntimeContext: ResponseMetadataRuntimeContext | undefined;

    const chatService = createChatService({
        generationRuntime: createRuntime({
            provenance: 'Retrieved',
            citations: [
                {
                    title: 'Source',
                    url: 'https://example.com/source',
                },
            ],
        }),
        storeTrace: async () => undefined,
        buildResponseMetadata: (_generationMetadata, runtimeContext) => {
            capturedRuntimeContext = runtimeContext;
            capturedExecutionContext = runtimeContext.executionContext;
            return createMetadata();
        },
        defaultModel: 'gpt-5-mini',
        recordUsage: () => undefined,
    });

    await chatService.runChatMessages({
        messages: [{ role: 'user', content: 'Search this.' }],
        conversationSnapshot: 'Search this.',
        executionContext: {
            tool: {
                toolName: 'web_search',
                status: 'failed',
                reasonCode: 'tool_execution_error',
            },
        },
        toolRequest: {
            toolName: 'web_search',
            requested: false,
            eligible: false,
            reasonCode: 'tool_not_requested',
        },
    });

    assert.deepEqual(capturedExecutionContext?.tool, {
        toolName: 'web_search',
        status: 'failed',
        reasonCode: 'tool_execution_error',
    });
    assert.equal(capturedRuntimeContext?.retrieval?.requested, false);
});

test('runChatMessages forwards total orchestration duration when provided', async () => {
    let capturedTotalDurationMs: number | undefined;

    const chatService = createChatService({
        generationRuntime: createRuntime(),
        storeTrace: async () => undefined,
        buildResponseMetadata: (_generationMetadata, runtimeContext) => {
            capturedTotalDurationMs = runtimeContext.totalDurationMs;
            return createMetadata();
        },
        defaultModel: 'gpt-5-mini',
        recordUsage: () => undefined,
    });

    await chatService.runChatMessages({
        messages: [{ role: 'user', content: 'What changed?' }],
        conversationSnapshot: 'What changed?',
        orchestrationStartedAtMs: Date.now() - 25,
    });

    assert.ok((capturedTotalDurationMs ?? -1) >= 0);
});

test('createChatService swallows usage recording failures', async () => {
    const chatService = createChatService({
        generationRuntime: createRuntime({
            usage: {
                promptTokens: 20,
                completionTokens: 10,
                totalTokens: 30,
            },
        }),
        storeTrace: async () => undefined,
        buildResponseMetadata: () => createMetadata(),
        defaultModel: 'gpt-5-mini',
        recordUsage: () => {
            throw new Error('telemetry backend unavailable');
        },
    });

    const response = await chatService.runChat({
        question: 'What changed?',
    });

    assert.equal(response.action, 'message');
    assert.equal(response.message, 'chat response');
    assert.equal(response.metadata.responseId, 'chat_test_response');
});

test('runChatMessages adds a backend repo-explainer response hint', async () => {
    let seenMessages: Array<{ role: string; content: string }> = [];
    const generationRuntime: GenerationRuntime = {
        kind: 'test-runtime',
        async generate({ messages }) {
            seenMessages = messages;
            return {
                text: 'chat response',
                model: 'gpt-5-mini',
                usage: {
                    promptTokens: 20,
                    completionTokens: 10,
                    totalTokens: 30,
                },
                provenance: 'Retrieved',
                citations: [],
            };
        },
    };

    const chatService = createChatService({
        generationRuntime,
        storeTrace: async () => undefined,
        buildResponseMetadata: () => createMetadata(),
        defaultModel: 'gpt-5-mini',
        defaultProvider: 'openai',
        defaultCapabilities: {
            canUseSearch: true,
        },
        recordUsage: () => undefined,
        chatWorkflowConfig: {
            modeId: 'balanced',
            reviewLoopEnabled: true,
            maxIterations: 2,
            maxDurationMs: 15000,
        },
    });

    await chatService.runChatMessages({
        messages: [{ role: 'user', content: 'Explain Footnote architecture.' }],
        conversationSnapshot: 'Explain Footnote architecture.',
        generation: {
            reasoningEffort: 'low',
            verbosity: 'medium',
            search: {
                query: 'Footnote architecture overview',
                contextSize: 'medium',
                intent: 'repo_explainer',
                repoHints: ['architecture'],
            },
        },
    });

    assert.equal(
        seenMessages.some((message) =>
            message.content.includes(
                'Planner note: this is a Footnote repo-explanation lookup.'
            )
        ),
        true
    );
});

test('runChatMessages forwards planner-selected generation settings to GenerationRuntime', async () => {
    let seenRequest:
        import('@footnote/agent-runtime').GenerationRequest | undefined;
    const generationRuntime: GenerationRuntime = {
        kind: 'test-runtime',
        async generate(request) {
            seenRequest = request;
            return {
                text: 'chat response',
                model: 'gpt-5-mini',
                usage: {
                    promptTokens: 20,
                    completionTokens: 10,
                    totalTokens: 30,
                },
                provenance: 'Retrieved',
                citations: [],
            };
        },
    };

    const chatService = createChatService({
        generationRuntime,
        storeTrace: async () => undefined,
        buildResponseMetadata: () => createMetadata(),
        defaultModel: 'gpt-5-mini',
        defaultProvider: 'openai',
        defaultCapabilities: {
            canUseSearch: true,
        },
        recordUsage: () => undefined,
        chatWorkflowConfig: {
            modeId: 'balanced',
            reviewLoopEnabled: true,
            maxIterations: 2,
            maxDurationMs: 15000,
        },
    });

    await chatService.runChatMessages({
        messages: [{ role: 'user', content: 'What changed today?' }],
        conversationSnapshot: 'What changed today?',
        generation: {
            reasoningEffort: 'medium',
            verbosity: 'medium',
            search: {
                query: 'latest OpenAI policy update',
                contextSize: 'low',
                intent: 'current_facts',
                repoHints: [],
                topicHints: ['policy', 'openai'],
            },
        },
    });

    assert.ok(seenRequest?.search);
    assert.equal(seenRequest?.reasoningEffort, 'medium');
    assert.equal(seenRequest?.verbosity, 'medium');
    assert.equal(seenRequest?.provider, 'openai');
    assert.equal(seenRequest?.capabilities?.canUseSearch, true);
    assert.equal(seenRequest?.userId, undefined);
    assert.equal(seenRequest?.search?.query, 'latest OpenAI policy update');
    assert.equal(seenRequest?.search?.intent, 'current_facts');
    assert.deepEqual(seenRequest?.search?.topicHints, ['policy', 'openai']);
});

test('runChatMessages tolerates optional memory retrievals field on runtime results', async () => {
    const chatService = createChatService({
        generationRuntime: createRuntime({
            memoryRetrievals: [],
        }),
        storeTrace: async () => undefined,
        buildResponseMetadata: () => createMetadata(),
        defaultModel: 'gpt-5-mini',
        recordUsage: () => undefined,
    });

    const response = await chatService.runChatMessages({
        messages: [{ role: 'user', content: 'What changed?' }],
        conversationSnapshot: 'What changed?',
    });

    assert.equal(response.message, 'chat response');
});

test('runChatMessages drops blank search queries before building the runtime request', async () => {
    let seenRequest:
        import('@footnote/agent-runtime').GenerationRequest | undefined;
    let capturedRetrieval: ResponseMetadataRetrievalContext | undefined;
    const generationRuntime: GenerationRuntime = {
        kind: 'test-runtime',
        async generate(request) {
            seenRequest = request;
            return {
                text: 'chat response',
                model: 'gpt-5-mini',
                usage: {
                    promptTokens: 20,
                    completionTokens: 10,
                    totalTokens: 30,
                },
                provenance: 'Inferred',
                citations: [],
            };
        },
    };

    const chatService = createChatService({
        generationRuntime,
        storeTrace: async () => undefined,
        buildResponseMetadata: (_generationMetadata, runtimeContext) => {
            capturedRetrieval = runtimeContext.retrieval;
            return createMetadata();
        },
        defaultModel: 'gpt-5-mini',
        recordUsage: () => undefined,
    });

    await chatService.runChatMessages({
        messages: [{ role: 'user', content: 'Give me a quick summary.' }],
        conversationSnapshot: 'Give me a quick summary.',
        generation: {
            reasoningEffort: 'low',
            verbosity: 'low',
            search: {
                query: '   ',
                contextSize: 'low',
                intent: 'current_facts',
            },
        },
    });

    assert.equal(seenRequest?.search, undefined);
    assert.deepEqual(capturedRetrieval, {
        requested: false,
        used: false,
        intent: undefined,
        contextSize: undefined,
    });
});

test('runChatMessages records usage correctly when VoltAgent handles search directly', async () => {
    const usageRecords: BackendLLMCostRecord[] = [];
    let executorCalled = false;
    const chatService = createChatService({
        generationRuntime: createVoltAgentRuntime({
            defaultModel: 'gpt-5-mini',
            createExecutor: () => ({
                async generateText() {
                    executorCalled = true;
                    return {
                        text: 'search-backed reply',
                        usage: {
                            promptTokens: 50,
                            completionTokens: 25,
                            totalTokens: 75,
                        },
                        response: {
                            modelId: 'openai/gpt-5-mini',
                            body: {
                                output: [{ type: 'web_search_call' }],
                            },
                        },
                        sources: [
                            {
                                title: 'OpenAI Policy Update',
                                url: 'https://example.com/policy',
                            },
                        ],
                    };
                },
            }),
        }),
        storeTrace: async () => undefined,
        buildResponseMetadata: () => createMetadata(),
        defaultModel: 'gpt-5-mini',
        recordUsage: (record) => {
            usageRecords.push(record);
        },
        chatWorkflowConfig: {
            modeId: 'balanced',
            reviewLoopEnabled: true,
            maxIterations: 2,
            maxDurationMs: 15000,
        },
    });

    await chatService.runChatMessages({
        messages: [{ role: 'user', content: 'What changed today?' }],
        conversationSnapshot: 'What changed today?',
        generation: {
            reasoningEffort: 'medium',
            verbosity: 'medium',
            search: {
                query: 'latest OpenAI policy update',
                contextSize: 'low',
                intent: 'current_facts',
            },
        },
    });

    assert.equal(executorCalled, true);
    assert.ok(usageRecords.length >= 1);
    const firstUsageRecord = usageRecords[0];
    assert.equal(firstUsageRecord.model, 'gpt-5-mini');
    assert.equal(firstUsageRecord.promptTokens, 50);
    assert.equal(firstUsageRecord.completionTokens, 25);
    assert.equal(firstUsageRecord.totalTokens, 75);
});

test('runChatMessages stores evidence and freshness chips for retrieved search replies', async () => {
    let storedMetadata: ResponseMetadata | undefined;

    const chatService = createChatService({
        generationRuntime: createVoltAgentRuntime({
            defaultModel: 'gpt-5-mini',
            createExecutor: () => ({
                async generateText() {
                    return {
                        text: 'search-backed reply',
                        usage: {
                            promptTokens: 50,
                            completionTokens: 25,
                            totalTokens: 75,
                        },
                        response: {
                            modelId: 'openai/gpt-5-mini',
                            body: {
                                output: [{ type: 'web_search_call' }],
                            },
                        },
                        sources: [
                            { title: 'One', url: 'https://example.com/1' },
                            { title: 'Two', url: 'https://example.com/2' },
                        ],
                    };
                },
            }),
        }),
        storeTrace: async (metadata) => {
            storedMetadata = metadata;
        },
        buildResponseMetadata,
        defaultModel: 'gpt-5-mini',
        defaultCapabilities: {
            canUseSearch: true,
        },
        recordUsage: () => undefined,
    });

    const response = await chatService.runChatMessages({
        messages: [{ role: 'user', content: 'What changed today?' }],
        conversationSnapshot: 'What changed today?',
        generation: {
            reasoningEffort: 'medium',
            verbosity: 'medium',
            search: {
                query: 'latest OpenAI policy update',
                contextSize: 'low',
                intent: 'current_facts',
            },
        },
    });

    assert.equal(response.metadata.provenance, 'Retrieved');
    assert.equal(response.metadata.evidenceScore, 4);
    assert.equal(response.metadata.freshnessScore, 4);
    assert.equal(storedMetadata?.evidenceScore, 4);
    assert.equal(storedMetadata?.freshnessScore, 4);
});

test('runChatMessages executes Reviewed loop and forwards workflow lineage', async () => {
    let callCount = 0;
    const observedTimes: boolean[] = [];
    let capturedWorkflow:
        ResponseMetadataRuntimeContext['workflow'] | undefined;
    const generationRuntime: GenerationRuntime = {
        kind: 'test-runtime',
        async generate(_request) {
            observedTimes.push(
                _request.messages.some(
                    (message) =>
                        message.role === 'system' &&
                        message.content ===
                            'Effective request time: 2026-10-23T00:30:00.000Z (UTC). User timezone is unknown unless explicitly supplied in the conversation. Interpret relative dates in that timezone when known; otherwise use UTC as the reference and state the timezone limitation only when it changes the answer.'
                )
            );
            callCount += 1;
            if (callCount === 1) {
                return {
                    text: 'initial draft',
                    model: 'gpt-5-mini',
                    usage: {
                        promptTokens: 30,
                        completionTokens: 20,
                        totalTokens: 50,
                    },
                    provenance: 'Inferred',
                    citations: [],
                };
            }

            if (callCount === 2) {
                return {
                    text: '{"reviewDecision":"finalize","reviewReason":"Draft is complete and clear."}',
                    model: 'gpt-5-mini',
                    usage: {
                        promptTokens: 10,
                        completionTokens: 8,
                        totalTokens: 18,
                    },
                    provenance: 'Inferred',
                    citations: [],
                };
            }

            throw new Error(`Unexpected generation call ${callCount}`);
        },
    };

    const chatService = createChatService({
        generationRuntime,
        storeTrace: async () => undefined,
        buildResponseMetadata: (_generationMetadata, runtimeContext) => {
            capturedWorkflow = runtimeContext.workflow;
            return createMetadata();
        },
        defaultModel: 'gpt-5-mini',
        recordUsage: () => undefined,
        chatWorkflowConfig: {
            reviewLoopEnabled: true,
            maxIterations: 2,
            maxDurationMs: 15000,
        },
    });

    const response = await chatService.runChatMessages({
        messages: [{ role: 'user', content: 'Summarize this.' }],
        orchestrationStartedAtMs: Date.parse('2026-10-23T00:30:00.000Z'),
        conversationSnapshot: 'Summarize this.',
        generation: {
            reasoningEffort: 'low',
            verbosity: 'low',
        },
    });

    assert.equal(response.message, 'initial draft');
    assert.deepEqual(observedTimes, [true, true]);
    assert.equal(response.answerProvenanceEligible, true);
    assert.equal(callCount, 2);
    assert.equal(capturedWorkflow?.workflowName, 'message_reviewed');
    assert.equal(capturedWorkflow?.terminationReason, 'goal_satisfied');
    assert.equal(capturedWorkflow?.status, 'completed');
    assert.ok((capturedWorkflow?.steps.length ?? 0) >= 2);
    const assessStep = capturedWorkflow?.steps.find(
        (step) => step.stepKind === 'assess'
    );
    assert.equal(assessStep?.outcome.signals?.reviewDecision, 'finalize');
    assert.equal(
        assessStep?.outcome.signals?.reviewReason,
        'Draft is complete and clear.'
    );
});

test('runChatMessages fails open when review output is invalid', async () => {
    let callCount = 0;
    let capturedWorkflow:
        ResponseMetadataRuntimeContext['workflow'] | undefined;
    const generationRuntime: GenerationRuntime = {
        kind: 'test-runtime',
        async generate() {
            callCount += 1;
            if (callCount === 1) {
                return {
                    text: 'draft that should still be returned',
                    model: 'gpt-5-mini',
                    usage: {
                        promptTokens: 20,
                        completionTokens: 10,
                        totalTokens: 30,
                    },
                    provenance: 'Inferred',
                    citations: [],
                };
            }

            if (callCount === 2) {
                return {
                    text: 'not-json',
                    model: 'gpt-5-mini',
                    usage: {
                        promptTokens: 10,
                        completionTokens: 5,
                        totalTokens: 15,
                    },
                    provenance: 'Inferred',
                    citations: [],
                };
            }

            throw new Error(`Unexpected generation call ${callCount}`);
        },
    };

    const chatService = createChatService({
        generationRuntime,
        storeTrace: async () => undefined,
        buildResponseMetadata: (_generationMetadata, runtimeContext) => {
            capturedWorkflow = runtimeContext.workflow;
            return createMetadata();
        },
        defaultModel: 'gpt-5-mini',
        recordUsage: () => undefined,
        chatWorkflowConfig: {
            reviewLoopEnabled: true,
            maxIterations: 2,
            maxDurationMs: 15000,
        },
    });

    const response = await chatService.runChatMessages({
        messages: [{ role: 'user', content: 'Summarize this.' }],
        conversationSnapshot: 'Summarize this.',
        generation: {
            reasoningEffort: 'low',
            verbosity: 'low',
        },
    });

    assert.equal(response.message, 'draft that should still be returned');
    assert.equal(callCount, 2);
    assert.equal(capturedWorkflow?.status, 'degraded');
    assert.equal(
        capturedWorkflow?.terminationReason,
        'executor_error_fail_open'
    );
});

test('runChatMessages labels a regenerated draft unconfirmed when follow-up assessment fails', async () => {
    const chatService = createChatService({
        generationRuntime: createRuntime(),
        storeTrace: async () => undefined,
        buildResponseMetadata,
        defaultModel: 'gpt-5-mini',
        recordUsage: () => undefined,
        chatWorkflowConfig: {
            reviewLoopEnabled: true,
            maxIterations: 2,
            maxDurationMs: 15_000,
        },
        runReviewWorkflow: async (input) =>
            ({
                outcome: 'generated',
                generationResult: {
                    text: 'Node.js 26 is the latest release line.',
                    model: 'gpt-5-mini',
                    usage: {
                        promptTokens: 20,
                        completionTokens: 10,
                        totalTokens: 30,
                    },
                    provenance: 'Retrieved',
                    citations: [],
                },
                workflowLineage: {
                    workflowId: 'wf_search_repeated',
                    workflowName: input.workflowConfig.workflowName,
                    status: 'degraded',
                    terminationReason: 'executor_error_fail_open',
                    stepCount: 5,
                    maxSteps: 7,
                    maxSearchRecoveryCycles: 1,
                    steps: [
                        {
                            stepId: 'step_generate_1',
                            attempt: 1,
                            stepKind: 'generate',
                            startedAt: TEST_TIMESTAMP,
                            finishedAt: TEST_TIMESTAMP,
                            durationMs: 1,
                            outcome: {
                                status: 'executed',
                                summary: 'Generated initial draft response.',
                            },
                        },
                        {
                            stepId: 'step_assess_1',
                            parentStepId: 'step_generate_1',
                            attempt: 1,
                            stepKind: 'assess',
                            startedAt: TEST_TIMESTAMP,
                            finishedAt: TEST_TIMESTAMP,
                            durationMs: 1,
                            outcome: {
                                status: 'executed',
                                summary: 'Assessment requested a new search.',
                                signals: {
                                    reviewDecision: 'search',
                                    reviewReason:
                                        'The current source query already ran.',
                                    searchQuery: 'latest Node.js release lines',
                                    searchRecoveryOutcome: 'requested',
                                },
                            },
                        },
                        {
                            stepId: 'step_tool_1',
                            parentStepId: 'step_assess_1',
                            attempt: 1,
                            stepKind: 'tool',
                            startedAt: TEST_TIMESTAMP,
                            finishedAt: TEST_TIMESTAMP,
                            durationMs: 1,
                            outcome: {
                                status: 'executed',
                                summary: 'Follow-up retrieval completed.',
                                signals: {
                                    searchRecoveryOutcome: 'executed',
                                    searchQuery: 'latest Node.js release lines',
                                },
                            },
                        },
                        {
                            stepId: 'step_generate_2',
                            parentStepId: 'step_tool_1',
                            attempt: 1,
                            stepKind: 'generate',
                            startedAt: TEST_TIMESTAMP,
                            finishedAt: TEST_TIMESTAMP,
                            durationMs: 1,
                            outcome: {
                                status: 'executed',
                                summary: 'Generated from retrieved evidence.',
                                signals: {
                                    searchRecoveryOutcome: 'regenerated',
                                },
                            },
                        },
                        {
                            stepId: 'step_assess_2',
                            parentStepId: 'step_generate_2',
                            attempt: 1,
                            stepKind: 'assess',
                            startedAt: TEST_TIMESTAMP,
                            finishedAt: TEST_TIMESTAMP,
                            durationMs: 1,
                            outcome: {
                                status: 'failed',
                                summary: 'Follow-up assessment failed.',
                            },
                        },
                    ] as StepRecord[],
                },
            }) satisfies RunBoundedReviewWorkflowResult,
    });

    const response = await chatService.runChatMessages({
        messages: [
            { role: 'user', content: 'What is the current Node.js LTS?' },
        ],
        conversationSnapshot: 'What is the current Node.js LTS?',
        contextEnvelope: TEST_CONTEXT_ENVELOPE,
    });

    assert.match(
        response.message,
        /^Node\.js 26 is the latest release line\./u
    );
    assert.match(response.message, /current-fact claims.*unconfirmed/u);
    assert.equal(response.answerProvenanceEligible, true);
});

test('runChatMessages skips review loop when enabled but maxIterations is zero', async () => {
    let callCount = 0;
    const generationRuntime: GenerationRuntime = {
        kind: 'test-runtime',
        async generate() {
            callCount += 1;
            return {
                text: 'single pass response',
                model: 'gpt-5-mini',
                usage: {
                    promptTokens: 20,
                    completionTokens: 10,
                    totalTokens: 30,
                },
                provenance: 'Inferred',
                citations: [],
            };
        },
    };

    const chatService = createChatService({
        generationRuntime,
        storeTrace: async () => undefined,
        buildResponseMetadata: () => createMetadata(),
        defaultModel: 'gpt-5-mini',
        recordUsage: () => undefined,
        chatWorkflowConfig: {
            reviewLoopEnabled: true,
            maxIterations: 0,
            maxDurationMs: 15000,
        },
    });

    const response = await chatService.runChatMessages({
        messages: [{ role: 'user', content: 'Summarize this.' }],
        conversationSnapshot: 'Summarize this.',
    });

    assert.equal(response.message, 'single pass response');
    assert.equal(callCount, 1);
});

test('runChatMessages falls back to reviewed workflow behavior for unknown workflow mode id', async () => {
    let capturedWorkflow:
        ResponseMetadataRuntimeContext['workflow'] | undefined;
    let capturedWorkflowRunConfig:
        | {
              workflowName: string;
              maxIterations: number;
              maxDurationMs: number;
          }
        | undefined;

    const chatService = createChatService({
        generationRuntime: createRuntime(),
        storeTrace: async () => undefined,
        buildResponseMetadata: (_generationMetadata, runtimeContext) => {
            capturedWorkflow = runtimeContext.workflow;
            return createMetadata();
        },
        defaultModel: 'gpt-5-mini',
        recordUsage: () => undefined,
        chatWorkflowConfig: {
            modeId: 'unknown-profile',
            reviewLoopEnabled: true,
            maxIterations: 2,
            maxDurationMs: 15000,
        },
        runReviewWorkflow: async (input) => {
            capturedWorkflowRunConfig = input.workflowConfig;
            return {
                outcome: 'generated',
                generationResult: {
                    text: 'reviewed fallback response',
                    model: 'gpt-5-mini',
                    usage: {
                        promptTokens: 10,
                        completionTokens: 5,
                        totalTokens: 15,
                    },
                    provenance: 'Inferred',
                    citations: [],
                },
                workflowLineage: {
                    workflowId: 'wf_unknown_profile_fallback',
                    workflowName: input.workflowConfig.workflowName,
                    status: 'completed',
                    terminationReason: 'goal_satisfied',
                    stepCount: 1,
                    maxSteps: 3,
                    maxDurationMs: input.workflowConfig.maxDurationMs,
                    steps: [],
                },
            } satisfies RunBoundedReviewWorkflowResult;
        },
    });

    const response = await chatService.runChatMessages({
        messages: [{ role: 'user', content: 'Summarize this.' }],
        conversationSnapshot: 'Summarize this.',
    });

    assert.equal(response.message, 'reviewed fallback response');
    assert.equal(capturedWorkflowRunConfig?.workflowName, 'message_reviewed');
    assert.equal(capturedWorkflowRunConfig?.maxIterations, 2);
    assert.equal(capturedWorkflow?.workflowName, 'message_reviewed');
});

test('runChatMessages reserves Balanced recovery capacity without raising ordinary review iterations', async () => {
    let capturedMaxIterations: number | undefined;
    let capturedRecoveryCycles: number | undefined;
    let capturedReviewCycles: number | undefined;
    let capturedDeliberationCalls: number | undefined;
    const chatService = createChatService({
        generationRuntime: createRuntime(),
        storeTrace: async () => undefined,
        buildResponseMetadata: () => createMetadata(),
        defaultModel: 'gpt-5-mini',
        recordUsage: () => undefined,
        chatWorkflowConfig: {
            modeId: 'balanced',
            reviewLoopEnabled: true,
            maxIterations: 5,
            maxDurationMs: 15_000,
        },
        runReviewWorkflow: async (input) => {
            capturedMaxIterations = input.workflowConfig.maxIterations;
            capturedRecoveryCycles =
                input.workflowConfig.maxSearchRecoveryCycles;
            capturedReviewCycles =
                input.workflowConfig.executionLimits?.maxReviewCycles;
            capturedDeliberationCalls =
                input.workflowConfig.executionLimits?.maxDeliberationCalls;
            return {
                outcome: 'generated',
                generationResult: {
                    text: 'Balanced response.',
                    model: 'gpt-5-mini',
                    provenance: 'Inferred',
                    citations: [],
                },
                workflowLineage: {
                    workflowId: 'wf_balanced_recovery_budget',
                    workflowName: input.workflowConfig.workflowName,
                    status: 'completed',
                    terminationReason: 'goal_satisfied',
                    stepCount: 1,
                    maxSteps: 7,
                    maxDurationMs: input.workflowConfig.maxDurationMs,
                    maxSearchRecoveryCycles:
                        input.workflowConfig.maxSearchRecoveryCycles,
                    steps: [],
                },
            } satisfies RunBoundedReviewWorkflowResult;
        },
    });

    await chatService.runChatMessages({
        messages: [{ role: 'user', content: 'Summarize this.' }],
        conversationSnapshot: 'Summarize this.',
    });

    assert.equal(capturedMaxIterations, 1);
    assert.equal(capturedRecoveryCycles, 1);
    assert.equal(capturedReviewCycles, 2);
    assert.equal(capturedDeliberationCalls, 3);
});

test('runChatMessages forwards profile-owned review prompt config and module ids to workflow runtime', async () => {
    let capturedReviewDecisionPrompt: string | undefined;
    let capturedRevisionPromptPrefix: string | undefined;
    let capturedReviewModuleIds: string[] | undefined;

    const chatService = createChatService({
        generationRuntime: createRuntime(),
        storeTrace: async () => undefined,
        buildResponseMetadata: () => createMetadata(),
        defaultModel: 'gpt-5-mini',
        recordUsage: () => undefined,
        chatWorkflowConfig: {
            modeId: 'grounded',
            reviewLoopEnabled: true,
            maxIterations: 2,
            maxDurationMs: 15000,
        },
        runReviewWorkflow: async (input) => {
            capturedReviewDecisionPrompt = input.reviewDecisionPrompt;
            capturedRevisionPromptPrefix = input.revisionPromptPrefix;
            capturedReviewModuleIds = input.reviewModuleIds;
            return {
                outcome: 'generated',
                generationResult: {
                    text: 'workflow response',
                    model: input.generationRequest.model,
                    usage: {
                        promptTokens: 10,
                        completionTokens: 5,
                        totalTokens: 15,
                    },
                    provenance: 'Inferred',
                    citations: [],
                },
                workflowLineage: {
                    workflowId: 'wf_review_prompt_cfg',
                    workflowName: input.workflowConfig.workflowName,
                    status: 'completed',
                    terminationReason: 'goal_satisfied',
                    stepCount: 1,
                    maxSteps: 3,
                    maxDurationMs: input.workflowConfig.maxDurationMs,
                    steps: [],
                },
            } satisfies RunBoundedReviewWorkflowResult;
        },
    });

    await chatService.runChatMessages({
        messages: [{ role: 'user', content: 'Summarize this.' }],
        conversationSnapshot: 'Summarize this.',
    });

    assert.equal(typeof capturedReviewDecisionPrompt, 'string');
    assert.equal(typeof capturedRevisionPromptPrefix, 'string');
    assert.deepEqual(capturedReviewModuleIds, [
        'natural_human_style',
        'concise_answer',
    ]);
});

test('runChatMessages forwards planner seams into workflow runtime for reviewed lineage', async () => {
    let capturedPlannerStepRequestDefined = false;
    let capturedPlannerStepExecutorDefined = false;
    let capturedPlanContinuationBuilderDefined = false;

    const chatService = createChatService({
        generationRuntime: createRuntime(),
        storeTrace: async () => undefined,
        buildResponseMetadata: () => createMetadata(),
        defaultModel: 'gpt-5-mini',
        recordUsage: () => undefined,
        chatWorkflowConfig: {
            modeId: 'grounded',
            reviewLoopEnabled: true,
            maxIterations: 2,
            maxDurationMs: 15000,
        },
        runReviewWorkflow: async (input) => {
            capturedPlannerStepRequestDefined =
                input.plannerStepRequest !== undefined;
            capturedPlannerStepExecutorDefined =
                input.plannerStepExecutor !== undefined;
            capturedPlanContinuationBuilderDefined =
                input.planContinuationBuilder !== undefined;
            return {
                outcome: 'generated',
                generationResult: {
                    text: 'workflow response',
                    model: input.generationRequest.model,
                    usage: {
                        promptTokens: 10,
                        completionTokens: 5,
                        totalTokens: 15,
                    },
                    provenance: 'Inferred',
                    citations: [],
                },
                workflowLineage: {
                    workflowId: 'wf_planner_bridge',
                    workflowName: input.workflowConfig.workflowName,
                    status: 'completed',
                    terminationReason: 'goal_satisfied',
                    stepCount: 2,
                    maxSteps: 3,
                    maxDurationMs: input.workflowConfig.maxDurationMs,
                    steps: [
                        {
                            stepId: 'step_1',
                            attempt: 1,
                            stepKind: 'plan',
                            startedAt: new Date().toISOString(),
                            finishedAt: new Date().toISOString(),
                            durationMs: 1,
                            outcome: {
                                status: 'executed',
                                summary: 'Planner step from workflow runtime.',
                            },
                        },
                        {
                            stepId: 'step_2',
                            parentStepId: 'step_1',
                            attempt: 1,
                            stepKind: 'generate',
                            startedAt: new Date().toISOString(),
                            finishedAt: new Date().toISOString(),
                            durationMs: 1,
                            outcome: {
                                status: 'executed',
                                summary: 'Generated workflow response.',
                            },
                        },
                    ],
                },
            } satisfies RunBoundedReviewWorkflowResult;
        },
    });

    const response = await chatService.runChatMessages({
        messages: [{ role: 'user', content: 'Summarize this.' }],
        conversationSnapshot: 'Summarize this.',
        plannerStepRequest: {
            workflowId: 'wf_planner_request',
            workflowName: 'chat_orchestration',
            attempt: 1,
            request: {
                latestUserInput: 'Summarize this.',
                conversation: [{ role: 'user', content: 'Summarize this.' }],
                surface: 'web',
                trigger: { kind: 'submit' },
            },
            invocationContext: {
                owner: 'workflow',
                workflowName: 'chat_orchestration',
                stepKind: 'plan',
                purpose: 'chat_orchestrator_action_selection',
            },
            capabilityProfiles: [],
        },
        plannerStepExecutor: async () => ({
            plan: {
                action: 'message',
                modality: 'text',
                safetyTier: 'Low',
                reasoning: 'Planner execution context forwarding test.',
                generation: {
                    reasoningEffort: 'low',
                    verbosity: 'medium',
                },
            },
            execution: {
                status: 'executed',
                purpose: 'chat_orchestrator_action_selection',
                contractType: 'structured',
                durationMs: 4,
            },
            ingestion: {
                outputApplyOutcome: 'accepted',
                fallbackTier: 'none',
                correctionCodes: [],
                outOfContractFields: [],
                authorityFieldAttempts: [],
            },
            diagnostics: {
                rawToolIntentPresent: false,
                normalizedToolIntentPresent: false,
                toolIntentRejected: false,
                toolIntentRejectionReasons: [],
            },
        }),
        planContinuationBuilder: (input) => ({
            continuation: 'continue_message',
            messagesWithHints: input.baseMessagesWithHints,
            generationRequest: input.baseGenerationRequest,
            conversationSnapshot: 'planner continuation snapshot',
            contextEnvelope: input.contextEnvelope,
            plannerSummary: {
                executionPlan: input.plannerStepResult.plan,
                generationForExecution: input.plannerStepResult.plan.generation,
                selectedResponseProfile: {
                    id: 'openai-text-fast',
                    provider: 'openai',
                    providerModel: 'gpt-5-mini',
                    capabilities: {
                        canReact: true,
                        canGenerateImages: true,
                        canUseTts: true,
                        canUseSearch: true,
                        canUseTools: true,
                    },
                },
                originalSelectedProfileId: 'openai-text-fast',
                effectiveSelectedProfileId: 'openai-text-fast',
                toolRequestContext: {
                    toolName: 'web_search',
                    requested: false,
                    eligible: false,
                },
                plannerDiagnostics: {
                    rawToolIntentPresent: false,
                    normalizedToolIntentPresent: false,
                    toolIntentRejected: false,
                    toolIntentRejectionReasons: [],
                },
                plannerApplyOutcome: 'applied',
                plannerMattered: true,
                plannerMatteredControlIds: [],
                fallbackReasons: [],
                fallbackRollupSelectionSource: 'planner',
                modality: 'text',
                safetyTier: 'Low',
                searchRequested: false,
            },
        }),
    });

    assert.equal(response.message, 'workflow response');
    assert.equal(capturedPlannerStepRequestDefined, true);
    assert.equal(capturedPlannerStepExecutorDefined, true);
    assert.equal(capturedPlanContinuationBuilderDefined, true);
});

test('runChatMessages executes fast workflow mode as minimal workflow with one generate step', async () => {
    let generationCalls = 0;
    let capturedWorkflow:
        ResponseMetadataRuntimeContext['workflow'] | undefined;
    let capturedWorkflowRunConfig:
        | {
              workflowName: string;
              maxIterations: number;
              maxDurationMs: number;
          }
        | undefined;
    const generationRuntime: GenerationRuntime = {
        kind: 'test-runtime',
        async generate() {
            generationCalls += 1;
            return {
                text: 'reviewed response',
                model: 'gpt-5-mini',
                usage: {
                    promptTokens: 12,
                    completionTokens: 6,
                    totalTokens: 18,
                },
                provenance: 'Inferred',
                citations: [],
            };
        },
    };

    const chatService = createChatService({
        generationRuntime,
        storeTrace: async () => undefined,
        buildResponseMetadata: (_generationMetadata, runtimeContext) => {
            capturedWorkflow = runtimeContext.workflow;
            return createMetadata();
        },
        defaultModel: 'gpt-5-mini',
        recordUsage: () => undefined,
        chatWorkflowConfig: {
            modeId: 'balanced',
            reviewLoopEnabled: false,
            maxIterations: 9,
            maxDurationMs: 15000,
        },
        runReviewWorkflow: async (input) => {
            capturedWorkflowRunConfig = input.workflowConfig;
            return {
                outcome: 'generated',
                generationResult: await generationRuntime.generate(
                    input.generationRequest
                ),
                workflowLineage: {
                    workflowId: 'wf_generate_only',
                    workflowName: input.workflowConfig.workflowName,
                    status: 'completed',
                    terminationReason: 'goal_satisfied',
                    stepCount: 1,
                    maxSteps: 1,
                    maxDurationMs: input.workflowConfig.maxDurationMs,
                    steps: [
                        {
                            stepId: 'step_1',
                            attempt: 1,
                            stepKind: 'generate',
                            startedAt: new Date().toISOString(),
                            finishedAt: new Date().toISOString(),
                            durationMs: 1,
                            outcome: {
                                status: 'executed',
                                summary: 'Generated initial draft response.',
                            },
                        },
                    ],
                },
            } satisfies RunBoundedReviewWorkflowResult;
        },
    });

    const response = await chatService.runChatMessages({
        messages: [{ role: 'user', content: 'Summarize this.' }],
        conversationSnapshot: 'Summarize this.',
    });

    assert.equal(response.message, 'reviewed response');
    assert.equal(generationCalls, 1);
    assert.ok(capturedWorkflowRunConfig !== undefined);
    assert.equal(
        capturedWorkflowRunConfig?.workflowName,
        'message_generate_only'
    );
    assert.ok(capturedWorkflow !== undefined);
    assert.equal(capturedWorkflow?.workflowName, 'message_generate_only');
});

test('runChatMessages handles surfaced no-generation reasons without runtime fallback generation', async () => {
    const surfacedReasons: Array<
        Extract<
            import('@footnote/contracts/policy').WorkflowTerminationReason,
            'transition_blocked_by_policy' | 'executor_error_fail_open'
        >
    > = ['transition_blocked_by_policy', 'executor_error_fail_open'];

    for (const terminationReason of surfacedReasons) {
        let generationCalls = 0;
        let traceMetadata: ResponseMetadata | undefined;
        let publicationRequested = false;
        const usageRecords: BackendLLMCostRecord[] = [];
        const generationRuntime: GenerationRuntime = {
            kind: 'test-runtime',
            async generate() {
                generationCalls += 1;
                return {
                    text: 'should not run',
                    model: 'gpt-5-mini',
                    usage: {
                        promptTokens: 10,
                        completionTokens: 5,
                        totalTokens: 15,
                    },
                    provenance: 'Inferred',
                    citations: [],
                };
            },
        };

        const chatService = createChatService({
            generationRuntime,
            storeTrace: async (metadata, _candidates, publicationSource) => {
                traceMetadata = metadata;
                publicationRequested = publicationSource !== undefined;
            },
            buildResponseMetadata,
            defaultModel: 'gpt-5-mini',
            recordUsage: (record) => {
                usageRecords.push(record);
            },
            chatWorkflowConfig: {
                reviewLoopEnabled: true,
                maxIterations: 1,
                maxDurationMs: 15000,
            },
            runReviewWorkflow: async () =>
                ({
                    outcome: 'no_generation',
                    workflowLineage: {
                        workflowId: `wf_surface_${terminationReason}`,
                        workflowName: 'message_reviewed',
                        status: 'degraded',
                        terminationReason,
                        stepCount: 0,
                        maxSteps: 3,
                        maxDurationMs: 15000,
                        steps: [],
                    },
                }) satisfies RunBoundedReviewWorkflowResult,
        });

        const response = await chatService.runChatMessages({
            messages: [{ role: 'user', content: 'Summarize this.' }],
            conversationSnapshot: 'Summarize this.',
        });

        assert.equal(generationCalls, 0);
        assert.equal(usageRecords.length, 0);
        assert.equal(
            response.message,
            'I could not generate a response for this request.'
        );
        assert.equal(response.answerProvenanceEligible, false);
        assert.equal(publicationRequested, false);
        assert.equal(
            response.metadata.workflow?.terminationReason,
            terminationReason
        );
        assert.equal(
            traceMetadata?.workflow?.terminationReason,
            terminationReason
        );
        const fallbackExecution = response.metadata.execution?.find(
            (event) =>
                event.kind === 'generation' &&
                event.profileId === 'workflow_internal_fallback'
        );
        assert.equal(fallbackExecution, undefined);
    }
});

test('runChatMessages uses one bounded fallback for an unmapped no-generation reason', async () => {
    let generationCalls = 0;
    const chatService = createChatService({
        generationRuntime: {
            kind: 'test-runtime',
            async generate() {
                generationCalls += 1;
                return {
                    text: 'bounded fallback response',
                    model: 'gpt-5-mini',
                    usage: {
                        promptTokens: 10,
                        completionTokens: 5,
                        totalTokens: 15,
                    },
                    provenance: 'Inferred',
                    citations: [],
                };
            },
        },
        storeTrace: async () => undefined,
        buildResponseMetadata,
        defaultModel: 'gpt-5-mini',
        recordUsage: () => undefined,
        chatWorkflowConfig: {
            reviewLoopEnabled: true,
            maxIterations: 1,
            maxDurationMs: 15000,
        },
        runReviewWorkflow: async () =>
            ({
                outcome: 'no_generation',
                workflowLineage: {
                    workflowId: 'wf_unmapped_no_generation',
                    workflowName: 'message_reviewed',
                    status: 'degraded',
                    terminationReason: 'max_tool_calls_reached',
                    stepCount: 1,
                    maxSteps: 3,
                    maxDurationMs: 15000,
                    steps: [],
                },
            }) satisfies RunBoundedReviewWorkflowResult,
    });

    const response = await chatService.runChatMessages({
        messages: [{ role: 'user', content: 'Answer this without retrieval.' }],
        conversationSnapshot: 'Answer this without retrieval.',
    });

    assert.equal(generationCalls, 1);
    assert.equal(response.message, 'bounded fallback response');
    assert.equal(response.answerProvenanceEligible, true);
    assert.equal(
        response.metadata.workflow?.terminationReason,
        'max_tool_calls_reached'
    );
});

test('runChatMessages handles internal no-generation reasons with fallback generation marker and preserved lineage', async () => {
    const internalReasons: Array<
        Extract<
            import('@footnote/contracts/policy').WorkflowTerminationReason,
            | 'budget_exhausted_steps'
            | 'budget_exhausted_tokens'
            | 'budget_exhausted_time'
        >
    > = [
        'budget_exhausted_steps',
        'budget_exhausted_tokens',
        'budget_exhausted_time',
    ];

    for (const terminationReason of internalReasons) {
        let generationCalls = 0;
        let capturedGenerationExecution:
            | NonNullable<
                  ResponseMetadataRuntimeContext['executionContext']
              >['generation']
            | undefined;
        const usageRecords: BackendLLMCostRecord[] = [];
        let traceMetadata: ResponseMetadata | undefined;
        const generationRuntime: GenerationRuntime = {
            kind: 'test-runtime',
            async generate() {
                generationCalls += 1;
                return {
                    text: 'fallback single-pass response',
                    model: 'gpt-5-mini',
                    usage: {
                        promptTokens: 18,
                        completionTokens: 9,
                        totalTokens: 27,
                    },
                    provenance: 'Inferred',
                    citations: [],
                };
            },
        };

        const chatService = createChatService({
            generationRuntime,
            storeTrace: async (metadata) => {
                traceMetadata = metadata;
            },
            buildResponseMetadata: (_generationMetadata, runtimeContext) => {
                capturedGenerationExecution =
                    runtimeContext.executionContext?.generation;
                return buildResponseMetadata(
                    _generationMetadata,
                    runtimeContext
                );
            },
            defaultModel: 'gpt-5-mini',
            recordUsage: (record) => {
                usageRecords.push(record);
            },
            chatWorkflowConfig: {
                reviewLoopEnabled: true,
                maxIterations: 1,
                maxDurationMs: 15000,
            },
            runReviewWorkflow: async () =>
                ({
                    outcome: 'no_generation',
                    workflowLineage: {
                        workflowId: `wf_internal_${terminationReason}`,
                        workflowName: 'message_reviewed',
                        status: 'degraded',
                        terminationReason,
                        stepCount: 0,
                        maxSteps: 3,
                        maxDurationMs: 15000,
                        steps: [],
                        ...(terminationReason === 'budget_exhausted_tokens' && {
                            effectiveLimits: [
                                {
                                    key: 'maxTokensTotal' as const,
                                    state: 'enforced' as const,
                                    value: 100,
                                    stoppedRun: true,
                                },
                            ],
                            limitStop: {
                                stoppedByLimit: true,
                                terminationReason,
                                exhaustedLimitKey: 'maxTokensTotal' as const,
                            },
                        }),
                    },
                }) satisfies RunBoundedReviewWorkflowResult,
        });

        const response = await chatService.runChatMessages({
            messages: [{ role: 'user', content: 'Summarize this.' }],
            conversationSnapshot: 'Summarize this.',
        });

        const tokenBudgetExhausted =
            terminationReason === 'budget_exhausted_tokens';
        assert.equal(generationCalls, tokenBudgetExhausted ? 0 : 1);
        assert.equal(usageRecords.length, tokenBudgetExhausted ? 0 : 1);
        assert.equal(
            response.message,
            tokenBudgetExhausted
                ? 'I could not generate a response for this request.'
                : 'fallback single-pass response'
        );
        assert.equal(
            response.metadata.workflow?.terminationReason,
            terminationReason
        );
        assert.equal(
            traceMetadata?.workflow?.terminationReason,
            terminationReason
        );
        const fallbackExecution = response.metadata.execution?.find(
            (event) => event.kind === 'generation'
        );
        if (tokenBudgetExhausted) {
            assert.equal(fallbackExecution, undefined);
            assert.equal(capturedGenerationExecution, undefined);
        } else {
            assert.ok(fallbackExecution);
            assert.ok(capturedGenerationExecution);
            assert.notEqual(
                fallbackExecution.profileId,
                'workflow_internal_fallback'
            );
            assert.equal(
                fallbackExecution.profileId,
                capturedGenerationExecution.profileId
            );
            assert.equal(
                fallbackExecution.provider,
                capturedGenerationExecution.provider
            );
        }
    }
});

test('runChatMessages preserves no-generation lineage when fallback routing chain exhausts', async () => {
    let generationCalls = 0;
    const usageRecords: BackendLLMCostRecord[] = [];
    let traceMetadata: ResponseMetadata | undefined;
    const generationRuntime: GenerationRuntime = {
        kind: 'test-runtime',
        async generate() {
            generationCalls += 1;
            throw new Error('401 unauthorized');
        },
    };

    const chatService = createChatService({
        generationRuntime,
        storeTrace: async (metadata) => {
            traceMetadata = metadata;
        },
        buildResponseMetadata,
        defaultModel: 'gpt-5-mini',
        recordUsage: (record) => {
            usageRecords.push(record);
        },
        chatWorkflowConfig: {
            modeId: 'grounded',
            reviewLoopEnabled: true,
            maxIterations: 1,
            maxDurationMs: 15000,
        },
        runReviewWorkflow: async () =>
            ({
                outcome: 'no_generation',
                workflowLineage: {
                    workflowId: 'wf_internal_routing_exhausted',
                    workflowName: 'message_reviewed',
                    status: 'degraded',
                    terminationReason: 'budget_exhausted_steps',
                    stepCount: 0,
                    maxSteps: 3,
                    maxDurationMs: 15000,
                    steps: [],
                },
            }) satisfies RunBoundedReviewWorkflowResult,
    });

    const response = await chatService.runChatMessages({
        messages: [{ role: 'user', content: 'Summarize this.' }],
        conversationSnapshot: 'Summarize this.',
    });

    assert.equal(generationCalls, 1);
    assert.equal(usageRecords.length, 0);
    assert.equal(
        response.message,
        'I could not generate a response for this request.'
    );
    assert.equal(response.answerProvenanceEligible, false);
    assert.equal(
        response.metadata.workflow?.terminationReason,
        'budget_exhausted_steps'
    );
    assert.equal(
        traceMetadata?.workflow?.terminationReason,
        'budget_exhausted_steps'
    );
    const fallbackExecution = response.metadata.execution?.find(
        (event) =>
            event.kind === 'generation' &&
            event.profileId === 'workflow_internal_fallback'
    );
    assert.equal(fallbackExecution, undefined);
});

test('runChatMessages attributes a failed workflow route to the actual Terra attempt', async () => {
    const response = await createChatService({
        generationRuntime: {
            kind: 'test-runtime',
            async generate() {
                throw new Error(
                    'generation should be blocked by the test limit'
                );
            },
        },
        storeTrace: async () => undefined,
        buildResponseMetadata,
        defaultModel: 'gpt-5.6-luna',
        defaultProvider: 'openai',
        recordUsage: () => undefined,
        chatWorkflowConfig: {
            modeId: 'grounded',
            reviewLoopEnabled: true,
            maxIterations: 1,
            maxDurationMs: 15_000,
        },
        runReviewWorkflow: async () =>
            ({
                outcome: 'no_generation',
                workflowLineage: {
                    workflowId: 'wf_terra_failure',
                    workflowName: 'message_reviewed',
                    status: 'degraded',
                    terminationReason: 'budget_exhausted_tokens',
                    stepCount: 1,
                    maxSteps: 3,
                    maxDurationMs: 15_000,
                    effectiveLimits: [
                        {
                            key: 'maxTokensTotal',
                            state: 'enforced',
                            value: 100,
                            stoppedRun: true,
                        },
                    ],
                    limitStop: {
                        stoppedByLimit: true,
                        terminationReason: 'budget_exhausted_tokens',
                        exhaustedLimitKey: 'maxTokensTotal',
                    },
                    steps: [
                        {
                            stepId: 'step_generate',
                            stepKind: 'generate',
                            attempt: 1,
                            reasonCode: 'routing_chain_non_transient_error',
                            startedAt: TEST_TIMESTAMP,
                            finishedAt: TEST_TIMESTAMP,
                            durationMs: 1,
                            outcome: {
                                status: 'failed',
                                summary:
                                    'Terra failed before producing output.',
                                signals: {
                                    routedProfileId: null,
                                    routedProvider: null,
                                    routedModel: null,
                                    routingChainAttemptCount: 2,
                                    routingChainAttemptsJson: JSON.stringify([
                                        {
                                            index: 0,
                                            profileId: 'deepseek-route',
                                            provider: 'openrouter',
                                            model: 'deepseek-v4-flash',
                                            status: 'skipped_ineligible',
                                            chooseOneUsed: false,
                                        },
                                        {
                                            index: 1,
                                            profileId: 'openai-text-medium',
                                            provider: 'openai',
                                            model: 'gpt-5.6-terra',
                                            status: 'failed_non_transient_stopped',
                                            reasonCode:
                                                'routing_chain_non_transient_error',
                                            chooseOneUsed: false,
                                        },
                                    ]),
                                },
                            },
                        },
                    ],
                },
            }) satisfies RunBoundedReviewWorkflowResult,
    }).runChatMessages({
        messages: [{ role: 'user', content: 'Explain the failure.' }],
        conversationSnapshot: 'Explain the failure.',
        model: 'gpt-5.6-luna',
    });

    const generation = response.metadata.execution?.find(
        (event) => event.kind === 'generation'
    );
    assert.deepEqual(
        generation && {
            profileId: generation.profileId,
            effectiveProfileId: generation.effectiveProfileId,
            provider: generation.provider,
            model: generation.model,
        },
        {
            profileId: 'openai-text-medium',
            effectiveProfileId: 'openai-text-medium',
            provider: 'openai',
            model: 'gpt-5.6-terra',
        }
    );
    assert.equal(generation?.status, 'failed');
    assert.equal(response.metadata.modelVersion, 'gpt-5.6-terra');
    assert.doesNotMatch(
        JSON.stringify(generation),
        /openai-json-optimized|gpt-5\.6-luna/u
    );
});

test('runChatMessages keeps original profile distinct from the successful fallback route', async () => {
    const response = await createChatService({
        generationRuntime: {
            kind: 'test-runtime',
            async generate() {
                throw new Error('workflow result should provide the response');
            },
        },
        storeTrace: async () => undefined,
        buildResponseMetadata,
        defaultModel: 'gpt-5.6-luna',
        defaultProvider: 'openrouter',
        recordUsage: () => undefined,
        chatWorkflowConfig: {
            modeId: 'grounded',
            reviewLoopEnabled: true,
            maxIterations: 1,
            maxDurationMs: 15_000,
        },
        runReviewWorkflow: async () =>
            ({
                outcome: 'generated',
                generationResult: {
                    text: 'fallback response',
                    model: 'gpt-5.6-terra',
                    provenance: 'Inferred',
                    citations: [],
                },
                workflowLineage: {
                    workflowId: 'wf_fallback_success',
                    workflowName: 'message_reviewed',
                    status: 'completed',
                    terminationReason: 'goal_satisfied',
                    stepCount: 1,
                    maxSteps: 3,
                    maxDurationMs: 15_000,
                    steps: [
                        {
                            stepId: 'step_generate',
                            stepKind: 'generate',
                            attempt: 1,
                            startedAt: TEST_TIMESTAMP,
                            finishedAt: TEST_TIMESTAMP,
                            durationMs: 1,
                            outcome: {
                                status: 'executed',
                                summary: 'Fallback route generated a response.',
                                signals: {
                                    routedProfileId: 'openai-text-medium',
                                    routedProvider: 'openai',
                                    routedModel: 'gpt-5.6-terra',
                                    routingChainAttemptCount: 2,
                                    routingChainAttemptsJson: JSON.stringify([
                                        {
                                            index: 0,
                                            profileId: 'openrouter-deepseek',
                                            provider: 'openrouter',
                                            model: 'deepseek-v4-flash',
                                            status: 'failed_transient_advanced',
                                            chooseOneUsed: false,
                                        },
                                        {
                                            index: 1,
                                            profileId: 'openai-text-medium',
                                            provider: 'openai',
                                            model: 'gpt-5.6-terra',
                                            status: 'executed',
                                            chooseOneUsed: false,
                                        },
                                    ]),
                                },
                            },
                        },
                    ],
                },
            }) satisfies RunBoundedReviewWorkflowResult,
    }).runChatMessages({
        messages: [{ role: 'user', content: 'Answer with fallback.' }],
        conversationSnapshot: 'Answer with fallback.',
        executionContext: {
            generation: {
                status: 'executed',
                profileId: 'openai-text-medium',
                originalProfileId: 'openrouter-deepseek',
                effectiveProfileId: 'openai-text-medium',
                provider: 'openai',
                model: 'gpt-5.6-terra',
            },
        },
    });

    const generation = response.metadata.execution?.find(
        (event) => event.kind === 'generation'
    );
    assert.ok(generation);
    assert.equal(generation.originalProfileId, 'openrouter-deepseek');
    assert.equal(generation.profileId, 'openai-text-medium');
    assert.equal(generation.effectiveProfileId, 'openai-text-medium');
    assert.equal(generation.provider, 'openai');
    assert.equal(generation.model, 'gpt-5.6-terra');
});

test('runChatMessages keeps temporary route receipts while attributing automatic fallback only to the fallback provider', async () => {
    const openAiProfile = {
        id: 'openai-billing-route',
        description: 'OpenAI route used to exercise temporary availability.',
        provider: 'openai',
        providerModel: 'gpt-5.6-terra',
        enabled: true,
        tierBindings: [],
        capabilities: {
            canUseSearch: false,
            supportedReasoningEfforts: ['none'],
        },
        maxOutputTokens: 128_000,
    } satisfies ModelProfile;
    const fallbackProfile = {
        id: 'fallback-ollama-route',
        description: 'Fallback route used to preserve an answer.',
        provider: 'ollama',
        providerModel: 'qwen3.5:cloud',
        enabled: true,
        tierBindings: [],
        capabilities: {
            canUseSearch: false,
            supportedReasoningEfforts: ['none'],
        },
        maxOutputTokens: 128_000,
    } satisfies ModelProfile;
    const providerAvailability = createProviderAvailabilityStore({
        now: () => 50_000,
        ttlMs: 1_000,
    });
    const calls: Array<{ provider: string | undefined; model: string }> = [];
    let openAiAttempts = 0;
    const generationRuntime: GenerationRuntime = {
        kind: 'test-runtime',
        async generate(request) {
            if (request.model === undefined) {
                throw new Error(
                    'Expected routed generation to select a model.'
                );
            }
            calls.push({ provider: request.provider, model: request.model });
            if (request.provider === 'openai') {
                openAiAttempts += 1;
                if (openAiAttempts === 1) {
                    throw new GenerationRuntimeError(
                        'OpenAI billing quota is unavailable.',
                        {
                            classification: 'provider_temporary_unavailable',
                            availabilityReason: 'billing_or_quota',
                        }
                    );
                }
                return {
                    text: 'explicit OpenAI answer',
                    model: request.model,
                    completion: {
                        status: 'completed',
                        visibleTextLength: 22,
                    },
                    usage: {
                        promptTokens: 10,
                        completionTokens: 3,
                        totalTokens: 13,
                    },
                    provenance: 'Inferred',
                    citations: [],
                };
            }
            return {
                text: 'automatic fallback answer',
                model: request.model,
                completion: {
                    status: 'completed',
                    visibleTextLength: 25,
                },
                usage: {
                    promptTokens: 10,
                    completionTokens: 3,
                    totalTokens: 13,
                },
                provenance: 'Inferred',
                citations: [],
            };
        },
    };
    const routeThroughTestProfiles = async (
        input: Parameters<typeof runBoundedReviewWorkflow>[0]
    ): Promise<RunBoundedReviewWorkflowResult> => {
        const explicitSelection =
            input.stepRoutingChainSet?.generateCandidates[0]
                ?.selectionSource === 'explicit';
        return await runBoundedReviewWorkflow({
            ...input,
            workflowConfig: {
                ...input.workflowConfig,
                maxIterations: 0,
                executionLimits: {
                    maxWorkflowSteps: 2,
                    maxToolCalls: 0,
                    maxDeliberationCalls: 0,
                    maxTokensTotal:
                        input.workflowConfig.executionLimits?.maxTokensTotal ??
                        128_000,
                    maxDurationMs: input.workflowConfig.maxDurationMs,
                },
            },
            workflowPolicy: {
                enablePlanning: false,
                enableToolUse: false,
                enableReplanning: false,
                enableGeneration: true,
                enableAssessment: false,
                enableRevision: false,
            },
            stepRoutingChainSet: {
                enabledProfilesById: new Map<string, ModelProfile>([
                    [openAiProfile.id, openAiProfile],
                    [fallbackProfile.id, fallbackProfile],
                ]),
                generateCandidates: [
                    {
                        profileId: openAiProfile.id,
                        ...(explicitSelection && {
                            selectionSource: 'explicit' as const,
                        }),
                        chooseOneUsed: false,
                    },
                    {
                        profileId: fallbackProfile.id,
                        chooseOneUsed: false,
                    },
                ],
                assessCandidates: [],
                providerAvailability,
            },
        });
    };
    const chatService = createChatService({
        generationRuntime,
        storeTrace: async () => undefined,
        buildResponseMetadata,
        defaultModel: openAiProfile.providerModel,
        defaultProvider: openAiProfile.provider,
        recordUsage: () => undefined,
        chatWorkflowConfig: {
            modeId: 'grounded',
            reviewLoopEnabled: true,
            maxIterations: 1,
            maxDurationMs: 15_000,
        },
        runReviewWorkflow: routeThroughTestProfiles,
    });

    const firstAutomatic = await chatService.runChatMessages({
        messages: [{ role: 'user', content: 'Answer automatically.' }],
        conversationSnapshot: 'Answer automatically.',
    });
    const secondAutomatic = await chatService.runChatMessages({
        messages: [{ role: 'user', content: 'Answer automatically again.' }],
        conversationSnapshot: 'Answer automatically again.',
    });
    const explicitlySelected = await chatService.runChatMessages({
        messages: [{ role: 'user', content: 'Use OpenAI explicitly.' }],
        conversationSnapshot: 'Use OpenAI explicitly.',
        routingRequest: {
            generateProfileId: openAiProfile.id,
            trigger: { kind: 'submit', messageId: 'explicit-openai' },
        },
    });

    assert.equal(firstAutomatic.message, 'automatic fallback answer');
    assert.equal(secondAutomatic.message, 'automatic fallback answer');
    assert.equal(explicitlySelected.message, 'explicit OpenAI answer');
    assert.deepEqual(calls, [
        { provider: 'openai', model: openAiProfile.providerModel },
        { provider: 'ollama', model: fallbackProfile.providerModel },
        { provider: 'ollama', model: fallbackProfile.providerModel },
        { provider: 'openai', model: openAiProfile.providerModel },
    ]);

    const routingAttemptsFor = (response: typeof secondAutomatic) => {
        const generateStep = response.metadata.workflow?.steps.find(
            (step) => step.stepKind === 'generate'
        );
        const routingAttempts =
            generateStep?.attempts?.flatMap(
                (attempt) => attempt.routingAttempts ?? []
            ) ?? [];
        if (routingAttempts.length === 0) {
            throw new Error('Expected canonical generation route attempts.');
        }
        return routingAttempts;
    };

    assert.deepEqual(
        routingAttemptsFor(firstAutomatic).map((attempt) => ({
            profileId: attempt.profileId,
            status: attempt.status,
            reasonCode: attempt.reasonCode,
            temporaryUnavailableReason: attempt.temporaryUnavailableReason,
        })),
        [
            {
                profileId: openAiProfile.id,
                status: 'failed_transient_advanced',
                reasonCode: 'routing_chain_temporary_unavailable',
                temporaryUnavailableReason: 'billing_or_quota',
            },
            {
                profileId: fallbackProfile.id,
                status: 'executed',
                reasonCode: undefined,
                temporaryUnavailableReason: undefined,
            },
        ]
    );

    const secondGeneration = secondAutomatic.metadata.execution?.find(
        (event) => event.kind === 'generation'
    );
    assert.ok(secondGeneration?.kind === 'generation');
    assert.deepEqual(
        secondGeneration && {
            profileId: secondGeneration.profileId,
            effectiveProfileId: secondGeneration.effectiveProfileId,
            provider: secondGeneration.provider,
            model: secondGeneration.model,
        },
        {
            profileId: fallbackProfile.id,
            effectiveProfileId: fallbackProfile.id,
            provider: fallbackProfile.provider,
            model: fallbackProfile.providerModel,
        }
    );
    assert.deepEqual(
        routingAttemptsFor(secondAutomatic).map((attempt) => ({
            profileId: attempt.profileId,
            status: attempt.status,
            reasonCode: attempt.reasonCode,
            temporaryUnavailableReason: attempt.temporaryUnavailableReason,
        })),
        [
            {
                profileId: openAiProfile.id,
                status: 'skipped_temporary_unavailable',
                reasonCode: 'routing_chain_temporary_unavailable',
                temporaryUnavailableReason: 'billing_or_quota',
            },
            {
                profileId: fallbackProfile.id,
                status: 'executed',
                reasonCode: undefined,
                temporaryUnavailableReason: undefined,
            },
        ]
    );
    assert.equal(
        explicitlySelected.metadata.execution?.find(
            (event) => event.kind === 'generation'
        )?.provider,
        'openai'
    );
});

test('runChatMessages keeps no-generation surfaced when execution policy disables fallback generation', async () => {
    let generationCalls = 0;
    let traceMetadata: ResponseMetadata | undefined;
    const usageRecords: BackendLLMCostRecord[] = [];
    const generationRuntime: GenerationRuntime = {
        kind: 'test-runtime',
        async generate() {
            generationCalls += 1;
            return {
                text: 'should not run when fail-open fallback is disabled',
                model: 'gpt-5-mini',
                usage: {
                    promptTokens: 10,
                    completionTokens: 5,
                    totalTokens: 15,
                },
                provenance: 'Inferred',
                citations: [],
            };
        },
    };

    const ExecutionContract = resolveExecutionContract({
        presetId: 'quality-grounded',
        overrides: {
            failOpen: {
                authority: 'backend',
                allowFallbackGeneration: false,
                fallbackTemperature: 'deterministic',
            },
        },
    }).policyContract;

    const chatService = createChatService({
        generationRuntime,
        storeTrace: async (metadata) => {
            traceMetadata = metadata;
        },
        buildResponseMetadata,
        defaultModel: 'gpt-5-mini',
        recordUsage: (record) => {
            usageRecords.push(record);
        },
        chatWorkflowConfig: {
            reviewLoopEnabled: true,
            maxIterations: 1,
            maxDurationMs: 15000,
        },
        runReviewWorkflow: async () =>
            ({
                outcome: 'no_generation',
                workflowLineage: {
                    workflowId: 'wf_internal_budget_exhausted_steps',
                    workflowName: 'message_reviewed',
                    status: 'degraded',
                    terminationReason: 'budget_exhausted_steps',
                    stepCount: 0,
                    maxSteps: 3,
                    maxDurationMs: 15000,
                    steps: [],
                },
            }) satisfies RunBoundedReviewWorkflowResult,
    });

    const response = await chatService.runChatMessages({
        messages: [{ role: 'user', content: 'Summarize this.' }],
        conversationSnapshot: 'Summarize this.',
        ExecutionContract,
    });

    assert.equal(generationCalls, 0);
    assert.equal(usageRecords.length, 0);
    assert.equal(
        response.message,
        'I could not generate a response for this request.'
    );
    assert.equal(response.answerProvenanceEligible, false);
    assert.equal(
        response.metadata.workflow?.terminationReason,
        'budget_exhausted_steps'
    );
    assert.equal(
        traceMetadata?.workflow?.terminationReason,
        'budget_exhausted_steps'
    );
    const fallbackExecution = response.metadata.execution?.find(
        (event) =>
            event.kind === 'generation' &&
            event.profileId === 'workflow_internal_fallback'
    );
    assert.equal(fallbackExecution, undefined);
});

test('runChatMessages surfaces no-generation when direct generation routing chain exhausts', async () => {
    let generationCalls = 0;
    const usageRecords: BackendLLMCostRecord[] = [];
    let traceMetadata: ResponseMetadata | undefined;
    const generationRuntime: GenerationRuntime = {
        kind: 'test-runtime',
        async generate() {
            generationCalls += 1;
            throw new Error('401 unauthorized');
        },
    };

    const chatService = createChatService({
        generationRuntime,
        storeTrace: async (metadata) => {
            traceMetadata = metadata;
        },
        buildResponseMetadata,
        defaultModel: 'gpt-5-mini',
        recordUsage: (record) => {
            usageRecords.push(record);
        },
        chatWorkflowConfig: {
            modeId: 'grounded',
            reviewLoopEnabled: false,
            maxIterations: 1,
            maxDurationMs: 15000,
        },
    });

    const response = await chatService.runChatMessages({
        messages: [{ role: 'user', content: 'Summarize this.' }],
        conversationSnapshot: 'Summarize this.',
    });

    assert.equal(generationCalls, 1);
    assert.equal(usageRecords.length, 0);
    assert.equal(
        response.message,
        'I could not generate a response for this request.'
    );
    assert.equal(response.answerProvenanceEligible, false);
    assert.equal(traceMetadata?.workflow, undefined);
});

test('runChatMessages keeps workflow execution policy gated by the execution contract response mode', async () => {
    const runWithPolicyPreset = async (
        presetId: 'fast-direct' | 'quality-grounded'
    ): Promise<{
        reviewWorkflowCalls: number;
        directGenerationCalls: number;
        message: string;
    }> => {
        let reviewWorkflowCalls = 0;
        let directGenerationCalls = 0;
        const ExecutionContract = resolveExecutionContract({
            presetId,
        }).policyContract;
        const generationRuntime: GenerationRuntime = {
            kind: 'test-runtime',
            async generate() {
                directGenerationCalls += 1;
                return {
                    text: 'direct runtime generation',
                    model: 'gpt-5-mini',
                    usage: {
                        promptTokens: 11,
                        completionTokens: 7,
                        totalTokens: 18,
                    },
                    provenance: 'Inferred',
                    citations: [],
                };
            },
        };

        const chatService = createChatService({
            generationRuntime,
            storeTrace: async () => undefined,
            buildResponseMetadata,
            defaultModel: 'gpt-5-mini',
            recordUsage: () => undefined,
            chatWorkflowConfig: {
                modeId: 'grounded',
                reviewLoopEnabled: false,
                maxIterations: 2,
                maxDurationMs: 15000,
            },
            runReviewWorkflow: async (input) => {
                reviewWorkflowCalls += 1;
                return {
                    outcome: 'generated',
                    generationResult: {
                        text: 'workflow generated',
                        model: input.generationRequest.model,
                        usage: {
                            promptTokens: 21,
                            completionTokens: 9,
                            totalTokens: 30,
                        },
                        provenance: 'Inferred',
                        citations: [],
                    },
                    workflowLineage: {
                        workflowId: `wf_${presetId}`,
                        workflowName: input.workflowConfig.workflowName,
                        status: 'completed',
                        terminationReason: 'goal_satisfied',
                        stepCount: 1,
                        maxSteps:
                            input.workflowConfig.executionLimits
                                ?.maxWorkflowSteps ?? 1,
                        maxDurationMs: input.workflowConfig.maxDurationMs,
                        steps: [
                            {
                                stepId: 'step_1',
                                attempt: 1,
                                stepKind: 'generate',
                                startedAt: new Date().toISOString(),
                                finishedAt: new Date().toISOString(),
                                durationMs: 1,
                                outcome: {
                                    status: 'executed',
                                    summary:
                                        'Generated response through workflow path.',
                                },
                            },
                        ],
                    },
                } satisfies RunBoundedReviewWorkflowResult;
            },
        });

        const response = await chatService.runChatMessages({
            messages: [{ role: 'user', content: 'Summarize this.' }],
            conversationSnapshot: 'Summarize this.',
            ExecutionContract,
        });

        return {
            reviewWorkflowCalls,
            directGenerationCalls,
            message: response.message,
        };
    };

    const qualityGrounded = await runWithPolicyPreset('quality-grounded');
    const fastDirect = await runWithPolicyPreset('fast-direct');

    assert.deepEqual(qualityGrounded, {
        reviewWorkflowCalls: 1,
        directGenerationCalls: 0,
        message: 'workflow generated',
    });
    assert.deepEqual(fastDirect, {
        reviewWorkflowCalls: 0,
        directGenerationCalls: 1,
        message: 'direct runtime generation',
    });
});

test('runChatMessages records workflow mode decision in metadata and applies fast behavior', async () => {
    let reviewWorkflowCalls = 0;
    let workflowGenerationCalls = 0;
    const generationRuntime: GenerationRuntime = {
        kind: 'test-runtime',
        async generate() {
            workflowGenerationCalls += 1;
            return {
                text: 'workflow mode response',
                model: 'gpt-5-mini',
                usage: {
                    promptTokens: 10,
                    completionTokens: 5,
                    totalTokens: 15,
                },
                provenance: 'Inferred',
                citations: [],
            };
        },
    };
    const chatService = createChatService({
        generationRuntime,
        storeTrace: async () => undefined,
        buildResponseMetadata,
        defaultModel: 'gpt-5-mini',
        recordUsage: () => undefined,
        chatWorkflowConfig: {
            modeId: 'balanced',
            reviewLoopEnabled: true,
            maxIterations: 3,
            maxDurationMs: 15000,
        },
        runReviewWorkflow: async () => {
            reviewWorkflowCalls += 1;
            return {
                outcome: 'generated',
                generationResult: await generationRuntime.generate({
                    messages: [],
                    model: 'gpt-5-mini',
                }),
                workflowLineage: {
                    workflowId: 'wf_fast',
                    workflowName: 'message_generate_only',
                    status: 'completed',
                    terminationReason: 'goal_satisfied',
                    stepCount: 1,
                    maxSteps: 1,
                    maxDurationMs: 15000,
                    steps: [
                        {
                            stepId: 'step_1',
                            attempt: 1,
                            stepKind: 'generate',
                            startedAt: new Date().toISOString(),
                            finishedAt: new Date().toISOString(),
                            durationMs: 10,
                            outcome: {
                                status: 'executed',
                                summary: 'Generated response.',
                            },
                        },
                    ],
                },
            } satisfies RunBoundedReviewWorkflowResult;
        },
    });

    const response = await chatService.runChatMessages({
        messages: [{ role: 'user', content: 'Summarize this.' }],
        conversationSnapshot: 'Summarize this.',
    });

    assert.equal(response.message, 'workflow mode response');
    assert.equal(workflowGenerationCalls, 1);
    assert.equal(reviewWorkflowCalls, 1);
});

test('runChatMessages accepts bounded workflow escalation request without breaking message flow', async () => {
    const generationRuntime: GenerationRuntime = {
        kind: 'test-runtime',
        async generate() {
            return {
                text: 'escalated path response',
                model: 'gpt-5-mini',
                usage: {
                    promptTokens: 10,
                    completionTokens: 5,
                    totalTokens: 15,
                },
                provenance: 'Inferred',
                citations: [],
            };
        },
    };
    const chatService = createChatService({
        generationRuntime,
        storeTrace: async () => undefined,
        buildResponseMetadata,
        defaultModel: 'gpt-5-mini',
        recordUsage: () => undefined,
        chatWorkflowConfig: {
            modeId: 'balanced',
            reviewLoopEnabled: true,
            maxIterations: 3,
            maxDurationMs: 15000,
        },
    });

    const response = await chatService.runChatMessages({
        messages: [{ role: 'user', content: 'Summarize this.' }],
        conversationSnapshot: 'Summarize this.',
        workflowModeEscalationRequest: {
            targetModeId: 'grounded',
            reason: 'insufficient evidence confidence for balanced mode',
        },
    });

    assert.equal(response.message, 'escalated path response');
});

test('runChatMessages emits schema-safe workflow metadata bounds under invalid injected config values', async () => {
    let callCount = 0;
    let capturedMetadata: ResponseMetadata | undefined;
    const generationRuntime: GenerationRuntime = {
        kind: 'test-runtime',
        async generate() {
            callCount += 1;
            if (callCount === 1) {
                return {
                    text: 'initial draft',
                    model: 'gpt-5-mini',
                    usage: {
                        promptTokens: 20,
                        completionTokens: 10,
                        totalTokens: 30,
                    },
                    provenance: 'Inferred',
                    citations: [],
                };
            }

            return {
                text: '{"decision":"finalize","reason":"Done."}',
                model: 'gpt-5-mini',
                usage: {
                    promptTokens: 5,
                    completionTokens: 5,
                    totalTokens: 10,
                },
                provenance: 'Inferred',
                citations: [],
            };
        },
    };

    const chatService = createChatService({
        generationRuntime,
        storeTrace: async (metadata) => {
            capturedMetadata = metadata;
        },
        buildResponseMetadata,
        defaultModel: 'gpt-5-mini',
        recordUsage: () => undefined,
        chatWorkflowConfig: {
            reviewLoopEnabled: true,
            maxIterations: Number.POSITIVE_INFINITY,
            maxDurationMs: Number.NaN,
        },
    });

    const response = await chatService.runChatMessages({
        messages: [{ role: 'user', content: 'Summarize this.' }],
        conversationSnapshot: 'Summarize this.',
    });

    const parseResult = ResponseMetadataSchema.safeParse(response.metadata);
    assert.equal(parseResult.success, true);
    assert.equal(callCount, 2);
    assert.ok((response.metadata.workflow?.maxSteps ?? 0) > 0);
    assert.ok((response.metadata.workflow?.maxDurationMs ?? 0) > 0);
    assert.equal(
        ResponseMetadataSchema.safeParse(capturedMetadata).success,
        true
    );
});

test('runChatMessages integrates advisory TrustGraph evidence into metadata without exposing raw adapter payload', async () => {
    const scopeOwnershipValidator =
        createScopeOwnershipValidatorFromTenancyService({
            validatorId: 'backend_tenancy_v1',
            service: {
                validateScopeOwnership: async () => ({
                    owned: true,
                    checkedAt: TEST_TIMESTAMP,
                    evidence: ['ownership_lookup:allow'],
                }),
            },
        });
    let storedMetadata: ResponseMetadata | undefined;

    const chatService = createChatService({
        generationRuntime: createRuntime({
            provenance: 'Inferred',
            citations: [],
            usage: {
                promptTokens: 20,
                completionTokens: 10,
                totalTokens: 30,
            },
        }),
        storeTrace: async (metadata) => {
            storedMetadata = metadata;
        },
        buildResponseMetadata,
        defaultModel: 'gpt-5-mini',
        recordUsage: () => undefined,
        executionContractTrustGraph: {
            targets: [
                {
                    id: 'product-docs',
                    flow: 'product-flow',
                    collection: 'product-docs',
                    description: 'Product documentation.',
                },
            ],
            adapter: new StubTrustGraphEvidenceAdapter('success'),
            budget: {
                timeoutMs: 100,
                maxCalls: 1,
            },
            ownershipValidationPolicy:
                TrustGraphOwnershipValidationPolicy.required({
                    policyId: 'chat_service_runtime_policy',
                }),
            scopeOwnershipValidator,
        },
    });

    const response = await chatService.runChatMessages({
        messages: [{ role: 'user', content: 'What changed?' }],
        conversationSnapshot: 'What changed?',
        executionContractTrustGraphContext: {
            queryIntent: 'What changed?',
            scopeTuple: {
                userId: 'user_1',
                projectId: 'project_1',
            },
            targetIds: ['product-docs'],
        },
    });

    const trustGraph = (
        response.metadata as ResponseMetadata & {
            trustGraph?: Record<string, unknown>;
        }
    ).trustGraph as
        | {
              adapterStatus?: string;
              terminalAuthority?: string;
              failOpenBehavior?: string;
              verificationRequired?: boolean;
              provenanceJoin?: { externalEvidenceBundleId?: string };
              sufficiencyView?: { coverageValue?: number };
              adapterBundle?: unknown;
          }
        | undefined;
    assert.ok(trustGraph);
    assert.equal(trustGraph?.adapterStatus, 'success');
    assert.equal(trustGraph?.terminalAuthority, 'backend_execution_contract');
    assert.equal(trustGraph?.failOpenBehavior, 'local_behavior');
    assert.equal(trustGraph?.verificationRequired, true);
    assert.deepEqual(
        (trustGraph as { scopeValidation?: unknown })?.scopeValidation,
        {
            ok: true,
            normalizedScope: {
                userId: '[redacted]',
                projectId: '[redacted]',
            },
        }
    );
    assert.ok(
        typeof trustGraph?.provenanceJoin?.externalEvidenceBundleId === 'string'
    );
    assert.equal(
        Object.prototype.hasOwnProperty.call(
            trustGraph?.provenanceJoin ?? {},
            'scopeTuple'
        ),
        false
    );
    assert.equal(
        Object.prototype.hasOwnProperty.call(trustGraph ?? {}, 'adapterBundle'),
        false
    );
    assert.ok((response.metadata.evidenceScore ?? 0) >= 1);
    assert.equal(
        (
            storedMetadata as ResponseMetadata & {
                trustGraph?: Record<string, unknown>;
            }
        )?.trustGraph !== undefined,
        true
    );
    assert.equal(
        ResponseMetadataSchema.safeParse(storedMetadata).success,
        true
    );
});

test('runChatMessages trustgraph ON/OFF does not change local execution authority surface', async () => {
    const scopeOwnershipValidator =
        createScopeOwnershipValidatorFromTenancyService({
            validatorId: 'backend_tenancy_v1',
            service: {
                validateScopeOwnership: async () => ({
                    owned: true,
                    checkedAt: TEST_TIMESTAMP,
                    evidence: ['ownership_lookup:allow'],
                }),
            },
        });

    const runWithTrustGraph = async (enabled: boolean) => {
        const chatService = createChatService({
            generationRuntime: createRuntime({
                text: 'chat response',
                provenance: 'Inferred',
                citations: [],
            }),
            storeTrace: async () => undefined,
            buildResponseMetadata,
            defaultModel: 'gpt-5-mini',
            recordUsage: () => undefined,
            ...(enabled && {
                executionContractTrustGraph: {
                    targets: [
                        {
                            id: 'product-docs',
                            flow: 'product-flow',
                            collection: 'product-docs',
                            description: 'Product documentation.',
                        },
                    ],
                    adapter: new StubTrustGraphEvidenceAdapter('success'),
                    budget: {
                        timeoutMs: 100,
                        maxCalls: 1,
                    },
                    ownershipValidationPolicy:
                        TrustGraphOwnershipValidationPolicy.required({
                            policyId: 'chat_service_runtime_policy',
                        }),
                    scopeOwnershipValidator,
                },
            }),
        });

        return await chatService.runChatMessages({
            messages: [{ role: 'user', content: 'What changed?' }],
            conversationSnapshot: 'What changed?',
            ...(enabled && {
                executionContractTrustGraphContext: {
                    queryIntent: 'What changed?',
                    scopeTuple: {
                        userId: 'user_1',
                        projectId: 'project_1',
                    },
                    targetIds: ['product-docs'],
                },
            }),
        });
    };

    const withoutTrustGraph = await runWithTrustGraph(false);
    const withTrustGraph = await runWithTrustGraph(true);

    assert.equal(withoutTrustGraph.message, withTrustGraph.message);
    assert.equal(withoutTrustGraph.metadata.provenance, 'Inferred');
    assert.equal(withTrustGraph.metadata.provenance, 'Inferred');
    assert.equal(
        (
            withoutTrustGraph.metadata as ResponseMetadata & {
                trustGraph?: unknown;
            }
        ).trustGraph,
        undefined
    );
    assert.ok(
        (
            withTrustGraph.metadata as ResponseMetadata & {
                trustGraph?: unknown;
            }
        ).trustGraph
    );
});

test('runChatMessages preserves local response authority when TrustGraph ownership denies under Execution Contract policy carriage', async () => {
    const scopeOwnershipValidator =
        createScopeOwnershipValidatorFromTenancyService({
            validatorId: 'backend_tenancy_v1',
            service: {
                validateScopeOwnership: async () => ({
                    owned: false,
                    checkedAt: TEST_TIMESTAMP,
                    evidence: ['ownership_lookup:deny'],
                    denialReason: 'tenant_mismatch',
                    details: 'scope is outside tenant boundary',
                }),
            },
        });

    const ExecutionContract = resolveExecutionContract({
        presetId: 'quality-grounded',
    }).policyContract;

    const chatService = createChatService({
        generationRuntime: createRuntime({
            text: 'local response despite ownership deny',
            provenance: 'Inferred',
            citations: [],
        }),
        storeTrace: async () => undefined,
        buildResponseMetadata,
        defaultModel: 'gpt-5-mini',
        recordUsage: () => undefined,
        executionContractTrustGraph: {
            targets: [
                {
                    id: 'product-docs',
                    flow: 'product-flow',
                    collection: 'product-docs',
                    description: 'Product documentation.',
                },
            ],
            adapter: new StubTrustGraphEvidenceAdapter('success'),
            budget: {
                timeoutMs: 100,
                maxCalls: 1,
            },
            ownershipValidationPolicy:
                TrustGraphOwnershipValidationPolicy.required({
                    policyId: 'chat_service_runtime_policy',
                }),
            scopeOwnershipValidator,
        },
    });

    const response = await chatService.runChatMessages({
        messages: [{ role: 'user', content: 'What changed?' }],
        conversationSnapshot: 'What changed?',
        ExecutionContract,
        executionContractTrustGraphContext: {
            queryIntent: 'What changed?',
            scopeTuple: {
                userId: 'user_1',
                projectId: 'project_1',
            },
            targetIds: ['product-docs'],
        },
    });

    const trustGraph = (
        response.metadata as ResponseMetadata & {
            trustGraph?: {
                adapterStatus?: string;
                terminalAuthority?: string;
                failOpenBehavior?: string;
            };
        }
    ).trustGraph;

    assert.equal(response.message, 'local response despite ownership deny');
    assert.equal(response.metadata.provenance, 'Inferred');
    assert.equal(trustGraph?.adapterStatus, 'scope_denied');
    assert.equal(trustGraph?.terminalAuthority, 'backend_execution_contract');
    assert.equal(trustGraph?.failOpenBehavior, 'local_behavior');
});

test('runChatMessages surfaces workflow terminal react outcome as terminal action response', async () => {
    let storedMetadata: ResponseMetadata | undefined;
    const chatService = createChatService({
        generationRuntime: createRuntime(),
        storeTrace: async (metadata) => {
            storedMetadata = metadata;
        },
        buildResponseMetadata: (_generation, runtimeContext) => ({
            ...createMetadata(),
            workflow: runtimeContext.workflow,
        }),
        defaultModel: 'gpt-5-mini',
        recordUsage: () => undefined,
        chatWorkflowConfig: {
            modeId: 'grounded',
            reviewLoopEnabled: true,
            maxIterations: 1,
            maxDurationMs: 15000,
        },
        runReviewWorkflow: async (input) =>
            ({
                outcome: 'terminal_action',
                terminalAction: {
                    responseAction: 'react',
                    reaction: '🔥',
                },
                workflowLineage: {
                    workflowId: 'wf_terminal_react',
                    workflowName: input.workflowConfig.workflowName,
                    status: 'completed',
                    terminationReason: 'goal_satisfied',
                    stepCount: 1,
                    maxSteps: 2,
                    maxDurationMs: input.workflowConfig.maxDurationMs,
                    steps: [],
                },
            }) satisfies RunBoundedReviewWorkflowResult,
    });

    const result = await chatService.runChatMessagesWithOutcome({
        messages: [{ role: 'user', content: 'React only' }],
        conversationSnapshot: 'React only',
        contextEnvelope: TEST_CONTEXT_ENVELOPE,
    });

    assert.equal(result.kind, 'terminal_action');
    if (result.kind !== 'terminal_action') {
        throw new Error('Expected terminal_action result');
    }
    assert.equal(result.response.action, 'react');
    assert.equal(storedMetadata?.workflow?.workflowId, 'wf_terminal_react');
});

test('runChatMessages surfaces workflow terminal ignore outcome as terminal action response', async () => {
    const chatService = createChatService({
        generationRuntime: createRuntime(),
        storeTrace: async () => undefined,
        buildResponseMetadata: () => createMetadata(),
        defaultModel: 'gpt-5-mini',
        recordUsage: () => undefined,
        chatWorkflowConfig: {
            modeId: 'grounded',
            reviewLoopEnabled: true,
            maxIterations: 1,
            maxDurationMs: 15000,
        },
        runReviewWorkflow: async (input) =>
            ({
                outcome: 'terminal_action',
                terminalAction: {
                    responseAction: 'ignore',
                },
                workflowLineage: {
                    workflowId: 'wf_terminal_ignore',
                    workflowName: input.workflowConfig.workflowName,
                    status: 'completed',
                    terminationReason: 'goal_satisfied',
                    stepCount: 1,
                    maxSteps: 2,
                    maxDurationMs: input.workflowConfig.maxDurationMs,
                    steps: [],
                },
            }) satisfies RunBoundedReviewWorkflowResult,
    });

    const result = await chatService.runChatMessagesWithOutcome({
        messages: [{ role: 'user', content: 'Ignore this' }],
        conversationSnapshot: 'Ignore this',
        contextEnvelope: TEST_CONTEXT_ENVELOPE,
    });

    assert.equal(result.kind, 'terminal_action');
    if (result.kind !== 'terminal_action') {
        throw new Error('Expected terminal_action result');
    }
    assert.equal(result.response.action, 'ignore');
});

test('runChatMessages surfaces workflow terminal image outcome as terminal action response', async () => {
    const chatService = createChatService({
        generationRuntime: createRuntime(),
        storeTrace: async () => undefined,
        buildResponseMetadata: () => createMetadata(),
        defaultModel: 'gpt-5-mini',
        recordUsage: () => undefined,
        chatWorkflowConfig: {
            modeId: 'grounded',
            reviewLoopEnabled: true,
            maxIterations: 1,
            maxDurationMs: 15000,
        },
        runReviewWorkflow: async (input) =>
            ({
                outcome: 'terminal_action',
                terminalAction: {
                    responseAction: 'image',
                    imageRequest: {
                        prompt: 'Draw a skyline',
                    },
                },
                workflowLineage: {
                    workflowId: 'wf_terminal_image',
                    workflowName: input.workflowConfig.workflowName,
                    status: 'completed',
                    terminationReason: 'goal_satisfied',
                    stepCount: 1,
                    maxSteps: 2,
                    maxDurationMs: input.workflowConfig.maxDurationMs,
                    steps: [],
                },
            }) satisfies RunBoundedReviewWorkflowResult,
    });

    const result = await chatService.runChatMessagesWithOutcome({
        messages: [{ role: 'user', content: 'Generate image' }],
        conversationSnapshot: 'Generate image',
        contextEnvelope: TEST_CONTEXT_ENVELOPE,
    });

    assert.equal(result.kind, 'terminal_action');
    if (result.kind !== 'terminal_action') {
        throw new Error('Expected terminal_action result');
    }
    assert.equal(result.response.action, 'image');
    if (result.response.action !== 'image') {
        throw new Error('Expected image action');
    }
    assert.equal(result.response.imageRequest.prompt, 'Draw a skyline');
});

test('runChatMessages fails loudly when contextEnvelope is omitted', async () => {
    const chatService = createChatService({
        generationRuntime: createRuntime(),
        storeTrace: async () => undefined,
        buildResponseMetadata: () => createMetadata(),
        defaultModel: 'gpt-5-mini',
    });

    await assert.rejects(async () => {
        await chatService.runChatMessagesWithOutcome({
            messages: [{ role: 'user', content: 'Missing envelope' }],
            conversationSnapshot: 'Missing envelope',
        } as unknown as Parameters<
            typeof chatService.runChatMessagesWithOutcome
        >[0]);
    }, /contextEnvelope is required for runChatMessagesWithOutcome\./);
});
