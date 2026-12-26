/**
 * @description: Verifies Discord provenance details render markdown sections with execution table and trace link.
 * @footnote-scope: test
 * @footnote-module: ProvenanceButtonDetailsTests
 * @footnote-risk: low - Test-only coverage for details rendering and fail-open behavior.
 * @footnote-ethics: medium - Clear details presentation supports transparency while preserving inspectability.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import type { ButtonInteraction } from 'discord.js';

import { botApi } from '../src/api/botApi.js';
import { handleProvenanceButtonInteraction } from '../src/interactions/button/provenanceButtons.js';

type TestInteraction = {
    customId: string;
    deferReply: (payload: unknown) => Promise<void>;
    editReply: (payload: unknown) => Promise<void>;
};

function createDetailsInteraction(
    responseId: string,
    editReplyPayloads: unknown[],
    deferReplyPayloads: unknown[]
): TestInteraction {
    return {
        customId: `details:${responseId}`,
        deferReply: async (payload: unknown) => {
            deferReplyPayloads.push(payload);
        },
        editReply: async (payload: unknown) => {
            editReplyPayloads.push(payload);
        },
    };
}

function createActionInteraction(
    action: 'sources' | 'controls' | 'trace',
    responseId: string,
    editReplyPayloads: unknown[],
    deferReplyPayloads: unknown[]
): TestInteraction {
    return {
        customId: `${action}:${responseId}`,
        deferReply: async (payload: unknown) => {
            deferReplyPayloads.push(payload);
        },
        editReply: async (payload: unknown) => {
            editReplyPayloads.push(payload);
        },
    };
}

const actionMetadata = {
    responseId: 'resp_split_actions',
    provenance: 'Retrieved' as const,
    safetyTier: 'Low' as const,
    tradeoffCount: 1,
    chainHash: 'hash_split_actions',
    licenseContext: 'MIT',
    modelVersion: 'gpt-5-mini',
    staleAfter: new Date(Date.now() + 60000).toISOString(),
    citations: [
        {
            title: 'Primary source',
            url: 'https://example.com/source',
            snippet: 'Evidence',
        },
    ],
    trace_target: {
        tightness: 4,
        rationale: 4,
        attribution: 4,
        caution: 3,
        extent: 4,
    },
    trace_final: {
        tightness: 4,
        rationale: 4,
        attribution: 4,
        caution: 3,
        extent: 4,
    },
    displayIntegrity: { status: 'complete' as const, unavailableFields: [] },
};

test('split provenance buttons create drawer-equivalent ephemeral messages', async () => {
    const originalGetTrace = botApi.getTrace;
    let getTraceCalls = 0;
    botApi.getTrace = (async () => {
        getTraceCalls += 1;
        return { status: 200, data: actionMetadata };
    }) as typeof botApi.getTrace;

    try {
        const renderAction = async (
            action: 'sources' | 'controls' | 'trace'
        ): Promise<string> => {
            const deferReplyPayloads: unknown[] = [];
            const editReplyPayloads: unknown[] = [];
            await handleProvenanceButtonInteraction(
                createActionInteraction(
                    action,
                    actionMetadata.responseId,
                    editReplyPayloads,
                    deferReplyPayloads
                ) as unknown as ButtonInteraction
            );
            assert.equal(deferReplyPayloads.length, 1);
            assert.equal(editReplyPayloads.length, 1);
            return String(
                (editReplyPayloads[0] as { content?: string }).content
            );
        };

        const sources = await renderAction('sources');
        assert.match(sources, /^\*\*Sources\*\*/);
        assert.match(sources, /Sources available: `1`/);
        assert.match(sources, /This trace includes 1 source you can inspect/);
        assert.match(
            sources,
            /\[Primary source\]\(https:\/\/example\.com\/source\)/
        );
        assert.doesNotMatch(sources, /\*\*TRACE\*\*/);

        const trace = await renderAction('trace');
        assert.match(trace, /\*\*Summary\*\*/);
        assert.match(trace, /\*\*TRACE\*\*/);
        assert.match(trace, /\*\*Execution\*\*/);
        assert.match(trace, /\*\*Trace Viewer\*\*/);
        assert.doesNotMatch(trace, /\*\*Sources\*\*/);

        const controls = await renderAction('controls');
        assert.equal(
            controls,
            '**Controls**\n- Controls are not yet available in Discord.'
        );
        assert.equal(getTraceCalls, 2);
    } finally {
        botApi.getTrace = originalGetTrace;
    }
});

