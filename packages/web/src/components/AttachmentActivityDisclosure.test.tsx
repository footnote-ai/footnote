/**
 * @description: Verifies the public attachment activity disclosure renders bounded facts accurately.
 * @footnote-scope: test
 * @footnote-module: AttachmentActivityDisclosureTests
 * @footnote-risk: low - Static markup tests cover presentation of synthetic metadata only.
 * @footnote-ethics: high - Prevents the disclosure from implying model reliance or hiding unknown states.
 */

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import type { WorkflowRecord } from '@footnote/contracts/policy';
import AttachmentActivityDisclosure, {
    getGenerationProviderDisclosure,
} from './AttachmentActivityDisclosure';

const workflowWithProviderAttempt = {
    workflowId: 'workflow-1',
    workflowName: 'Attachment disclosure test',
    status: 'completed',
    terminationReason: 'goal_satisfied',
    stepCount: 2,
    maxSteps: 2,
    steps: [
        {
            stepId: 'plan-1',
            attempt: 1,
            stepKind: 'plan',
            startedAt: '2026-12-26T00:00:00.000Z',
            finishedAt: '2026-12-26T00:00:00.500Z',
            durationMs: 500,
            outcome: { status: 'executed', summary: 'Planned.' },
            attempts: [
                {
                    attempt: 1,
                    status: 'succeeded',
                    startedAt: '2026-12-26T00:00:00.000Z',
                    finishedAt: '2026-12-26T00:00:00.500Z',
                    durationMs: 500,
                    requestedProvider: 'planner-provider',
                    actualProvider: 'planner-provider',
                },
            ],
        },
        {
            stepId: 'generate-1',
            attempt: 1,
            stepKind: 'generate',
            startedAt: '2026-12-26T00:00:00.000Z',
            finishedAt: '2026-12-26T00:00:01.000Z',
            durationMs: 1000,
            outcome: { status: 'executed', summary: 'Generated.' },
            attempts: [
                {
                    attempt: 1,
                    status: 'succeeded',
                    startedAt: '2026-12-26T00:00:00.000Z',
                    finishedAt: '2026-12-26T00:00:01.000Z',
                    durationMs: 1000,
                    requestedProvider: 'requested-provider',
                    actualProvider: 'observed-provider',
                },
            ],
        },
    ],
} satisfies WorkflowRecord;

test('chat places attachment activity beside the completed answer', async () => {
    const chatSource = await readFile(
        path.join(
            process.cwd(),
            'packages',
            'web',
            'src',
            'components',
            'Chat.tsx'
        ),
        'utf8'
    );

    assert.match(
        chatSource,
        /<MarkdownResponse[\s\S]{0,400}<\/article>\s*<AttachmentActivityDisclosure[\s\S]{0,400}<CanonicalResponseFootnote/u
    );
});

