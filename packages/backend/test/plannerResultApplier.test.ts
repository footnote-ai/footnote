/**
 * @description: Verifies planner-result policy application seam behavior.
 * @footnote-scope: test
 * @footnote-module: PlannerResultApplierTests
 * @footnote-risk: medium - Regressions here can misapply planner suggestions and alter routing.
 * @footnote-ethics: high - This seam enforces planner-advisory boundaries under backend policy.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import type { PostChatRequest } from '@footnote/contracts/web';
import { runtimeConfig } from '../src/config.js';
import { resolveExecutionContract } from '../src/services/executionContractResolver.js';
import { createPlannerResultApplier } from '../src/services/chatOrchestrator/plannerResultApplier.js';
import type { PlannerStepResult } from '../src/services/plannerWorkflowSeams.js';

const createChatRequest = (
    overrides: Partial<PostChatRequest> = {}
): PostChatRequest => ({
    surface: 'discord',
    trigger: { kind: 'direct' },
    latestUserInput: 'Weather in Paris please',
    conversation: [{ role: 'user', content: 'Weather in Paris please' }],
    capabilities: {
        canReact: true,
        canGenerateImages: true,
        canUseTts: true,
    },
    ...overrides,
});

const createPlannerStepResult = (
    overrides: Partial<PlannerStepResult> = {}
): PlannerStepResult => ({
    plan: {
        action: 'message',
        modality: 'text',
        requestedCapabilityProfile: 'strict-review',
        safetyTier: 'Low',
        reasoning: 'Need weather details.',
        generation: {
            reasoningEffort: 'low',
            verbosity: 'low',
            toolIntent: {
                toolName: 'weather_forecast',
                requested: true,
                input: {
                    location: {
                        type: 'place_query',
                        query: 'Paris',
                    },
                },
            },
            search: {
                query: 'Paris weather',
                contextSize: 'low',
                intent: 'current_facts',
            },
        },
    },
    execution: {
        status: 'executed',
        purpose: 'chat_orchestrator_action_selection',
        contractType: 'text_json',
        durationMs: 12,
    },
    ingestion: {
        outputApplyOutcome: 'accepted',
        fallbackTier: 'none',
        correctionCodes: [],
        outOfContractFields: [],
        authorityFieldAttempts: [],
    },
    diagnostics: {
        rawToolIntentPresent: true,
        normalizedToolIntentPresent: true,
        toolIntentRejected: false,
        toolIntentRejectionReasons: [],
        rawToolIntentName: 'weather_forecast',
        normalizedToolIntentName: 'weather_forecast',
    },
    ...overrides,
});

const createApplier = (options: { nativeSearchRequired?: boolean } = {}) => {
    const enabledProfiles = runtimeConfig.modelProfiles.catalog.filter(
        (profile) => profile.enabled
    );
    const searchCapableProfiles = enabledProfiles.filter(
        (profile) => profile.capabilities.canUseSearch
    );
    const enabledProfilesById = new Map(
        enabledProfiles.map((profile) => [profile.id, profile])
    );
    const defaultResponseProfile =
        enabledProfiles.find(
            (profile) =>
                profile.id === runtimeConfig.modelProfiles.defaultProfileId
        ) ?? enabledProfiles[0];
    assert.ok(defaultResponseProfile);

    return createPlannerResultApplier({
        enabledProfiles,
        searchCapableProfiles,
        enabledProfilesById,
        defaultResponseProfile,
        nativeSearchRequired: options.nativeSearchRequired ?? true,
        logger: {
            debug: () => undefined,
            warn: () => undefined,
        },
    });
};

test('PlannerResultApplier keeps native search capability separate from optional context search', () => {
    const applier = createApplier({ nativeSearchRequired: false });
    const output = applier({
        normalizedRequest: createChatRequest(),
        plannerStepResult: createPlannerStepResult({
            plan: {
                ...createPlannerStepResult().plan,
                generation: {
                    ...createPlannerStepResult().plan.generation,
                    toolIntent: undefined,
                },
            },
            diagnostics: {
                rawToolIntentPresent: false,
                normalizedToolIntentPresent: false,
                toolIntentRejected: false,
                toolIntentRejectionReasons: [],
            },
        }),
        clarificationContinuation: { kind: 'none' },
        resolvedExecutionPolicy: resolveExecutionContract({
            presetId: 'quality-grounded',
        }).policyContract,
    });

    assert.equal(output.rerouteApplied, false);
    assert.equal(
        output.originalSelectedProfileId,
        output.effectiveSelectedProfileId
    );
    assert.ok(
        output.contextStepRequests?.some(
            (request) => request.integrationName === 'web_search'
        )
    );
    const sourceRequest = output.contextStepRequests?.find(
        (request) => request.integrationName === 'github_source'
    );
    assert.deepEqual(
        {
            requested: sourceRequest?.requested,
            eligible: sourceRequest?.eligible,
            input: sourceRequest?.input,
        },
        { requested: false, eligible: false, input: {} }
    );
});

test('PlannerResultApplier requests backend image context for a clear session follow-up', () => {
    const output = createApplier({ nativeSearchRequired: false })({
        normalizedRequest: createChatRequest({
            surface: 'web',
            sessionId: 'web-session-a',
            surfaceContext: { userId: 'web-user-a' },
            latestUserInput: 'What else is in this picture?',
            conversation: [
                { role: 'user', content: 'Describe this image' },
                { role: 'assistant', content: 'A red bicycle.' },
                { role: 'user', content: 'What else is in this picture?' },
            ],
        }),
        plannerStepResult: createPlannerStepResult(),
        clarificationContinuation: { kind: 'none' },
        resolvedExecutionPolicy: resolveExecutionContract({
            presetId: 'quality-grounded',
        }).policyContract,
    });

    const fileScanRequest = output.contextStepRequests?.find(
        (request) => request.integrationName === 'file_scan'
    );
    assert.ok(fileScanRequest);
    assert.deepEqual(fileScanRequest.input?.attachments, []);
    assert.deepEqual(fileScanRequest.input?.imageContextScope, {
        surface: 'web',
        sessionId: 'web-session-a',
        userId: 'web-user-a',
    });
});

test('PlannerResultApplier applies surface coercion for web requests', () => {
    const applier = createApplier();
    const output = applier({
        normalizedRequest: createChatRequest({ surface: 'web' }),
        plannerStepResult: createPlannerStepResult({
            plan: {
                ...createPlannerStepResult().plan,
                action: 'react',
                reaction: '👍',
            },
        }),
        clarificationContinuation: { kind: 'none' },
        resolvedExecutionPolicy: resolveExecutionContract({
            presetId: 'fast-direct',
        }).policyContract,
    });

    assert.equal(output.plan.action, 'message');
    assert.ok(output.surfacePolicy);
    assert.equal(output.plannerApplyOutcome, 'applied');
});

test('PlannerResultApplier merges request TRACE target overrides', () => {
    const applier = createApplier();
    const output = applier({
        normalizedRequest: createChatRequest({
            traceTarget: {
                tightness: 5,
                caution: 4,
            },
        }),
        plannerStepResult: createPlannerStepResult(),
        clarificationContinuation: { kind: 'none' },
        resolvedExecutionPolicy: resolveExecutionContract({
            presetId: 'balanced',
        }).policyContract,
    });

    assert.equal(output.generationForExecution.temperament?.tightness, 5);
    assert.equal(output.generationForExecution.temperament?.caution, 4);
    assert.equal(output.generationForExecution.temperament?.rationale, 3);
    assert.equal(output.generationForExecution.temperament?.attribution, 3);
    assert.equal(output.generationForExecution.temperament?.extent, 3);
});

test('PlannerResultApplier enforces single-tool policy and derives weather context-step request', () => {
    const applier = createApplier();
    const output = applier({
        normalizedRequest: createChatRequest(),
        plannerStepResult: createPlannerStepResult(),
        clarificationContinuation: { kind: 'none' },
        resolvedExecutionPolicy: resolveExecutionContract({
            presetId: 'quality-grounded',
        }).policyContract,
    });

    assert.equal(output.toolRequestContext.toolName, 'weather_forecast');
    assert.equal(output.toolRequestContext.requested, true);
    assert.equal(
        output.contextStepRequests?.[0]?.integrationName,
        'weather_forecast'
    );
    assert.deepEqual(output.generationForExecution.search, {
        query: 'Paris weather',
        contextSize: 'low',
        intent: 'current_facts',
    });
});

test('PlannerResultApplier carries a validated GitHub object reference into context execution', () => {
    const applier = createApplier();
    const output = applier({
        normalizedRequest: createChatRequest({
            latestUserInput: 'What changed in PR #528 in acme/repo?',
            conversation: [
                {
                    role: 'user',
                    content: 'What changed in PR #528 in acme/repo?',
                },
            ],
        }),
        plannerStepResult: createPlannerStepResult({
            plan: {
                ...createPlannerStepResult().plan,
                generation: {
                    reasoningEffort: 'low',
                    verbosity: 'low',
                    githubContext: {
                        repository: 'acme/repo',
                        sections: ['pulls'],
                        reference: { kind: 'pull_request', number: 528 },
                    },
                },
            },
        }),
        clarificationContinuation: { kind: 'none' },
        resolvedExecutionPolicy: resolveExecutionContract({
            presetId: 'quality-grounded',
        }).policyContract,
    });

    assert.deepEqual(output.contextStepRequests?.[0]?.input, {
        repository: 'acme/repo',
        sections: ['pulls'],
        reference: { kind: 'pull_request', number: 528 },
    });
});

test('PlannerResultApplier passes the selected repository source unchanged to the source integration', () => {
    const applier = createApplier();
    const latestUserInput =
        'Inspect acme/repo at main in src/service.ts for target()';
    const selection = {
        repository: 'acme/repo',
        revision: 'main',
        path: 'src/service.ts',
        searchTerm: 'target()',
    };
    const output = applier({
        normalizedRequest: createChatRequest({
            latestUserInput,
            conversation: [{ role: 'user', content: latestUserInput }],
        }),
        plannerStepResult: createPlannerStepResult({
            plan: {
                ...createPlannerStepResult().plan,
                generation: {
                    ...createPlannerStepResult().plan.generation,
                    githubSource: selection,
                },
            },
        }),
        clarificationContinuation: { kind: 'none' },
        resolvedExecutionPolicy: resolveExecutionContract({
            presetId: 'quality-grounded',
        }).policyContract,
    });

    const sourceRequest = output.contextStepRequests?.find(
        (request) => request.integrationName === 'github_source'
    );
    assert.deepEqual(
        {
            requested: sourceRequest?.requested,
            eligible: sourceRequest?.eligible,
            input: sourceRequest?.input,
        },
        { requested: true, eligible: true, input: selection }
    );
});

test('PlannerResultApplier resolves profile and keeps planner suggestions non-authoritative', () => {
    const applier = createApplier();
    const output = applier({
        normalizedRequest: createChatRequest(),
        plannerStepResult: createPlannerStepResult({
            plan: {
                ...createPlannerStepResult().plan,
                requestedCapabilityProfile: 'strict-review',
            },
        }),
        clarificationContinuation: { kind: 'none' },
        resolvedExecutionPolicy: resolveExecutionContract({
            presetId: 'fast-direct',
        }).policyContract,
    });

    assert.equal(typeof output.selectedResponseProfile.id, 'string');
    assert.equal(output.plan.profileId, output.selectedResponseProfile.id);
    assert.equal(output.plannerApplyOutcome, 'applied');
});

test('PlannerResultApplier auto-adds reverse image context-step request when attachments are present', () => {
    const applier = createApplier();
    const output = applier({
        normalizedRequest: createChatRequest({
            attachments: [
                {
                    kind: 'image',
                    url: 'https://example.com/cat.png',
                    contentType: 'image/png',
                },
            ],
            sessionId: 'discord-session-a',
            surfaceContext: { userId: 'discord-user-a' },
        }),
        plannerStepResult: createPlannerStepResult({
            plan: {
                ...createPlannerStepResult().plan,
                generation: {
                    reasoningEffort: 'low',
                    verbosity: 'low',
                },
            },
            diagnostics: {
                rawToolIntentPresent: false,
                normalizedToolIntentPresent: false,
                toolIntentRejected: false,
                toolIntentRejectionReasons: [],
            },
        }),
        clarificationContinuation: { kind: 'none' },
        resolvedExecutionPolicy: resolveExecutionContract({
            presetId: 'quality-grounded',
        }).policyContract,
    });

    const integrationNames =
        output.contextStepRequests?.map((request) => request.integrationName) ??
        [];
    assert.ok(integrationNames.includes('file_scan'));
    assert.ok(integrationNames.includes('reverse_image_search'));
    const fileScanRequest = output.contextStepRequests?.find(
        (request) => request.integrationName === 'file_scan'
    );
    assert.equal(fileScanRequest?.input?.surface, 'discord');
    assert.deepEqual(fileScanRequest?.input?.imageContextScope, {
        surface: 'discord',
        sessionId: 'discord-session-a',
        userId: 'discord-user-a',
    });
});

test('PlannerResultApplier honors explicit reverse image disable from planner intent', () => {
    const applier = createApplier();
    const output = applier({
        normalizedRequest: createChatRequest({
            attachments: [
                {
                    kind: 'image',
                    url: 'https://example.com/cat.png',
                    contentType: 'image/png',
                },
            ],
        }),
        plannerStepResult: createPlannerStepResult({
            plan: {
                ...createPlannerStepResult().plan,
                generation: {
                    reasoningEffort: 'low',
                    verbosity: 'low',
                    toolIntent: {
                        toolName: 'reverse_image_search',
                        requested: false,
                    },
                },
            },
            diagnostics: {
                rawToolIntentPresent: true,
                rawToolIntentName: 'reverse_image_search',
                normalizedToolIntentPresent: true,
                normalizedToolIntentName: 'reverse_image_search',
                toolIntentRejected: false,
                toolIntentRejectionReasons: [],
            },
        }),
        clarificationContinuation: { kind: 'none' },
        resolvedExecutionPolicy: resolveExecutionContract({
            presetId: 'quality-grounded',
        }).policyContract,
    });

    const integrationNames =
        output.contextStepRequests?.map((request) => request.integrationName) ??
        [];
    assert.ok(integrationNames.includes('file_scan'));
    assert.equal(integrationNames.includes('reverse_image_search'), false);
});
