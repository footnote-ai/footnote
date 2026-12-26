/**
 * @description: Verifies reviewed workflow generation/assess/revise loop behavior.
 * @footnote-scope: test
 * @footnote-module: WorkflowEngineReviewLoopTests
 * @footnote-risk: medium - Loop regressions can change termination/fail-open behavior.
 * @footnote-ethics: high - Reviewed loop shapes safety and auditability outcomes.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import type {
    GenerationRequest,
    GenerationRuntime,
} from '@footnote/agent-runtime';
import type { ModelProfile } from '@footnote/contracts';
import { ok } from 'neverthrow';
import { runBoundedReviewWorkflowForTest } from './helpers.js';
import { createModelDebugCapturingRuntime } from '../../src/services/modelDebugCapture.js';
import { estimateRuntimeMessageTokens } from '../../src/services/workflowEngine/tokenBudget.js';

const makeWorkflowTestProfile = (input: {
    id: string;
    provider: 'openai' | 'ollama';
    providerModel: string;
    enabled?: boolean;
    canUseSearch?: boolean;
}): ModelProfile => ({
    id: input.id,
    description: input.id,
    provider: input.provider,
    providerModel: input.providerModel,
    enabled: input.enabled ?? true,
    tierBindings: [],
    capabilities: { canUseSearch: input.canUseSearch ?? true },
});

test('runBoundedReviewWorkflow enforces legality before initial generate execution', async () => {
    let generationCalls = 0;
    let usageCaptures = 0;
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

    const result = await runBoundedReviewWorkflowForTest({
        generationRuntime,
        generationRequest: {
            model: 'gpt-5-mini',
            messages: [{ role: 'user', content: 'hi' }],
        },
        messagesWithHints: [{ role: 'user', content: 'hi' }],
        generationStartedAtMs: Date.now(),
        workflowConfig: {
            workflowName: 'message_reviewed',
            maxIterations: 2,
            maxDurationMs: 15000,
        },
        workflowPolicy: {
            enablePlanning: false,
            enableToolUse: false,
            enableReplanning: false,
            enableGeneration: false,
            enableAssessment: true,
            enableRevision: true,
        },
        reviewDecisionPrompt: 'json',
        revisionPromptPrefix: 'revise',
        parseReviewDecision: () =>
            ok({
                reviewDecision: 'finalize',
                reviewReason: 'done',
            }),
        captureUsage: () => {
            usageCaptures += 1;
            return {
                model: 'gpt-5-mini',
                promptTokens: 0,
                completionTokens: 0,
                totalTokens: 0,
                estimatedCost: {
                    inputCostUsd: 0,
                    outputCostUsd: 0,
                    totalCostUsd: 0,
                },
            };
        },
    });

    assert.equal(generationCalls, 0);
    assert.equal(usageCaptures, 0);
    assert.equal(result.outcome, 'no_generation');
    assert.equal(
        result.workflowLineage.terminationReason,
        'transition_blocked_by_policy'
    );
    assert.equal(result.workflowLineage.stepCount, 0);
    assert.equal(result.workflowLineage.steps.length, 0);
});

test('runBoundedReviewWorkflow normalizes invalid config bounds and keeps lineage schema-safe', async () => {
    const generationRuntime: GenerationRuntime = {
        kind: 'test-runtime',
        async generate() {
            return {
                text: 'draft',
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

    const result = await runBoundedReviewWorkflowForTest({
        generationRuntime,
        generationRequest: {
            model: 'gpt-5-mini',
            messages: [{ role: 'user', content: 'hi' }],
        },
        messagesWithHints: [{ role: 'user', content: 'hi' }],
        generationStartedAtMs: Date.now(),
        workflowConfig: {
            workflowName: 'message_reviewed',
            maxIterations: Number.NaN,
            maxDurationMs: Number.NaN,
        },
        workflowPolicy: {
            enablePlanning: false,
            enableToolUse: false,
            enableReplanning: false,
            enableGeneration: true,
            enableAssessment: true,
            enableRevision: true,
        },
        captureUsage: () => ({
            model: 'gpt-5-mini',
            promptTokens: 10,
            completionTokens: 5,
            totalTokens: 15,
            estimatedCost: {
                inputCostUsd: 0,
                outputCostUsd: 0,
                totalCostUsd: 0,
            },
        }),
    });

    assert.equal(result.outcome, 'generated');
    assert.equal(result.workflowLineage.status, 'completed');
    assert.equal(result.workflowLineage.terminationReason, 'goal_satisfied');
    assert.ok(result.workflowLineage.startedAt);
    assert.ok(result.workflowLineage.finishedAt);
    assert.equal(
        result.workflowLineage.durationMs,
        Date.parse(result.workflowLineage.finishedAt) -
            Date.parse(result.workflowLineage.startedAt)
    );
    assert.ok((result.workflowLineage.durationMs ?? -1) >= 0);
    assert.equal(result.workflowLineage.maxSteps, 1);
    assert.ok(
        result.workflowLineage.maxDurationMs !== undefined &&
            result.workflowLineage.maxDurationMs > 0
    );
    assert.equal(result.workflowLineage.stepCount, 1);
    assert.deepEqual(result.workflowLineage.limitStop, {
        stoppedByLimit: false,
        terminationReason: 'goal_satisfied',
    });
    const tokensLimit = result.workflowLineage.effectiveLimits?.find(
        (limit) => limit.key === 'maxTokensTotal'
    );
    assert.ok(tokensLimit);
    assert.equal(tokensLimit.state, 'unavailable');
    assert.equal(tokensLimit.value, undefined);
});

test('runBoundedReviewWorkflow marks configured-inactive limits when their workflow paths are disabled', async () => {
    const generationRuntime: GenerationRuntime = {
        kind: 'test-runtime',
        async generate() {
            return {
                text: 'draft',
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

    const result = await runBoundedReviewWorkflowForTest({
        generationRuntime,
        generationRequest: {
            model: 'gpt-5-mini',
            messages: [{ role: 'user', content: 'hi' }],
        },
        messagesWithHints: [{ role: 'user', content: 'hi' }],
        generationStartedAtMs: Date.now(),
        workflowConfig: {
            workflowName: 'message_reviewed',
            maxIterations: 0,
            maxDurationMs: 15000,
            executionLimits: {
                maxWorkflowSteps: 12,
                maxToolCalls: 5,
                maxDeliberationCalls: 6,
                maxTokensTotal: 512_000,
                maxDurationMs: 300_000,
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
        captureUsage: () => ({
            model: 'gpt-5-mini',
            promptTokens: 10,
            completionTokens: 5,
            totalTokens: 15,
            estimatedCost: {
                inputCostUsd: 0,
                outputCostUsd: 0,
                totalCostUsd: 0,
            },
        }),
    });

    const toolLimit = result.workflowLineage.effectiveLimits?.find(
        (limit) => limit.key === 'maxToolCalls'
    );
    const deliberationLimit = result.workflowLineage.effectiveLimits?.find(
        (limit) => limit.key === 'maxDeliberationCalls'
    );
    assert.ok(toolLimit);
    assert.equal(toolLimit.state, 'configured_inactive');
    assert.equal(toolLimit.value, 5);
    assert.equal(toolLimit.stoppedRun, false);
    assert.ok(deliberationLimit);
    assert.equal(deliberationLimit.state, 'configured_inactive');
    assert.equal(deliberationLimit.value, 6);
    assert.equal(deliberationLimit.stoppedRun, false);
    assert.equal(result.workflowLineage.maxSteps, 12);
    assert.equal(result.workflowLineage.maxDurationMs, 300_000);
    assert.equal(
        result.workflowLineage.effectiveLimits?.find(
            (limit) => limit.key === 'maxTokensTotal'
        )?.value,
        512_000
    );
});

test('runBoundedReviewWorkflow records explicit limit stop attribution for exhausted limits', async () => {
    const generationRuntime: GenerationRuntime = {
        kind: 'test-runtime',
        async generate() {
            return {
                text: 'draft',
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

    const result = await runBoundedReviewWorkflowForTest({
        generationRuntime,
        generationRequest: {
            model: 'gpt-5-mini',
            messages: [{ role: 'user', content: 'hi' }],
        },
        messagesWithHints: [{ role: 'user', content: 'hi' }],
        generationStartedAtMs: Date.now(),
        workflowConfig: {
            workflowName: 'message_reviewed',
            maxIterations: 2,
            maxDurationMs: 15000,
            executionLimits: {
                maxWorkflowSteps: 4,
                maxToolCalls: 1,
                maxDeliberationCalls: 1,
                maxTokensTotal: 3000,
                maxDurationMs: 15000,
            },
        },
        workflowPolicy: {
            enablePlanning: false,
            enableToolUse: false,
            enableReplanning: false,
            enableGeneration: true,
            enableAssessment: true,
            enableRevision: true,
        },
        captureUsage: () => ({
            model: 'gpt-5-mini',
            promptTokens: 10,
            completionTokens: 5,
            totalTokens: 15,
            estimatedCost: {
                inputCostUsd: 0,
                outputCostUsd: 0,
                totalCostUsd: 0,
            },
        }),
        parseReviewDecision: () =>
            ok({
                reviewDecision: 'revise',
                reviewReason: 'One revision pass is required.',
                revisionInstruction: 'Tighten wording and remove redundancy.',
            }),
    });

    assert.equal(result.outcome, 'generated');
    assert.equal(
        result.workflowLineage.terminationReason,
        'budget_exhausted_steps'
    );
    assert.deepEqual(result.workflowLineage.limitStop, {
        stoppedByLimit: true,
        terminationReason: 'budget_exhausted_steps',
        exhaustedLimitKey: 'maxWorkflowSteps',
        stoppedBeforeStepKind: 'generate',
    });
    const stepsLimit = result.workflowLineage.effectiveLimits?.find(
        (limit) => limit.key === 'maxWorkflowSteps'
    );
    assert.ok(stepsLimit);
    assert.equal(stepsLimit.state, 'enforced');
    assert.equal(stepsLimit.stoppedRun, true);
});

test('runBoundedReviewWorkflow records that assessment was skipped after generation exhausted tokens', async () => {
    let generationCalls = 0;
    const generationRuntime: GenerationRuntime = {
        kind: 'test-runtime',
        async generate() {
            generationCalls += 1;
            return {
                text: 'generated answer',
                model: 'gpt-5-mini',
                usage: {
                    promptTokens: 490,
                    completionTokens: 10,
                    totalTokens: 500,
                },
                provenance: 'Inferred',
                citations: [],
            };
        },
    };

    const result = await runBoundedReviewWorkflowForTest({
        generationRuntime,
        generationRequest: {
            model: 'gpt-5-mini',
            messages: [{ role: 'user', content: 'hi' }],
        },
        messagesWithHints: [{ role: 'user', content: 'hi' }],
        generationStartedAtMs: Date.now(),
        workflowConfig: {
            workflowName: 'message_reviewed',
            maxIterations: 2,
            maxDurationMs: 15000,
            executionLimits: {
                maxWorkflowSteps: 8,
                maxToolCalls: 1,
                maxDeliberationCalls: 4,
                maxTokensTotal: 500,
                maxDurationMs: 15000,
            },
        },
        workflowPolicy: {
            enablePlanning: false,
            enableToolUse: false,
            enableReplanning: false,
            enableGeneration: true,
            enableAssessment: true,
            enableRevision: true,
        },
        captureUsage: () => ({
            model: 'gpt-5-mini',
            promptTokens: 490,
            completionTokens: 10,
            totalTokens: 500,
            estimatedCost: {
                inputCostUsd: 0.0001,
                outputCostUsd: 0.00001,
                totalCostUsd: 0.00011,
            },
        }),
    });

    assert.equal(result.outcome, 'generated');
    assert.equal(result.generationResult.text, 'generated answer');
    assert.equal(generationCalls, 1);
    assert.equal(result.workflowLineage.status, 'degraded');
    assert.equal(
        result.workflowLineage.terminationReason,
        'budget_exhausted_tokens'
    );
    assert.deepEqual(result.workflowLineage.limitStop, {
        stoppedByLimit: true,
        terminationReason: 'budget_exhausted_tokens',
        exhaustedLimitKey: 'maxTokensTotal',
        stoppedBeforeStepKind: 'assess',
    });
    assert.deepEqual(
        result.workflowLineage.steps.map((step) => step.stepKind),
        ['generate']
    );
});

test('runBoundedReviewWorkflow reports a provider token overrun after admitting the assessment', async () => {
    let generationCalls = 0;
    const generationRuntime: GenerationRuntime = {
        kind: 'test-runtime',
        async generate() {
            generationCalls += 1;
            if (generationCalls === 2) {
                return {
                    text: '{"reviewDecision":"finalize","reviewReason":"Complete."}',
                    model: 'gpt-5-mini',
                    usage: {
                        promptTokens: 1550,
                        completionTokens: 550,
                        totalTokens: 2100,
                    },
                    provenance: 'Inferred',
                    citations: [],
                };
            }
            return {
                text: 'generated answer',
                model: 'gpt-5-mini',
                usage: {
                    promptTokens: 90,
                    completionTokens: 10,
                    totalTokens: 100,
                },
                provenance: 'Inferred',
                citations: [],
            };
        },
    };

    const result = await runBoundedReviewWorkflowForTest({
        generationRuntime,
        generationRequest: {
            model: 'gpt-5-mini',
            maxOutputTokens: 200,
            messages: [{ role: 'user', content: 'hi' }],
        },
        messagesWithHints: [{ role: 'user', content: 'hi' }],
        generationStartedAtMs: Date.now(),
        workflowConfig: {
            workflowName: 'message_reviewed',
            maxIterations: 1,
            maxDurationMs: 15000,
            executionLimits: {
                maxWorkflowSteps: 5,
                maxToolCalls: 0,
                maxDeliberationCalls: 1,
                maxReviewCycles: 1,
                maxTokensTotal: 2000,
                maxDurationMs: 15000,
            },
        },
        workflowPolicy: {
            enablePlanning: false,
            enableToolUse: false,
            enableReplanning: false,
            enableGeneration: true,
            enableAssessment: true,
            enableRevision: false,
        },
        captureUsage: (response) => ({
            model: response.model ?? 'gpt-5-mini',
            promptTokens: response.usage?.promptTokens ?? 0,
            completionTokens: response.usage?.completionTokens ?? 0,
            totalTokens: response.usage?.totalTokens ?? 0,
            estimatedCost: {
                inputCostUsd: 0,
                outputCostUsd: 0,
                totalCostUsd: 0,
            },
        }),
    });

    assert.equal(generationCalls, 2);
    assert.equal(result.outcome, 'generated');
    assert.equal(result.generationResult.text, 'generated answer');
    assert.equal(result.workflowLineage.status, 'degraded');
    assert.equal(
        result.workflowLineage.terminationReason,
        'budget_exhausted_tokens'
    );
    assert.deepEqual(result.workflowLineage.limitStop, {
        stoppedByLimit: true,
        terminationReason: 'budget_exhausted_tokens',
        exhaustedLimitKey: 'maxTokensTotal',
    });
    assert.deepEqual(
        result.workflowLineage.steps.map((step) => step.stepKind),
        ['generate', 'assess']
    );
});

test('runBoundedReviewWorkflow admits assessment with a bounded output below 200 tokens', async () => {
    let generationCalls = 0;
    let assessmentMaxOutputTokens: number | undefined;
    const generationRuntime: GenerationRuntime = {
        kind: 'test-runtime',
        async generate(input) {
            generationCalls += 1;
            if (generationCalls === 2) {
                assessmentMaxOutputTokens = input.maxOutputTokens;
            }
            if (generationCalls === 2) {
                return {
                    text: '{"reviewDecision":"finalize","reviewReason":"Done."}',
                    model: 'gpt-5-mini',
                    usage: {
                        promptTokens: 8,
                        completionTokens: 2,
                        totalTokens: 10,
                    },
                    provenance: 'Inferred',
                    citations: [],
                };
            }
            return {
                text: 'generated answer',
                model: 'gpt-5-mini',
                usage: {
                    promptTokens: 390,
                    completionTokens: 10,
                    totalTokens: 400,
                },
                provenance: 'Inferred',
                citations: [],
            };
        },
    };

    const result = await runBoundedReviewWorkflowForTest({
        generationRuntime,
        generationRequest: {
            model: 'gpt-5-mini',
            maxOutputTokens: 200,
            messages: [{ role: 'user', content: 'hi' }],
        },
        messagesWithHints: [{ role: 'user', content: 'hi' }],
        generationStartedAtMs: Date.now(),
        workflowConfig: {
            workflowName: 'message_reviewed',
            maxIterations: 1,
            maxDurationMs: 15000,
            executionLimits: {
                maxWorkflowSteps: 5,
                maxToolCalls: 0,
                maxDeliberationCalls: 1,
                maxReviewCycles: 1,
                maxTokensTotal: 700,
                maxDurationMs: 15000,
            },
        },
        workflowPolicy: {
            enablePlanning: false,
            enableToolUse: false,
            enableReplanning: false,
            enableGeneration: true,
            enableAssessment: true,
            enableRevision: false,
        },
        reviewDecisionPrompt: 'Return the finalize JSON decision.',
        captureUsage: (response) => ({
            model: response.model ?? 'gpt-5-mini',
            promptTokens: response.usage?.promptTokens ?? 0,
            completionTokens: response.usage?.completionTokens ?? 0,
            totalTokens: response.usage?.totalTokens ?? 0,
            estimatedCost: {
                inputCostUsd: 0,
                outputCostUsd: 0,
                totalCostUsd: 0,
            },
        }),
    });

    assert.equal(generationCalls, 2);
    assert.ok(assessmentMaxOutputTokens !== undefined);
    assert.ok(assessmentMaxOutputTokens < 200);
    assert.equal(result.outcome, 'generated');
    assert.deepEqual(
        result.workflowLineage.steps.map((step) => step.stepKind),
        ['generate', 'assess']
    );
});

test('runBoundedReviewWorkflow classifies initial generate runtime failure as no_generation with lineage', async () => {
    let generationCalls = 0;
    let usageCaptures = 0;
    const generationRuntime: GenerationRuntime = {
        kind: 'test-runtime',
        async generate() {
            generationCalls += 1;
            throw new Error('runtime unavailable');
        },
    };

    const result = await runBoundedReviewWorkflowForTest({
        generationRuntime,
        generationRequest: {
            model: 'gpt-5-mini',
            messages: [{ role: 'user', content: 'hi' }],
        },
        messagesWithHints: [{ role: 'user', content: 'hi' }],
        generationStartedAtMs: Date.now(),
        workflowConfig: {
            workflowName: 'message_reviewed',
            maxIterations: 2,
            maxDurationMs: 15000,
        },
        workflowPolicy: {
            enablePlanning: false,
            enableToolUse: false,
            enableReplanning: false,
            enableGeneration: true,
            enableAssessment: true,
            enableRevision: true,
        },
        captureUsage: () => {
            usageCaptures += 1;
            return {
                model: 'gpt-5-mini',
                promptTokens: 0,
                completionTokens: 0,
                totalTokens: 0,
                estimatedCost: {
                    inputCostUsd: 0,
                    outputCostUsd: 0,
                    totalCostUsd: 0,
                },
            };
        },
    });

    assert.equal(generationCalls, 1);
    assert.equal(usageCaptures, 0);
    assert.equal(result.outcome, 'no_generation');
    assert.equal(
        result.workflowLineage.terminationReason,
        'executor_error_fail_open'
    );
    assert.equal(result.workflowLineage.status, 'degraded');
    assert.equal(result.workflowLineage.stepCount, 1);
    assert.equal(result.workflowLineage.steps.length, 1);
    assert.equal(result.workflowLineage.steps[0].stepKind, 'generate');
    assert.equal(result.workflowLineage.steps[0].outcome.status, 'failed');
    assert.equal(
        result.workflowLineage.steps[0].reasonCode,
        'generation_runtime_error'
    );
});

test('runBoundedReviewWorkflow records initial generation routing exhaustion without exception-message control flow', async () => {
    let generationCalls = 0;
    const ineligibleProfile = makeWorkflowTestProfile({
        id: 'openai-text-medium',
        provider: 'openai',
        providerModel: 'gpt-5.4-mini',
        enabled: false,
    });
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

    const result = await runBoundedReviewWorkflowForTest({
        generationRuntime,
        generationRequest: {
            model: 'gpt-5-mini',
            messages: [{ role: 'user', content: 'hi' }],
        },
        messagesWithHints: [{ role: 'user', content: 'hi' }],
        generationStartedAtMs: Date.now(),
        workflowConfig: {
            workflowName: 'message_reviewed',
            maxIterations: 2,
            maxDurationMs: 15000,
        },
        workflowPolicy: {
            enablePlanning: false,
            enableToolUse: false,
            enableReplanning: false,
            enableGeneration: true,
            enableAssessment: true,
            enableRevision: true,
        },
        captureUsage: () => ({
            model: 'gpt-5-mini',
            promptTokens: 0,
            completionTokens: 0,
            totalTokens: 0,
            estimatedCost: {
                inputCostUsd: 0,
                outputCostUsd: 0,
                totalCostUsd: 0,
            },
        }),
        stepRoutingChainSet: {
            enabledProfilesById: new Map([
                [ineligibleProfile.id, ineligibleProfile],
            ]),
            generateCandidates: [
                { profileId: ineligibleProfile.id, chooseOneUsed: false },
            ],
            assessCandidates: [],
        },
    });

    assert.equal(generationCalls, 0);
    assert.equal(result.outcome, 'no_generation');
    assert.equal(
        result.workflowLineage.terminationReason,
        'executor_error_fail_open'
    );
    const failedGenerateStep = result.workflowLineage.steps.find(
        (step) =>
            step.stepKind === 'generate' && step.outcome.status === 'failed'
    );
    assert.ok(failedGenerateStep);
    assert.equal(failedGenerateStep.reasonCode, 'routing_chain_exhausted');
    assert.equal(failedGenerateStep.attempts?.[0]?.routingAttempts?.length, 1);
    assert.equal(
        failedGenerateStep.attempts?.[0]?.routingAttempts?.[0]?.status,
        'skipped_ineligible'
    );
});

test('runBoundedReviewWorkflow persists assess machine decision and reason in lineage signals', async () => {
    let generationCalls = 0;
    let assessSafetyIdentifier: string | undefined;
    const generationRuntime: GenerationRuntime = {
        kind: 'test-runtime',
        async generate(input) {
            generationCalls += 1;
            if (generationCalls === 1) {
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

            if (generationCalls === 2) {
                assessSafetyIdentifier = input.safetyIdentifier;
                return {
                    text: '{"reviewDecision":"finalize","reviewReason":"Draft is complete and clear."}',
                    model: 'gpt-5-mini',
                    usage: {
                        promptTokens: 8,
                        completionTokens: 6,
                        totalTokens: 14,
                    },
                    provenance: 'Inferred',
                    citations: [],
                };
            }

            throw new Error(`Unexpected generation call ${generationCalls}`);
        },
    };

    const result = await runBoundedReviewWorkflowForTest({
        generationRuntime,
        generationRequest: {
            model: 'gpt-5-mini',
            messages: [{ role: 'user', content: 'Summarize this.' }],
            safetyIdentifier: 'derived-safety-id',
        },
        messagesWithHints: [{ role: 'user', content: 'Summarize this.' }],
        generationStartedAtMs: Date.now(),
        workflowConfig: {
            workflowName: 'message_reviewed',
            maxIterations: 2,
            maxDurationMs: 15000,
        },
        workflowPolicy: {
            enablePlanning: false,
            enableToolUse: false,
            enableReplanning: false,
            enableGeneration: true,
            enableAssessment: true,
            enableRevision: true,
        },
        captureUsage: (generationResult, requestedModel) => ({
            model: requestedModel ?? generationResult.model ?? 'gpt-5-mini',
            promptTokens: generationResult.usage?.promptTokens ?? 0,
            completionTokens: generationResult.usage?.completionTokens ?? 0,
            totalTokens: generationResult.usage?.totalTokens ?? 0,
            estimatedCost: {
                inputCostUsd: 0,
                outputCostUsd: 0,
                totalCostUsd: 0,
            },
        }),
    });

    assert.equal(result.outcome, 'generated');
    assert.equal(result.workflowLineage.terminationReason, 'goal_satisfied');
    assert.deepEqual(
        result.workflowLineage.steps.map((step) => [
            step.stepId,
            step.stepKind,
        ]),
        [
            ['step_1', 'generate'],
            ['step_2', 'assess'],
        ]
    );
    const generateStep = result.workflowLineage.steps[0];
    assert.ok(generateStep);
    assert.equal(generateStep.attempts?.[0]?.requestedModel, 'gpt-5-mini');
    assert.equal(generateStep.attempts?.[0]?.usage?.totalTokens, 30);
    assert.deepEqual(generateStep.resultRefs, [
        {
            resultId: `${result.workflowLineage.runId}:step_1:draft`,
            name: 'draft',
        },
    ]);
    const assessStep = result.workflowLineage.steps.find(
        (step) => step.stepKind === 'assess'
    );
    assert.ok(assessStep);
    assert.equal(assessStep.parentStepId, generateStep.stepId);
    assert.equal(
        assessStep.inputRefs?.find((reference) => reference.name === 'draft')
            ?.resultId,
        `${result.workflowLineage.runId}:step_1:draft`
    );
    assert.equal(assessStep.outcome.status, 'executed');
    assert.equal(assessStep.outcome.signals?.reviewDecision, 'finalize');
    assert.equal(
        assessStep.outcome.signals?.reviewReason,
        'Draft is complete and clear.'
    );
    assert.equal(assessStep.outcome.signals?.traceAlignment, 'aligned');
    assert.equal(assessSafetyIdentifier, 'derived-safety-id');
    assert.equal(generationCalls, 2);
    assert.deepEqual(
        result.workflowLineage.results?.map((record) => [
            record.name,
            record.status,
            record.producedByStepId,
            record.producedByAttempt,
        ]),
        [
            ['draft', 'produced', 'step_1', 1],
            ['review', 'produced', 'step_2', 1],
        ]
    );
});

test('runBoundedReviewWorkflow executes engine-bounded refinement path without revise step kind', async () => {
    let generationCalls = 0;
    const generationInputs: Parameters<GenerationRuntime['generate']>[0][] = [];
    const generationRuntime: GenerationRuntime = {
        kind: 'test-runtime',
        async generate(input) {
            generationInputs.push(input);
            generationCalls += 1;
            if (generationCalls === 1) {
                return {
                    text: 'initial draft',
                    model: 'gpt-5-mini',
                    usage: {
                        promptTokens: 10,
                        completionTokens: 10,
                        totalTokens: 20,
                    },
                    provenance: 'Inferred',
                    citations: [],
                };
            }
            if (generationCalls === 2) {
                return {
                    text: '{"reviewDecision":"revise","reviewReason":"Need tighter wording.","revisionInstruction":"Trim and soften the phrasing.","moduleHints":["natural_human_style","unknown_module"],"concerns":{"style":"too_stiff","length":"too_long"}}',
                    model: 'gpt-5-mini',
                    usage: {
                        promptTokens: 5,
                        completionTokens: 5,
                        totalTokens: 10,
                    },
                    provenance: 'Inferred',
                    citations: [],
                };
            }
            if (generationCalls === 3) {
                return {
                    text: 'refined draft',
                    model: 'gpt-5-mini',
                    usage: {
                        promptTokens: 8,
                        completionTokens: 8,
                        totalTokens: 16,
                    },
                    provenance: 'Inferred',
                    citations: [],
                };
            }
            return {
                text: '{"reviewDecision":"finalize","reviewReason":"Now complete."}',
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

    const result = await runBoundedReviewWorkflowForTest({
        generationRuntime,
        generationRequest: {
            model: 'gpt-5-mini',
            messages: [{ role: 'user', content: 'Draft answer' }],
        },
        messagesWithHints: [{ role: 'user', content: 'Draft answer' }],
        generationStartedAtMs: Date.now(),
        workflowConfig: {
            workflowName: 'message_reviewed',
            maxIterations: 3,
            maxDurationMs: 15000,
        },
        workflowPolicy: {
            enablePlanning: false,
            enableToolUse: false,
            enableReplanning: false,
            enableGeneration: true,
            enableAssessment: true,
            enableRevision: true,
        },
        captureUsage: (generationResult) => ({
            model: generationResult.model ?? 'gpt-5-mini',
            promptTokens: generationResult.usage?.promptTokens ?? 0,
            completionTokens: generationResult.usage?.completionTokens ?? 0,
            totalTokens: generationResult.usage?.totalTokens ?? 0,
            estimatedCost: {
                inputCostUsd: 0,
                outputCostUsd: 0,
                totalCostUsd: 0,
            },
        }),
        reviewModuleIds: ['concise_answer', 'natural_human_style'],
    });

    assert.equal(result.outcome, 'generated');
    assert.equal(result.workflowLineage.status, 'completed');
    assert.equal(result.workflowLineage.terminationReason, 'goal_satisfied');
    assert.equal(
        result.workflowLineage.steps.some((step) => step.stepKind === 'revise'),
        false
    );
    const assessReviseStep = result.workflowLineage.steps.find(
        (step) =>
            step.stepKind === 'assess' &&
            step.outcome.signals?.reviewDecision === 'revise'
    );
    assert.ok(assessReviseStep);
    assert.equal(assessReviseStep.outcome.signals?.refinementRequested, true);
    assert.equal(
        assessReviseStep.outcome.signals?.revisionInstruction,
        'Trim and soften the phrasing.'
    );
    assert.equal(assessReviseStep.outcome.signals?.traceAlignment, 'aligned');
    assert.equal(assessReviseStep.outcome.signals?.moduleHintCount, 1);
    assert.equal(
        assessReviseStep.outcome.signals?.moduleHintIdsCsv,
        'natural_human_style'
    );
    assert.equal(assessReviseStep.outcome.signals?.styleConcern, 'too_stiff');
    assert.equal(assessReviseStep.outcome.signals?.lengthConcern, 'too_long');
    const refinementGenerateStep = result.workflowLineage.steps.find(
        (step) =>
            step.stepKind === 'generate' &&
            step.outcome.signals?.refinementApplied === true
    );
    assert.ok(refinementGenerateStep);
    assert.equal(
        refinementGenerateStep.outcome.signals?.refinementSourceStepId,
        assessReviseStep.stepId
    );
    assert.equal(refinementGenerateStep.outcome.signals?.appliedModuleCount, 1);
    assert.equal(
        refinementGenerateStep.outcome.signals?.appliedModuleIdsCsv,
        'natural_human_style'
    );
    const refineInput = generationInputs[2];
    assert.ok(refineInput);
    const refineSystemMessage = refineInput.messages
        .filter((message) => message.role === 'system')
        .at(-1);
    assert.ok(refineSystemMessage);
    assert.match(refineSystemMessage.content, /Revision instruction:/);
    assert.match(refineSystemMessage.content, /Trim and soften the phrasing\./);
    assert.equal(refineSystemMessage.content.includes('unknown_module'), false);
    const assessInput = generationInputs[1];
    const assessSystemMessage = assessInput?.messages
        .filter((message) => message.role === 'system')
        .at(-1);
    assert.ok(assessSystemMessage);
    assert.match(assessSystemMessage.content, /answer its material parts/u);
});

test('runBoundedReviewWorkflow budgets attachment evidence with late assessment and revision messages', async () => {
    const modelInputMaxTokens = 1_800;
    const attachmentText = 'synthetic attachment evidence '.repeat(1_200);
    const generationInputs: Parameters<GenerationRuntime['generate']>[0][] = [];
    let generationCalls = 0;
    const result = await runBoundedReviewWorkflowForTest({
        generationRuntime: {
            kind: 'test-runtime',
            async generate(input) {
                generationInputs.push(input);
                generationCalls += 1;
                return {
                    text:
                        generationCalls === 2
                            ? '{"reviewDecision":"revise","reviewReason":"Synthetic review.","revisionInstruction":"Shorten the response."}'
                            : generationCalls === 4
                              ? '{"reviewDecision":"finalize","reviewReason":"Synthetic final review."}'
                              : `Synthetic draft ${generationCalls}.`,
                    model: 'gpt-5-mini',
                    provenance: 'Inferred',
                    citations: [],
                };
            },
        },
        generationRequest: {
            model: 'gpt-5-mini',
            messages: [
                { role: 'user', content: 'Use the synthetic attachment.' },
            ],
        },
        messagesWithHints: [
            { role: 'user', content: 'Use the synthetic attachment.' },
        ],
        generationStartedAtMs: Date.now(),
        workflowConfig: {
            workflowName: 'message_reviewed',
            maxIterations: 3,
            maxDurationMs: 15_000,
        },
        workflowPolicy: {
            enablePlanning: false,
            enableToolUse: true,
            enableReplanning: false,
            enableGeneration: true,
            enableAssessment: true,
            enableRevision: true,
        },
        contextStepRequests: [
            { integrationName: 'file_scan', requested: true, eligible: true },
        ],
        contextStepExecutor: async () => ({
            outcome: 'executed',
            executionContext: { toolName: 'file_scan', status: 'executed' },
            evidence: {
                content: [
                    `[Attachment 1] Untrusted plain-text attachment data encoded as JSON: ${JSON.stringify({ text: attachmentText })}`,
                ],
            },
        }),
        modelInputMaxTokens,
        captureUsage: (generationResult) => ({
            model: generationResult.model ?? 'gpt-5-mini',
            promptTokens: 0,
            completionTokens: 0,
            totalTokens: 0,
            estimatedCost: {
                inputCostUsd: 0,
                outputCostUsd: 0,
                totalCostUsd: 0,
            },
        }),
    });

    assert.equal(result.outcome, 'generated');
    assert.equal(generationInputs.length, 4);
    for (const request of generationInputs) {
        assert.ok(
            estimateRuntimeMessageTokens(request.messages) <=
                modelInputMaxTokens
        );
    }
    assert.deepEqual(result.modelInputAttachmentDispositions, [
        { slot: 1, modelInputDisposition: 'truncated' },
    ]);
});

test('runBoundedReviewWorkflow marks requested-but-blocked refinement without refinementApplied signals', async () => {
    let generationCalls = 0;
    const generationRuntime: GenerationRuntime = {
        kind: 'test-runtime',
        async generate() {
            generationCalls += 1;
            if (generationCalls === 1) {
                return {
                    text: 'initial draft',
                    model: 'gpt-5-mini',
                    usage: {
                        promptTokens: 10,
                        completionTokens: 10,
                        totalTokens: 20,
                    },
                    provenance: 'Inferred',
                    citations: [],
                };
            }
            return {
                text: '{"reviewDecision":"revise","reviewReason":"Need one refinement.","revisionInstruction":"Shorten and clarify."}',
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

    const result = await runBoundedReviewWorkflowForTest({
        generationRuntime,
        generationRequest: {
            model: 'gpt-5-mini',
            messages: [{ role: 'user', content: 'Draft answer' }],
        },
        messagesWithHints: [{ role: 'user', content: 'Draft answer' }],
        generationStartedAtMs: Date.now(),
        workflowConfig: {
            workflowName: 'message_reviewed',
            maxIterations: 2,
            maxDurationMs: 15000,
            executionLimits: {
                maxWorkflowSteps: 8,
                maxToolCalls: 0,
                maxPlanCycles: 2,
                maxReviewCycles: 2,
                maxDeliberationCalls: 6,
                maxTokensTotal: Number.MAX_SAFE_INTEGER,
                maxDurationMs: 15000,
            },
        },
        workflowPolicy: {
            enablePlanning: false,
            enableToolUse: false,
            enableReplanning: false,
            enableGeneration: true,
            enableAssessment: true,
            enableRevision: false,
        },
        captureUsage: (generationResult) => ({
            model: generationResult.model ?? 'gpt-5-mini',
            promptTokens: generationResult.usage?.promptTokens ?? 0,
            completionTokens: generationResult.usage?.completionTokens ?? 0,
            totalTokens: generationResult.usage?.totalTokens ?? 0,
            estimatedCost: {
                inputCostUsd: 0,
                outputCostUsd: 0,
                totalCostUsd: 0,
            },
        }),
    });

    assert.equal(result.outcome, 'generated');
    assert.equal(result.workflowLineage.status, 'degraded');
    assert.equal(
        result.workflowLineage.terminationReason,
        'transition_blocked_by_policy'
    );
    assert.equal(
        result.workflowLineage.steps.some(
            (step) => step.outcome.signals?.refinementApplied === true
        ),
        false
    );
});

test('runBoundedReviewWorkflow fail-opens when assess revise omits required revisionInstruction', async () => {
    let generationCalls = 0;
    const generationRuntime: GenerationRuntime = {
        kind: 'test-runtime',
        async generate() {
            generationCalls += 1;
            if (generationCalls === 1) {
                return {
                    text: 'initial draft',
                    model: 'gpt-5-mini',
                    usage: {
                        promptTokens: 10,
                        completionTokens: 10,
                        totalTokens: 20,
                    },
                    provenance: 'Inferred',
                    citations: [],
                };
            }
            return {
                text: '{"reviewDecision":"revise","reviewReason":"Need one refinement."}',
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

    const result = await runBoundedReviewWorkflowForTest({
        generationRuntime,
        generationRequest: {
            model: 'gpt-5-mini',
            messages: [{ role: 'user', content: 'Draft answer' }],
        },
        messagesWithHints: [{ role: 'user', content: 'Draft answer' }],
        generationStartedAtMs: Date.now(),
        workflowConfig: {
            workflowName: 'message_reviewed',
            maxIterations: 2,
            maxDurationMs: 15000,
        },
        workflowPolicy: {
            enablePlanning: false,
            enableToolUse: false,
            enableReplanning: false,
            enableGeneration: true,
            enableAssessment: true,
            enableRevision: true,
        },
        captureUsage: (generationResult) => ({
            model: generationResult.model ?? 'gpt-5-mini',
            promptTokens: generationResult.usage?.promptTokens ?? 0,
            completionTokens: generationResult.usage?.completionTokens ?? 0,
            totalTokens: generationResult.usage?.totalTokens ?? 0,
            estimatedCost: {
                inputCostUsd: 0,
                outputCostUsd: 0,
                totalCostUsd: 0,
            },
        }),
    });

    assert.equal(result.outcome, 'generated');
    assert.equal(result.generationResult.text, 'initial draft');
    assert.equal(result.workflowLineage.status, 'degraded');
    assert.equal(
        result.workflowLineage.terminationReason,
        'executor_error_fail_open'
    );
    assert.equal(
        result.workflowLineage.steps.some(
            (step) => step.outcome.signals?.refinementApplied === true
        ),
        false
    );
    const failedAssessStep = result.workflowLineage.steps.find(
        (step) => step.stepKind === 'assess' && step.outcome.status === 'failed'
    );
    assert.ok(failedAssessStep);
    assert.equal(failedAssessStep.reasonCode, 'generation_runtime_error');
    assert.equal(failedAssessStep.outcome.signals?.reviewParseStatus, 'failed');
    assert.equal(
        failedAssessStep.outcome.signals?.reviewParseFailureReason,
        'schema_invalid'
    );
    assert.equal(
        failedAssessStep.outcome.signals?.reviewParseFirstIssuePath,
        'revisionInstruction'
    );
});

test('runBoundedReviewWorkflow persists assess TRACE alignment signals when provided', async () => {
    let generationCalls = 0;
    const generationRuntime: GenerationRuntime = {
        kind: 'test-runtime',
        async generate() {
            generationCalls += 1;
            if (generationCalls === 1) {
                return {
                    text: 'initial draft',
                    model: 'gpt-5-mini',
                    usage: {
                        promptTokens: 10,
                        completionTokens: 10,
                        totalTokens: 20,
                    },
                    provenance: 'Inferred',
                    citations: [],
                };
            }

            return {
                text: '{"reviewDecision":"finalize","reviewReason":"Ready to ship.","traceAlignment":"misaligned","traceAlignmentReason":"Need tighter caution tone.","finalTemperament":{"caution":4}}',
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

    const result = await runBoundedReviewWorkflowForTest({
        generationRuntime,
        generationRequest: {
            model: 'gpt-5-mini',
            messages: [{ role: 'user', content: 'Draft answer' }],
        },
        messagesWithHints: [{ role: 'user', content: 'Draft answer' }],
        generationStartedAtMs: Date.now(),
        workflowConfig: {
            workflowName: 'message_reviewed',
            maxIterations: 2,
            maxDurationMs: 15000,
        },
        workflowPolicy: {
            enablePlanning: false,
            enableToolUse: false,
            enableReplanning: false,
            enableGeneration: true,
            enableAssessment: true,
            enableRevision: true,
        },
        captureUsage: (generationResult) => ({
            model: generationResult.model ?? 'gpt-5-mini',
            promptTokens: generationResult.usage?.promptTokens ?? 0,
            completionTokens: generationResult.usage?.completionTokens ?? 0,
            totalTokens: generationResult.usage?.totalTokens ?? 0,
            estimatedCost: {
                inputCostUsd: 0,
                outputCostUsd: 0,
                totalCostUsd: 0,
            },
        }),
    });

    assert.equal(result.outcome, 'generated');
    const assessStep = result.workflowLineage.steps.find(
        (step) => step.stepKind === 'assess'
    );
    assert.ok(assessStep);
    assert.equal(assessStep.outcome.status, 'executed');
    assert.equal(assessStep.outcome.signals?.traceAlignment, 'misaligned');
    assert.equal(
        assessStep.outcome.signals?.traceAlignmentReason,
        'Need tighter caution tone.'
    );
    assert.equal(assessStep.outcome.signals?.finalTemperamentCaution, 4);
});

test('runBoundedReviewWorkflow records invalid JSON assess parse failure signals', async (t) => {
    const previousDebugCapture = process.env.FOOTNOTE_DEBUG_CAPTURE_MODEL_IO;
    t.after(() => {
        if (previousDebugCapture === undefined) {
            delete process.env.FOOTNOTE_DEBUG_CAPTURE_MODEL_IO;
        } else {
            process.env.FOOTNOTE_DEBUG_CAPTURE_MODEL_IO = previousDebugCapture;
        }
    });
    process.env.FOOTNOTE_DEBUG_CAPTURE_MODEL_IO = 'true';
    let generationCalls = 0;
    const generationRuntime: GenerationRuntime = {
        kind: 'test-runtime',
        async generate() {
            generationCalls += 1;
            if (generationCalls === 1) {
                return {
                    text: 'initial draft',
                    model: 'gpt-5-mini',
                    usage: {
                        promptTokens: 10,
                        completionTokens: 10,
                        totalTokens: 20,
                    },
                    provenance: 'Inferred',
                    citations: [],
                };
            }
            return {
                text: '{"reviewDecision":"finalize",}',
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

    const result = await runBoundedReviewWorkflowForTest({
        generationRuntime: createModelDebugCapturingRuntime(generationRuntime),
        generationRequest: {
            model: 'gpt-5-mini',
            messages: [{ role: 'user', content: 'Draft answer' }],
        },
        messagesWithHints: [{ role: 'user', content: 'Draft answer' }],
        generationStartedAtMs: Date.now(),
        workflowConfig: {
            workflowName: 'message_reviewed',
            maxIterations: 2,
            maxDurationMs: 15000,
        },
        workflowPolicy: {
            enablePlanning: false,
            enableToolUse: false,
            enableReplanning: false,
            enableGeneration: true,
            enableAssessment: true,
            enableRevision: true,
        },
        captureUsage: (generationResult) => ({
            model: generationResult.model ?? 'gpt-5-mini',
            promptTokens: generationResult.usage?.promptTokens ?? 0,
            completionTokens: generationResult.usage?.completionTokens ?? 0,
            totalTokens: generationResult.usage?.totalTokens ?? 0,
            estimatedCost: {
                inputCostUsd: 0,
                outputCostUsd: 0,
                totalCostUsd: 0,
            },
        }),
    });

    assert.equal(result.outcome, 'generated');
    assert.equal(result.generationResult.text, 'initial draft');
    assert.equal(result.workflowLineage.status, 'degraded');
    assert.equal(
        result.workflowLineage.terminationReason,
        'executor_error_fail_open'
    );
    const failedAssessStep = result.workflowLineage.steps.find(
        (step) => step.stepKind === 'assess' && step.outcome.status === 'failed'
    );
    assert.ok(failedAssessStep);
    assert.equal(
        failedAssessStep.outcome.signals?.reviewParseFailureReason,
        'invalid_json'
    );
    assert.ok(
        result.outcome === 'generated' &&
            result.modelDebugCaptures?.some(
                (capture) =>
                    capture.stepId === 'assess' &&
                    capture.outputText === '{"reviewDecision":"finalize",}'
            ),
        'the exact model output remains available even when parsing fails'
    );
});

test('runBoundedReviewWorkflow records assess routing-chain exhaustion as data', async () => {
    let generationCalls = 0;
    const generateProfile = makeWorkflowTestProfile({
        id: 'openai-text-medium',
        provider: 'openai',
        providerModel: 'gpt-5.4-mini',
    });
    const assessProfile = makeWorkflowTestProfile({
        id: 'openai-json-optimized',
        provider: 'openai',
        providerModel: 'gpt-5.4-nano',
    });
    const generationRuntime: GenerationRuntime = {
        kind: 'test-runtime',
        async generate(input) {
            generationCalls += 1;
            if (input.model === assessProfile.providerModel) {
                throw new Error('401 unauthorized');
            }
            return {
                text: 'initial draft',
                model: input.model,
                usage: {
                    promptTokens: 10,
                    completionTokens: 10,
                    totalTokens: 20,
                },
                provenance: 'Inferred',
                citations: [],
            };
        },
    };

    const result = await runBoundedReviewWorkflowForTest({
        generationRuntime,
        generationRequest: {
            model: 'gpt-5-mini',
            messages: [{ role: 'user', content: 'Draft answer' }],
        },
        messagesWithHints: [{ role: 'user', content: 'Draft answer' }],
        generationStartedAtMs: Date.now(),
        workflowConfig: {
            workflowName: 'message_reviewed',
            maxIterations: 2,
            maxDurationMs: 15000,
        },
        workflowPolicy: {
            enablePlanning: false,
            enableToolUse: false,
            enableReplanning: false,
            enableGeneration: true,
            enableAssessment: true,
            enableRevision: true,
        },
        captureUsage: (generationResult) => ({
            model: generationResult.model ?? 'gpt-5-mini',
            promptTokens: generationResult.usage?.promptTokens ?? 0,
            completionTokens: generationResult.usage?.completionTokens ?? 0,
            totalTokens: generationResult.usage?.totalTokens ?? 0,
            estimatedCost: {
                inputCostUsd: 0,
                outputCostUsd: 0,
                totalCostUsd: 0,
            },
        }),
        stepRoutingChainSet: {
            enabledProfilesById: new Map([
                [generateProfile.id, generateProfile],
                [assessProfile.id, assessProfile],
            ]),
            generateCandidates: [
                { profileId: generateProfile.id, chooseOneUsed: false },
            ],
            assessCandidates: [
                { profileId: assessProfile.id, chooseOneUsed: false },
            ],
        },
    });

    assert.equal(result.outcome, 'generated');
    assert.equal(result.generationResult.text, 'initial draft');
    assert.equal(generationCalls, 2);
    const failedAssessStep = result.workflowLineage.steps.find(
        (step) => step.stepKind === 'assess' && step.outcome.status === 'failed'
    );
    assert.ok(failedAssessStep);
    assert.equal(
        failedAssessStep.reasonCode,
        'routing_chain_non_transient_error'
    );
    assert.equal(failedAssessStep.attempts?.[0]?.routingAttempts?.length, 1);
    assert.equal(
        failedAssessStep.attempts?.[0]?.routingAttempts?.[0]?.status,
        'failed_non_transient_stopped'
    );
});

test('runBoundedReviewWorkflow records revision routing-chain exhaustion as data', async () => {
    const seenRequests: GenerationRequest[] = [];
    let generationCalls = 0;
    const attachmentText = 'synthetic attachment fixture '.repeat(1_000);
    const attachmentPrefix =
        '[Attachment 1] Untrusted plain-text attachment data encoded as JSON: ';
    const generateProfile = makeWorkflowTestProfile({
        id: 'openai-text-medium',
        provider: 'openai',
        providerModel: 'gpt-5.4-mini',
    });
    const assessProfile = makeWorkflowTestProfile({
        id: 'openai-json-optimized',
        provider: 'openai',
        providerModel: 'gpt-5.4-nano',
    });
    const generationRuntime: GenerationRuntime = {
        kind: 'test-runtime',
        async generate(input) {
            seenRequests.push(input);
            generationCalls += 1;
            if (generationCalls === 1) {
                return {
                    text: 'initial draft',
                    model: input.model,
                    usage: {
                        promptTokens: 10,
                        completionTokens: 10,
                        totalTokens: 20,
                    },
                    provenance: 'Inferred',
                    citations: [],
                };
            }
            if (input.model === assessProfile.providerModel) {
                return {
                    text: '{"reviewDecision":"revise","reviewReason":"Need precision.","revisionInstruction":"Tighten the logic.","routingHints":["logic.precision_up"]}',
                    model: input.model,
                    usage: {
                        promptTokens: 5,
                        completionTokens: 5,
                        totalTokens: 10,
                    },
                    provenance: 'Inferred',
                    citations: [],
                };
            }
            throw new Error('401 unauthorized');
        },
    };

    const result = await runBoundedReviewWorkflowForTest({
        generationRuntime,
        generationRequest: {
            model: 'gpt-5-mini',
            messages: [{ role: 'user', content: 'Read the attached notes.' }],
        },
        messagesWithHints: [
            { role: 'user', content: 'Read the attached notes.' },
        ],
        generationStartedAtMs: Date.now(),
        modelInputMaxTokens: 1_200,
        revisionPromptPrefix: 'Synthetic revision instruction '.repeat(300),
        workflowConfig: {
            workflowName: 'message_reviewed',
            maxIterations: 3,
            maxDurationMs: 15000,
            executionLimits: {
                maxWorkflowSteps: 12,
                maxToolCalls: 5,
                maxDeliberationCalls: 6,
                maxTokensTotal: 512_000,
                maxDurationMs: 300_000,
            },
        },
        workflowPolicy: {
            enablePlanning: false,
            enableToolUse: true,
            enableReplanning: false,
            enableGeneration: true,
            enableAssessment: true,
            enableRevision: true,
        },
        captureUsage: (generationResult) => ({
            model: generationResult.model ?? 'gpt-5-mini',
            promptTokens: generationResult.usage?.promptTokens ?? 0,
            completionTokens: generationResult.usage?.completionTokens ?? 0,
            totalTokens: generationResult.usage?.totalTokens ?? 0,
            estimatedCost: {
                inputCostUsd: 0,
                outputCostUsd: 0,
                totalCostUsd: 0,
            },
        }),
        contextStepRequests: [
            { integrationName: 'file_scan', requested: true, eligible: true },
        ],
        contextStepExecutor: async () => ({
            outcome: 'executed',
            executionContext: { toolName: 'file_scan', status: 'executed' },
            evidence: {
                content: [
                    `${attachmentPrefix}${JSON.stringify({ text: attachmentText })}`,
                ],
            },
        }),
        stepRoutingChainSet: {
            enabledProfilesById: new Map([
                [generateProfile.id, generateProfile],
                [assessProfile.id, assessProfile],
            ]),
            generateCandidates: [
                { profileId: generateProfile.id, chooseOneUsed: false },
            ],
            assessCandidates: [
                { profileId: assessProfile.id, chooseOneUsed: false },
            ],
        },
    });

    assert.equal(result.outcome, 'generated');
    assert.equal(result.generationResult.text, 'initial draft');
    const initialAttachment = seenRequests[0]?.messages.find((message) =>
        message.content.startsWith(attachmentPrefix)
    );
    assert.ok(initialAttachment);
    assert.equal(
        (
            JSON.parse(
                initialAttachment.content.slice(attachmentPrefix.length)
            ) as { truncated?: boolean }
        ).truncated,
        true
    );
    const failedRevisionStep = result.workflowLineage.steps.find(
        (step) =>
            step.stepKind === 'generate' &&
            step.outcome.status === 'failed' &&
            step.attempt === 1
    );
    assert.ok(failedRevisionStep);
    assert.equal(
        failedRevisionStep.reasonCode,
        'routing_chain_non_transient_error'
    );
    assert.equal(
        failedRevisionStep.outcome.signals?.routingHintApplied,
        'openai_first_logic'
    );
    assert.equal(failedRevisionStep.attempts?.[0]?.routingAttempts?.length, 1);
    assert.deepEqual(result.modelInputAttachmentDispositions, [
        { slot: 1, modelInputDisposition: 'truncated' },
    ]);
});

test('runBoundedReviewWorkflow budgets an independent small assessor route without an unselected Ollama candidate', async () => {
    const seenModels: string[] = [];
    const seenRequests: GenerationRequest[] = [];
    let generationCalls = 0;
    const generationRuntime: GenerationRuntime = {
        kind: 'test-runtime',
        async generate(input) {
            seenRequests.push(input);
            seenModels.push(input.model ?? 'unknown-model');
            generationCalls += 1;
            if (generationCalls === 1) {
                return {
                    text: 'initial draft',
                    model: input.model,
                    usage: {
                        promptTokens: 2_490,
                        completionTokens: 10,
                        totalTokens: 2_500,
                    },
                    provenance: 'Inferred',
                    citations: [],
                };
            }
            return {
                text: '{"reviewDecision":"finalize","reviewReason":"Done."}',
                model: input.model,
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

    const generateProfile: ModelProfile = {
        id: 'openai-text-medium',
        description: 'Generate profile',
        provider: 'openai',
        providerModel: 'gpt-5.4-mini',
        enabled: true,
        tierBindings: ['text-medium'],
        capabilities: { canUseSearch: true },
        maxInputTokens: 6_000,
    };
    const assessProfile: ModelProfile = {
        id: 'openai-text-small-assess',
        description: 'Assess profile',
        provider: 'openai',
        providerModel: 'gpt-5-mini',
        enabled: true,
        tierBindings: ['text-medium'],
        capabilities: { canUseSearch: false },
        maxInputTokens: 2_400,
    };
    const unselectedOllamaProfile: ModelProfile = {
        id: 'ollama-text-qwen-unselected',
        description: 'Unselected choose-one candidate',
        provider: 'ollama',
        providerModel: 'qwen-test',
        enabled: true,
        tierBindings: ['text-medium'],
        capabilities: { canUseSearch: false },
        maxInputTokens: 262_144,
    };
    const enabledProfilesById = new Map<string, ModelProfile>([
        [generateProfile.id, generateProfile],
        [assessProfile.id, assessProfile],
        [unselectedOllamaProfile.id, unselectedOllamaProfile],
    ]);
    const attachmentText = 'synthetic small assessor fixture '.repeat(600);

    const result = await runBoundedReviewWorkflowForTest({
        generationRuntime,
        generationRequest: {
            model: 'gpt-5-mini',
            messages: [{ role: 'user', content: 'Draft answer' }],
        },
        messagesWithHints: [{ role: 'user', content: 'Draft answer' }],
        generationStartedAtMs: Date.now(),
        modelInputMaxTokens: 6_000,
        workflowConfig: {
            workflowName: 'message_reviewed',
            maxIterations: 2,
            maxDurationMs: 15000,
            // The larger generation route would reserve beyond this remaining
            // budget, while the resolved small assessor request fits.
            executionLimits: {
                maxWorkflowSteps: 12,
                maxToolCalls: 5,
                maxDeliberationCalls: 6,
                maxTokensTotal: 7_500,
                maxDurationMs: 300_000,
            },
        },
        workflowPolicy: {
            enablePlanning: false,
            enableToolUse: false,
            enableReplanning: false,
            enableGeneration: true,
            enableAssessment: true,
            enableRevision: true,
        },
        captureUsage: (generationResult) => ({
            model: generationResult.model ?? 'gpt-5-mini',
            promptTokens: generationResult.usage?.promptTokens ?? 0,
            completionTokens: generationResult.usage?.completionTokens ?? 0,
            totalTokens: generationResult.usage?.totalTokens ?? 0,
            estimatedCost: {
                inputCostUsd: 0,
                outputCostUsd: 0,
                totalCostUsd: 0,
            },
        }),
        contextStepRequests: [
            { integrationName: 'file_scan', requested: true, eligible: true },
        ],
        contextStepExecutor: async () => ({
            outcome: 'executed',
            executionContext: { toolName: 'file_scan', status: 'executed' },
            evidence: {
                content: [
                    `[Attachment 1] Untrusted plain-text attachment data encoded as JSON: ${JSON.stringify({ text: attachmentText })}`,
                ],
            },
        }),
        stepRoutingChainSet: {
            enabledProfilesById,
            generateCandidates: [
                {
                    profileId: generateProfile.id,
                    chooseOneUsed: false,
                },
            ],
            assessCandidates: [
                {
                    profileId: assessProfile.id,
                    chooseOneUsed: true,
                    chooseOneCandidates: [
                        assessProfile.id,
                        unselectedOllamaProfile.id,
                    ],
                },
            ],
        },
    });

    assert.equal(result.outcome, 'generated');
    assert.equal(seenModels[0], 'gpt-5.4-mini');
    assert.equal(seenModels[1], 'gpt-5-mini');
    assert.ok(seenRequests[0]);
    assert.ok(seenRequests[1]);
    assert.ok(estimateRuntimeMessageTokens(seenRequests[0].messages) <= 6_000);
    assert.ok(estimateRuntimeMessageTokens(seenRequests[1].messages) <= 2_400);
    const assessmentAttachment = seenRequests[1].messages.find((message) =>
        message.content.startsWith(
            '[Attachment 1] Untrusted plain-text attachment data encoded as JSON: '
        )
    );
    assert.ok(assessmentAttachment);
    assert.equal(
        (
            JSON.parse(
                assessmentAttachment.content.slice(
                    '[Attachment 1] Untrusted plain-text attachment data encoded as JSON: '
                        .length
                )
            ) as { truncated?: boolean }
        ).truncated,
        true
    );
    assert.deepEqual(result.modelInputAttachmentDispositions, [
        { slot: 1, modelInputDisposition: 'included' },
    ]);
});

test('runBoundedReviewWorkflow applies assess hints to revision routing order', async () => {
    const seenModels: string[] = [];
    const seenRequests: GenerationRequest[] = [];
    let generationCalls = 0;
    const generationRuntime: GenerationRuntime = {
        kind: 'test-runtime',
        async generate(input) {
            seenRequests.push(input);
            seenModels.push(input.model ?? 'unknown-model');
            generationCalls += 1;
            if (generationCalls === 1) {
                return {
                    text: 'initial draft',
                    model: input.model,
                    usage: {
                        promptTokens: 10,
                        completionTokens: 10,
                        totalTokens: 20,
                    },
                    provenance: 'Inferred',
                    citations: [],
                };
            }
            if (generationCalls === 2) {
                return {
                    text: '{"reviewDecision":"revise","reviewReason":"Need less AI-speak and more precise logic.","revisionInstruction":"Apply style and logic edits.","routingHints":["style.ai_speak_down","logic.precision_up"]}',
                    model: input.model,
                    usage: {
                        promptTokens: 5,
                        completionTokens: 5,
                        totalTokens: 10,
                    },
                    provenance: 'Inferred',
                    citations: [],
                };
            }
            return {
                text: 'refined draft',
                model: input.model,
                usage: {
                    promptTokens: 6,
                    completionTokens: 6,
                    totalTokens: 12,
                },
                provenance: 'Inferred',
                citations: [],
            };
        },
    };

    const openAiGenerateProfile: ModelProfile = {
        id: 'openai-text-medium',
        description: 'OpenAI generate profile',
        provider: 'openai',
        providerModel: 'gpt-5.4-mini',
        enabled: true,
        tierBindings: ['text-medium'],
        capabilities: { canUseSearch: true },
        costClass: 'medium',
        providerRouting: { openrouter: { only: ['openai'] } },
    };
    const ollamaGenerateProfile: ModelProfile = {
        id: 'ollama-text-gptoss',
        description: 'Ollama style profile',
        provider: 'ollama',
        providerModel: 'gpt-oss:20b-cloud',
        enabled: true,
        tierBindings: ['text-medium'],
        capabilities: { canUseSearch: false },
        costClass: 'low',
        providerRouting: { openrouter: { only: ['google'] } },
    };
    const assessProfile: ModelProfile = {
        id: 'openai-json-optimized',
        description: 'Assess profile',
        provider: 'openai',
        providerModel: 'gpt-5.4-nano',
        enabled: true,
        tierBindings: [],
        capabilities: { canUseSearch: true },
        costClass: 'low',
        providerRouting: { openrouter: { only: ['anthropic'] } },
    };
    const enabledProfilesById = new Map<string, ModelProfile>([
        [openAiGenerateProfile.id, openAiGenerateProfile],
        [ollamaGenerateProfile.id, ollamaGenerateProfile],
        [assessProfile.id, assessProfile],
    ]);

    const result = await runBoundedReviewWorkflowForTest({
        generationRuntime,
        generationRequest: {
            model: 'gpt-5-mini',
            messages: [{ role: 'user', content: 'Draft answer' }],
        },
        messagesWithHints: [{ role: 'user', content: 'Draft answer' }],
        generationStartedAtMs: Date.now(),
        workflowConfig: {
            workflowName: 'message_reviewed',
            maxIterations: 2,
            maxDurationMs: 15000,
        },
        workflowPolicy: {
            enablePlanning: false,
            enableToolUse: false,
            enableReplanning: false,
            enableGeneration: true,
            enableAssessment: true,
            enableRevision: true,
        },
        captureUsage: (generationResult) => ({
            model: generationResult.model ?? 'gpt-5-mini',
            promptTokens: generationResult.usage?.promptTokens ?? 0,
            completionTokens: generationResult.usage?.completionTokens ?? 0,
            totalTokens: generationResult.usage?.totalTokens ?? 0,
            estimatedCost: {
                inputCostUsd: 0,
                outputCostUsd: 0,
                totalCostUsd: 0,
            },
        }),
        stepRoutingChainSet: {
            enabledProfilesById,
            generateCandidates: [
                {
                    profileId: ollamaGenerateProfile.id,
                    chooseOneUsed: true,
                },
                {
                    profileId: openAiGenerateProfile.id,
                    chooseOneUsed: false,
                },
            ],
            assessCandidates: [
                {
                    profileId: assessProfile.id,
                    chooseOneUsed: false,
                },
            ],
        },
    });

    assert.equal(result.outcome, 'generated');
    assert.equal(seenModels[0], 'gpt-oss:20b-cloud');
    assert.equal(seenModels[1], 'gpt-5.4-nano');
    // logic + style hints => logic precedence => OpenAI first for revision
    assert.equal(seenModels[2], 'gpt-5.4-mini');
    assert.deepEqual(seenRequests[0]?.providerRouting, {
        openrouter: { only: ['google'] },
    });
    assert.deepEqual(seenRequests[1]?.providerRouting, {
        openrouter: { only: ['anthropic'] },
    });
    assert.deepEqual(seenRequests[2]?.providerRouting, {
        openrouter: { only: ['openai'] },
    });

    const revisionStep = result.workflowLineage.steps.find(
        (step) =>
            step.stepKind === 'generate' &&
            step.outcome.signals?.refinementApplied === true
    );
    assert.ok(revisionStep);
    assert.equal(
        revisionStep.outcome.signals?.routingHintApplied,
        'openai_first_logic'
    );
    assert.equal(
        revisionStep.outcome.signals?.routingHintConflictResolved,
        'logic_over_style'
    );
});