test('Discord attachment citations render as source text without links', async () => {
    const originalGetTrace = botApi.getTrace;
    const editReplyPayloads: unknown[] = [];
    const deferReplyPayloads: unknown[] = [];
    botApi.getTrace = (async () => ({
        status: 200,
        data: {
            ...actionMetadata,
            citations: [
                {
                    title: 'Discord attachment 1 (text)',
                    url: 'urn:footnote:attachment:discord:1',
                },
            ],
        },
    })) as typeof botApi.getTrace;

    try {
        await handleProvenanceButtonInteraction(
            createActionInteraction(
                'sources',
                actionMetadata.responseId,
                editReplyPayloads,
                deferReplyPayloads
            ) as unknown as ButtonInteraction
        );
    } finally {
        botApi.getTrace = originalGetTrace;
    }

    const sources = String(
        (editReplyPayloads[0] as { content?: string } | undefined)?.content
    );
    assert.match(sources, /1\. Discord attachment 1 \(text\)/u);
    assert.doesNotMatch(sources, /\[Discord attachment/u);
    assert.doesNotMatch(sources, /urn:footnote:|https?:/u);
});

test('details action renders markdown sections with execution table and trace viewer link', async () => {
    const originalGetTrace = botApi.getTrace;
    const deferReplyPayloads: unknown[] = [];
    const editReplyPayloads: unknown[] = [];
    botApi.getTrace = (async () => ({
        status: 200,
        data: {
            responseId: 'resp_details_sections',
            provenance: 'Retrieved',
            safetyTier: 'Low',
            evaluator: {
                authorityLevel: 'influence',
                mode: 'observe_only',
                provenance: 'Inferred',
                safetyDecision: {
                    action: 'block',
                    safetyTier: 'High',
                    ruleId: 'safety.weaponization_request.v1',
                    reasonCode: 'weaponization_request',
                    reason: 'Deterministic weaponization-request rule matched.',
                },
            },
            tradeoffCount: 2,
            chainHash: 'hash_123',
            licenseContext: 'MIT',
            modelVersion: 'gpt-5-mini',
            staleAfter: new Date(Date.now() + 60000).toISOString(),
            totalDurationMs: 321,
            evidenceScore: 4,
            freshnessScore: 3,
            trace_target: {
                tightness: 4,
                rationale: 4,
                attribution: 5,
                caution: 3,
                extent: 4,
            },
            trace_final: {
                tightness: 4,
                rationale: 4,
                attribution: 3,
                caution: 3,
                extent: 4,
            },
            trace_final_reason_code: 'runtime_posture_adjustment',
            displayIntegrity: { status: 'complete', unavailableFields: [] },
            citations: [
                {
                    title: 'Primary source ] title',
                    url: 'https://example.com/source?q=a)',
                    snippet: 'Evidence',
                },
            ],
            githubContext: {
                repository: 'footnote-ai/footnote',
                requestedSections: ['issues', 'pulls'],
                status: 'partial',
                fetchTimestamp: new Date().toISOString(),
                maxRecordsPerSection: 5,
                returnedCounts: { pulls: 1 },
                failedSections: ['issues'],
                reasonCodes: ['unauthorized'],
            },
            presentation: {
                step: 'presentation',
                flow: 'legacy_finalizer_audit',
                outcome: 'finalized_with_audit_unavailable',
                attempted: true,
                reasonCode: 'audit_unavailable',
                personaId: 'myuri',
                auditOutcome: 'not_attempted',
                draftAttemptCount: 1,
                finalizerAttemptCount: 1,
                auditAttemptCount: 0,
                expressionStrength: 'balanced',
                expressionSource: 'persona_default',
            },
            workflowMode: {
                modeId: 'balanced',
                selectedBy: 'requested_mode',
                selectionReason: 'User requested balanced workflow mode.',
                initial_mode: 'balanced',
                behavior: {
                    executionContractPresetId: 'balanced',
                    workflowProfileClass: 'reviewed',
                    workflowProfileId: 'reviewed',
                    workflowExecution: 'policy_gated',
                    reviewPass: 'excluded',
                    reviseStep: 'allowed',
                    evidencePosture: 'balanced',
                    maxWorkflowSteps: 6,
                    maxDeliberationCalls: 2,
                },
            },
            execution: [
                {
                    kind: 'planner',
                    status: 'failed',
                    purpose: 'chat_orchestrator_action_selection',
                    contractType: 'fallback',
                    applyOutcome: 'not_applied',
                    mattered: false,
                    matteredControlIds: [],
                    reasonCode: 'planner_runtime_error',
                },
                {
                    kind: 'generation',
                    status: 'executed',
                    model: 'gpt-5-mini',
                    durationMs: 25,
                },
                {
                    kind: 'generation',
                    status: 'executed',
                    model: 'gpt-5-mini',
                    durationMs: 140,
                },
                {
                    kind: 'evaluator',
                    status: 'executed',
                    evaluator: {
                        authorityLevel: 'influence',
                        mode: 'observe_only',
                        provenance: 'Inferred',
                        safetyDecision: {
                            action: 'block',
                            safetyTier: 'High',
                            ruleId: 'safety.weaponization_request.v1',
                            reasonCode: 'weaponization_request',
                            reason: 'Deterministic weaponization-request rule matched.',
                        },
                    },
                    durationMs: 11,
                },
            ],
            steerabilityControls: {
                version: 'v1',
                controls: [
                    {
                        controlId: 'evidence_strictness',
                        value: 'grounded',
                        source: 'execution_contract',
                        rationale: 'Preserved source boundaries.',
                        mattered: true,
                        impactedTargets: ['execution_contract_selection'],
                    },
                ],
            },
        },
    })) as typeof botApi.getTrace;

    try {
        const handled = await handleProvenanceButtonInteraction(
            createDetailsInteraction(
                'resp_details_sections',
                editReplyPayloads,
                deferReplyPayloads
            ) as unknown as ButtonInteraction
        );

        assert.equal(handled, true);
        assert.equal(deferReplyPayloads.length, 1);
        assert.equal(editReplyPayloads.length, 1);

        const content = String(
            (editReplyPayloads[0] as { content?: string }).content
        );
        assert.match(content, /\*\*Summary\*\*/);
        assert.match(content, /\*\*TRACE\*\*/);
        assert.match(content, /\*\*Sources\*\*/);
        assert.match(content, /\*\*Execution\*\*/);
        assert.match(content, /\*\*Trace Viewer\*\*/);
        assert.match(content, /Open full trace/);
        assert.match(content, /\/traces\/resp_details_sections/);
        assert.match(content, /Review fallback/);
        assert.match(content, /Planner fallback/);
        assert.match(
            content,
            /Audit did not return a usable result; the finalized answer was kept/
        );
        assert.doesNotMatch(content, /candidate_.*Final answer/u);
        assert.match(content, /Sources available/);
        assert.match(content, /GitHub: partial; 1 pull request retrieved/);
        assert.match(content, /Target Attribution: `5`/);
        assert.match(content, /Final Attribution: `3`/);
        assert.match(content, /Final Reason: `runtime_posture_adjustment`/);
        assert.match(content, /weaponization_request/);
        assert.match(content, /High\/Inferred\/block/);
        assert.match(content, /Evaluator: `block` \/ authority `influence`/);
        assert.match(
            content,
            /Recorded Controls: `evidence_strictness=grounded/
        );
        assert.match(content, /```text/);
        assert.match(
            content,
            /\[Primary source \\] title\]\(https:\/\/example\.com\/source\?q=a\\\)\)/
        );
        assert.doesNotMatch(content, /\*\*Raw JSON \(debug\)\*\*/);
    } finally {
        botApi.getTrace = originalGetTrace;
    }
});