test('renders per-attachment outcomes, normalized facts, and model-input dispositions', () => {
    const markup = renderToStaticMarkup(
        <AttachmentActivityDisclosure
            activity={[
                {
                    slot: 1,
                    mediaType: 'text/plain',
                    byteLength: 2400,
                    outcome: 'text_read',
                    modelInputDisposition: 'included',
                },
                {
                    slot: 2,
                    mediaType: 'text/markdown',
                    outcome: 'text_read',
                    modelInputDisposition: 'omitted',
                },
                {
                    slot: 3,
                    mediaType: 'text/plain',
                    outcome: 'text_read',
                    modelInputDisposition: 'truncated',
                },
                {
                    slot: 4,
                    mediaType: 'image/png',
                    outcome: 'image_described',
                    modelInputDisposition: 'not_applicable',
                },
                {
                    slot: 5,
                    mediaType: 'image/png',
                    byteLength: 512,
                    outcome: 'processing_failed',
                    reason: 'timeout',
                },
                {
                    slot: 6,
                    outcome: 'not_processed',
                    reason: 'workflow_suppressed',
                },
                {
                    slot: 7,
                    mediaType: 'application/zip',
                    byteLength: 180,
                    outcome: 'not_read',
                    reason: 'unsupported_format',
                },
                { slot: 8, outcome: 'text_read' },
                {
                    slot: 9,
                    mediaType: 'application/octet-stream',
                    byteLength: 1073741825,
                    outcome: 'not_read',
                    reason: 'per_file_limit',
                },
                {
                    slot: 10,
                    mediaType: 'text/plain',
                    byteLength: 320,
                    outcome: 'not_processed',
                    reason: 'combined_limit',
                },
            ]}
            generationProviders={getGenerationProviderDisclosure({
                execution: [
                    {
                        kind: 'generation',
                        status: 'executed',
                        provider: 'provider-a',
                    },
                    {
                        kind: 'generation',
                        status: 'executed',
                        provider: 'provider-a',
                        upstreamAttribution: {
                            inferenceProvider: 'provider-b',
                        },
                    },
                ],
                workflow: workflowWithProviderAttempt,
            })}
        />
    );

    for (const visibleFact of [
        'Attachment activity',
        'Attachment 1: Text read',
        'Attachment 4: Image described',
        'Attachment 5: Processing failed',
        'Attachment 6: Not processed',
        'Attachment 7: Not read',
        'Attachment 9: Not read',
        'Attachment 10: Not processed',
        'text/plain',
        'image/png',
        'application/zip',
        'application/octet-stream',
        '2,400 bytes',
        '512 bytes',
        '180 bytes',
        '320 bytes',
        '1,073,741,825 bytes',
        'Text included in model input',
        'Text truncated in model input',
        'Text omitted from model input',
        'Not applicable',
        'Unknown',
        'Requested: requested-provider',
        'Observed: provider-b',
        'does not establish what the model read or relied on',
        'does not identify which attachments, if any, were sent to a provider',
    ]) {
        assert.ok(markup.includes(visibleFact), `expected ${visibleFact}`);
    }
    assert.doesNotMatch(markup, /<a\b|href=/u);
    assert.doesNotMatch(
        markup.slice(markup.indexOf('Attachment 7:')),
        /Text (?:included|truncated|omitted) in model input/u
    );
});

test('labels unavailable provider metadata as unknown', () => {
    const markup = renderToStaticMarkup(
        <AttachmentActivityDisclosure
            activity={[{ slot: 1, outcome: 'not_read' }]}
        />
    );

    assert.match(markup, /Requested: Unknown \(not recorded\)/u);
    assert.match(markup, /Observed: Unknown \(not recorded\)/u);
});

test('uses request-side workflow providers and excludes planner providers', () => {
    assert.deepEqual(
        getGenerationProviderDisclosure({
            workflow: workflowWithProviderAttempt,
        }),
        {
            requested: ['requested-provider'],
            observed: ['observed-provider'],
        }
    );
    assert.deepEqual(
        getGenerationProviderDisclosure({
            execution: [],
            workflow: workflowWithProviderAttempt,
        }),
        { requested: ['requested-provider'], observed: [] }
    );
    assert.deepEqual(
        getGenerationProviderDisclosure({
            execution: [
                {
                    kind: 'generation',
                    status: 'executed',
                    provider: 'effective-provider',
                    upstreamAttribution: {
                        inferenceProvider: 'observed-provider',
                    },
                },
            ],
            workflow: workflowWithProviderAttempt,
        }),
        {
            requested: ['requested-provider'],
            observed: ['observed-provider'],
        }
    );

    const markup = renderToStaticMarkup(
        <AttachmentActivityDisclosure
            activity={[{ slot: 1, outcome: 'text_read' }]}
            generationProviders={getGenerationProviderDisclosure({
                workflow: workflowWithProviderAttempt,
            })}
        />
    );
    assert.match(markup, /Requested: requested-provider/u);
    assert.match(markup, /Observed: observed-provider/u);
});

test('shows an explicit unavailable state when trace projection omits activity', () => {
    const markup = renderToStaticMarkup(
        <AttachmentActivityDisclosure unavailable />
    );

    assert.match(markup, /Attachment activity is unavailable in this trace/u);
    assert.match(markup, /role="status"/u);
});
