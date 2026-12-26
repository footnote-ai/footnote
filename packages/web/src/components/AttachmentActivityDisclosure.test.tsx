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
import AttachmentActivityDisclosure, {
    getGenerationProviders,
} from './AttachmentActivityDisclosure';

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
            generationProviders={getGenerationProviders({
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
        'provider-a, provider-b',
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

    assert.match(
        markup,
        /Generation providers recorded for this response:<\/strong> Unknown \(not recorded\)/u
    );
});

test('shows an explicit unavailable state when trace projection omits activity', () => {
    const markup = renderToStaticMarkup(
        <AttachmentActivityDisclosure unavailable />
    );

    assert.match(markup, /Attachment activity is unavailable in this trace/u);
    assert.match(markup, /role="status"/u);
});