test('details action truncates oversized payloads while preserving section readability', async () => {
    const originalGetTrace = botApi.getTrace;
    const deferReplyPayloads: unknown[] = [];
    const editReplyPayloads: unknown[] = [];

    botApi.getTrace = (async () => ({
        status: 200,
        data: {
            responseId: 'resp_details_long',
            provenance: 'Inferred',
            safetyTier: 'Medium',
            tradeoffCount: 9,
            chainHash: 'hash_long',
            licenseContext: 'MIT',
            modelVersion: 'gpt-5-mini',
            staleAfter: new Date(Date.now() + 60000).toISOString(),
            citations: Array.from({ length: 30 }, (_, index) => ({
                title: `Long citation ${index} ${'x'.repeat(220)}`,
                url: `https://example.com/${index}?q=${'y'.repeat(220)}`,
                snippet: 'z'.repeat(500),
            })),
            execution: Array.from({ length: 25 }, (_, index) => ({
                kind: 'tool',
                status:
                    index % 3 === 0
                        ? 'failed'
                        : index % 3 === 1
                          ? 'skipped'
                          : 'executed',
                toolName: 'web_search',
                reasonCode:
                    index % 3 === 0 ? 'tool_execution_error' : 'tool_not_used',
                durationMs: 100 + index,
            })),
            trace_target: {
                tightness: 4,
                rationale: 4,
                attribution: 4,
                caution: 3,
                extent: 4,
            },
            trace_final: {
                tightness: 4,
                rationale: 4,
                attribution: 4,
                caution: 2,
                extent: 4,
            },
            trace_final_reason_code: 'runtime_posture_adjustment',
            displayIntegrity: { status: 'complete', unavailableFields: [] },
        },
    })) as typeof botApi.getTrace;

    try {
        const handled = await handleProvenanceButtonInteraction(
            createDetailsInteraction(
                'resp_details_long',
                editReplyPayloads,
                deferReplyPayloads
            ) as unknown as ButtonInteraction
        );
        assert.equal(handled, true);
        assert.equal(editReplyPayloads.length, 1);

        const content = String(
            (editReplyPayloads[0] as { content?: string }).content
        );
        assert.ok(content.length <= 2000);
        assert.match(content, /\*\*Summary\*\*/);
        assert.match(content, /\*\*TRACE\*\*/);
        assert.match(content, /\*\*Sources\*\*/);
        assert.match(content, /\*\*Execution\*\*/);
        assert.match(content, /\.\.\. \(truncated\)/);
    } finally {
        botApi.getTrace = originalGetTrace;
    }
});

