/**
 * @description: Verifies bounded Discord text attachment reads at the reader seam.
 * @footnote-scope: test
 * @footnote-module: DiscordTextAttachmentReaderTests
 * @footnote-risk: medium - Regressions could trigger unauthorized or unbounded remote reads.
 * @footnote-ethics: medium - Attachment data is private user input and must stay within explicit authority and resource limits.
 */
import assert from 'node:assert/strict';
import { ReadableStream } from 'node:stream/web';
import test from 'node:test';
import { readDiscordTextAttachments } from '../src/services/contextIntegrations/fileScanning/discordTextAttachmentReader.js';

const limits = {
    maxFiles: 5,
    maxFileBytes: 64 * 1024,
    maxTotalBytes: 128 * 1024,
    timeoutMs: 8_000,
};

test('reader does not fetch a supported attachment without runtime authorization', async () => {
    let fetchCount = 0;
    const results = await readDiscordTextAttachments(
        [
            {
                index: 1,
                url: 'https://cdn.discordapp.com/attachments/1/2/sample.txt',
                contentType: 'text/plain',
            },
        ],
        {
            limits,
            authorization: undefined,
            fetcher: async () => {
                fetchCount += 1;
                return new Response('synthetic fixture');
            },
        }
    );

    assert.equal(fetchCount, 0);
    assert.deepEqual(results, [
        { index: 1, status: 'failed', reason: 'download_failed' },
    ]);
});

test('reader applies one shared combined byte budget during concurrent streams', async () => {
    let fetchCount = 0;
    let cancelledStreams = 0;
    const fetcher: typeof fetch = async () => {
        fetchCount += 1;
        let cancelled = false;
        const body = new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(Buffer.from('123456'));
                setTimeout(() => {
                    if (!cancelled) controller.close();
                }, 30);
            },
            cancel() {
                cancelled = true;
                cancelledStreams += 1;
            },
        });
        return new Response(
            body as unknown as ConstructorParameters<typeof Response>[0]
        );
    };
    const results = await readDiscordTextAttachments(
        [
            {
                index: 1,
                url: 'https://cdn.discordapp.com/attachments/1/2/first.txt',
                contentType: 'text/plain',
            },
            {
                index: 2,
                url: 'https://cdn.discordapp.com/attachments/1/3/second.txt',
                contentType: 'text/plain',
            },
        ],
        {
            authorization: 'trusted-service',
            fetcher,
            limits: { ...limits, maxFileBytes: 10, maxTotalBytes: 8 },
        }
    );

    assert.equal(fetchCount, 2);
    assert.equal(cancelledStreams, 1);
    assert.equal(
        results.filter((result) => result.status === 'read').length,
        1
    );
    assert.equal(
        results.filter(
            (result) =>
                result.status === 'rejected' &&
                result.reason === 'combined_limit'
        ).length,
        1
    );
    assert.equal(
        results.find((result) => result.status === 'read')?.byteLength,
        6
    );
});

test('reader aborts an in-flight fetch when the workflow signal is cancelled', async () => {
    const workflowController = new AbortController();
    let fetchSignal: AbortSignal | undefined;
    const fetcher: typeof fetch = async (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
            fetchSignal = init?.signal ?? undefined;
            fetchSignal?.addEventListener(
                'abort',
                () => reject(fetchSignal?.reason),
                { once: true }
            );
        });
    const reading = readDiscordTextAttachments(
        [
            {
                index: 1,
                url: 'https://cdn.discordapp.com/attachments/1/2/cancel.txt',
                contentType: 'text/plain',
            },
        ],
        {
            authorization: 'trusted-service',
            fetcher,
            limits: { ...limits, timeoutMs: 40 },
            signal: workflowController.signal,
        }
    );

    workflowController.abort();
    const abortedBeforeReaderDeadline = fetchSignal?.aborted === true;
    const results = await reading;

    assert.equal(abortedBeforeReaderDeadline, true);
    assert.deepEqual(results, [
        { index: 1, status: 'failed', reason: 'download_failed' },
    ]);
});

test('reader retains its configured deadline when the workflow does not cancel', async () => {
    let fetchSignal: AbortSignal | undefined;
    const fetcher: typeof fetch = async (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
            fetchSignal = init?.signal ?? undefined;
            fetchSignal?.addEventListener(
                'abort',
                () => reject(fetchSignal?.reason),
                { once: true }
            );
        });
    const results = await readDiscordTextAttachments(
        [
            {
                index: 1,
                url: 'https://cdn.discordapp.com/attachments/1/2/deadline.txt',
                contentType: 'text/plain',
            },
        ],
        {
            authorization: 'trusted-service',
            fetcher,
            limits: { ...limits, timeoutMs: 20 },
        }
    );

    assert.equal(fetchSignal?.aborted, true);
    assert.deepEqual(results, [
        { index: 1, status: 'failed', reason: 'download_failed' },
    ]);
});