test('details action stays fail-open with fallback sections when trace metadata fetch fails', async () => {
    const originalGetTrace = botApi.getTrace;
    const deferReplyPayloads: unknown[] = [];
    const editReplyPayloads: unknown[] = [];

    botApi.getTrace = (async () => {
        throw new Error('trace down');
    }) as typeof botApi.getTrace;

    try {
        const handled = await handleProvenanceButtonInteraction(
            createDetailsInteraction(
                'resp_unavailable',
                editReplyPayloads,
                deferReplyPayloads
            ) as unknown as ButtonInteraction
        );

        assert.equal(handled, true);
        assert.equal(editReplyPayloads.length, 1);

        const content = String(
            (editReplyPayloads[0] as { content?: string }).content
        );
        assert.match(content, /\*\*Summary\*\*/);
        assert.match(content, /\*\*TRACE\*\*/);
        assert.match(content, /\*\*Sources\*\*/);
        assert.match(content, /\*\*Execution\*\*/);
        assert.match(content, /metadata_unavailable/);
    } finally {
        botApi.getTrace = originalGetTrace;
    }
});

test('details action shows explicit missing grounding evidence state when metadata records it', async () => {
    const originalGetTrace = botApi.getTrace;
    const deferReplyPayloads: unknown[] = [];
    const editReplyPayloads: unknown[] = [];

    botApi.getTrace = (async () => ({
        status: 200,
        data: {
            responseId: 'resp_grounding_missing',
            provenance: 'Retrieved',
            safetyTier: 'Low',
            tradeoffCount: 1,
            chainHash: 'hash_missing',
            licenseContext: 'MIT',
            modelVersion: 'gpt-5-mini',
            staleAfter: new Date(Date.now() + 60000).toISOString(),
            citations: [],
            provenanceAssessment: {
                methodId: 'deterministic_multi_signal_v1',
                methodLabel:
                    'Deterministic multi-signal provenance classification (backend)',
                signals: {
                    citationsPresent: false,
                    retrievalRequested: true,
                    retrievalUsed: true,
                    retrievalToolExecuted: true,
                    workflowEvidence: false,
                    trustGraphEvidenceAvailable: false,
                    trustGraphEvidenceUsed: false,
                    assistantDeclaredSpeculative: false,
                },
                conflicts: ['retrieval_used_without_citations'],
                limitations: [
                    'Retrieval ran, but no citations were retained after normalization.',
                ],
            },
            trace_target: {},
            trace_final: {},
            displayIntegrity: { status: 'complete', unavailableFields: [] },
        },
    })) as typeof botApi.getTrace;

    try {
        const handled = await handleProvenanceButtonInteraction(
            createDetailsInteraction(
                'resp_grounding_missing',
                editReplyPayloads,
                deferReplyPayloads
            ) as unknown as ButtonInteraction
        );

        assert.equal(handled, true);
        const content = String(
            (editReplyPayloads[0] as { content?: string }).content
        );
        assert.match(content, /No sources available/);
        assert.match(
            content,
            /Footnote tried to use retrieval, but no citations were kept for this response\./
        );
    } finally {
        botApi.getTrace = originalGetTrace;
    }
});
