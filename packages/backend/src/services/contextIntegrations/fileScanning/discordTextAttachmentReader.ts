/**
 * @description: Reads bounded plain-text attachment data from Discord's CDN for the file-scan context integration.
 * Returns per-attachment outcomes so the caller can preserve provenance and report inputs it could not read.
 * @footnote-scope: utility
 * @footnote-module: DiscordTextAttachmentReader
 * @footnote-risk: medium - Remote reads are limited to Discord CDN hosts with strict count, time, and byte bounds.
 * @footnote-ethics: medium - Attachment content is untrusted user data and must remain advisory context.
 */
import { TextDecoder } from 'node:util';

export type DiscordTextAttachmentInput = {
    index: number;
    url: string;
    contentType?: string;
};

export type DiscordTextAttachmentFailure =
    | 'unsupported_video'
    | 'unsupported_format'
    | 'too_large'
    | 'too_many'
    | 'combined_limit'
    | 'invalid_url'
    | 'download_failed'
    | 'invalid_text';

export type DiscordTextAttachmentResult =
    | { index: number; status: 'read'; text: string; byteLength: number }
    | {
          index: number;
          status: 'unsupported' | 'rejected' | 'failed';
          reason: DiscordTextAttachmentFailure;
      };

export type DiscordTextAttachmentReadLimits = Readonly<{
    maxFiles: number;
    maxFileBytes: number;
    maxTotalBytes: number;
    timeoutMs: number;
}>;

/** Runtime-only capability supplied after trusted Discord service authentication. */
export type DiscordTextAttachmentReadAuthorization = 'trusted-service';

const SUPPORTED_TEXT_EXTENSIONS = new Set([
    '.txt',
    '.md',
    '.markdown',
    '.csv',
    '.tsv',
    '.json',
    '.jsonl',
    '.ndjson',
    '.yaml',
    '.yml',
    '.toml',
    '.ini',
    '.conf',
    '.log',
    '.xml',
]);

const SUPPORTED_TEXT_CONTENT_TYPES = new Set([
    'text/plain',
    'text/markdown',
    'text/csv',
    'text/tab-separated-values',
    'text/yaml',
    'application/yaml',
    'application/x-yaml',
    'application/json',
    'application/x-ndjson',
    'application/xml',
    'text/xml',
]);

const VIDEO_EXTENSIONS = new Set([
    '.avi',
    '.m4v',
    '.mkv',
    '.mov',
    '.mp4',
    '.mpeg',
    '.mpg',
    '.webm',
    '.wmv',
]);

const getBaseContentType = (contentType: string | undefined): string =>
    contentType?.split(';', 1)[0]?.trim().toLowerCase() ?? '';

const getExtensionFromUrl = (rawUrl: string): string => {
    try {
        const path = new URL(rawUrl).pathname;
        const rawName = path.slice(path.lastIndexOf('/') + 1);
        const name = decodeURIComponent(rawName).toLowerCase();
        const lastDot = name.lastIndexOf('.');
        return lastDot >= 0 ? name.slice(lastDot) : '';
    } catch {
        return '';
    }
};

const isVideoAttachment = (attachment: DiscordTextAttachmentInput): boolean => {
    const contentType = getBaseContentType(attachment.contentType);
    return (
        contentType.startsWith('video/') ||
        VIDEO_EXTENSIONS.has(getExtensionFromUrl(attachment.url))
    );
};

const isSupportedTextAttachment = (
    attachment: DiscordTextAttachmentInput
): boolean => {
    const contentType = getBaseContentType(attachment.contentType);
    return (
        SUPPORTED_TEXT_EXTENSIONS.has(getExtensionFromUrl(attachment.url)) ||
        SUPPORTED_TEXT_CONTENT_TYPES.has(contentType)
    );
};

const isDiscordCdnUrl = (rawUrl: string): URL | null => {
    try {
        const url = new URL(rawUrl);
        return url.protocol === 'https:' &&
            ['cdn.discordapp.com', 'media.discordapp.net'].includes(
                url.hostname
            ) &&
            url.username.length === 0 &&
            url.password.length === 0 &&
            url.port.length === 0
            ? url
            : null;
    } catch {
        return null;
    }
};

const cancelResponseBody = async (response: Response): Promise<void> => {
    try {
        await response.body?.cancel();
    } catch {
        // Preserve the original rejection when the transport has already closed.
    }
};

type AggregateByteBudget = {
    maximumBytes: number;
    usedBytes: number;
};

class CombinedLimitError extends Error {
    constructor() {
        super('Attachment responses exceeded the combined read limit.');
    }
}

const tryConsumeAggregateBytes = (
    budget: AggregateByteBudget,
    byteLength: number
): boolean => {
    if (budget.usedBytes + byteLength > budget.maximumBytes) return false;
    budget.usedBytes += byteLength;
    return true;
};

const createReadAbortContext = (
    callerSignal: AbortSignal | undefined,
    timeoutMs: number
): { signal: AbortSignal; cleanup: () => void } => {
    const controller = new AbortController();
    const abortFromCaller = (): void => {
        controller.abort(callerSignal?.reason);
    };
    if (callerSignal?.aborted) {
        abortFromCaller();
    } else {
        callerSignal?.addEventListener('abort', abortFromCaller, {
            once: true,
        });
    }
    const timeout = setTimeout(() => controller.abort(), timeoutMs);

    return {
        signal: controller.signal,
        cleanup: () => {
            clearTimeout(timeout);
            callerSignal?.removeEventListener('abort', abortFromCaller);
        },
    };
};

const readBoundedResponse = async (
    response: Response,
    maxBytes: number,
    aggregateBudget: AggregateByteBudget
): Promise<Buffer> => {
    const contentLength = Number(response.headers.get('content-length'));
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
        await cancelResponseBody(response);
        throw new RangeError('Attachment response exceeded the read limit.');
    }

    if (!response.body) {
        const bytes = Buffer.from(await response.arrayBuffer());
        if (bytes.byteLength > maxBytes) {
            throw new RangeError(
                'Attachment response exceeded the read limit.'
            );
        }
        if (!tryConsumeAggregateBytes(aggregateBudget, bytes.byteLength)) {
            throw new CombinedLimitError();
        }
        return bytes;
    }

    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let byteLength = 0;
    try {
        while (true) {
            const next = await reader.read();
            if (next.done) break;
            if (byteLength + next.value.byteLength > maxBytes) {
                try {
                    await reader.cancel();
                } catch {
                    // Preserve the bounded-read outcome if transport cleanup fails.
                }
                throw new RangeError(
                    'Attachment response exceeded the read limit.'
                );
            }
            if (
                !tryConsumeAggregateBytes(
                    aggregateBudget,
                    next.value.byteLength
                )
            ) {
                try {
                    await reader.cancel();
                } catch {
                    // Preserve the aggregate limit outcome if transport cleanup fails.
                }
                throw new CombinedLimitError();
            }
            byteLength += next.value.byteLength;
            chunks.push(Buffer.from(next.value));
        }
    } finally {
        reader.releaseLock();
    }
    return Buffer.concat(chunks, byteLength);
};

const readOneAttachment = async (
    attachment: DiscordTextAttachmentInput,
    fetcher: typeof fetch,
    signal: AbortSignal,
    maxBytes: number,
    aggregateBudget: AggregateByteBudget
): Promise<DiscordTextAttachmentResult> => {
    const url = isDiscordCdnUrl(attachment.url);
    if (!url) {
        return {
            index: attachment.index,
            status: 'rejected',
            reason: 'invalid_url',
        };
    }

    try {
        if (signal.aborted) {
            return {
                index: attachment.index,
                status: 'failed',
                reason: 'download_failed',
            };
        }
        const response = await fetcher(url, {
            method: 'GET',
            redirect: 'error',
            signal,
        });
        if (!response.ok) {
            await cancelResponseBody(response);
            return {
                index: attachment.index,
                status: 'failed',
                reason: 'download_failed',
            };
        }
        const bytes = await readBoundedResponse(
            response,
            maxBytes,
            aggregateBudget
        );
        let text: string;
        try {
            text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        } catch {
            return {
                index: attachment.index,
                status: 'failed',
                reason: 'invalid_text',
            };
        }
        const hasUnsupportedControlCharacter = Array.from(text).some(
            (character) => {
                const codePoint = character.codePointAt(0) ?? 0;
                return (
                    codePoint === 0 ||
                    (codePoint < 0x20 &&
                        codePoint !== 0x09 &&
                        codePoint !== 0x0a &&
                        codePoint !== 0x0d)
                );
            }
        );
        if (hasUnsupportedControlCharacter) {
            return {
                index: attachment.index,
                status: 'failed',
                reason: 'invalid_text',
            };
        }
        return {
            index: attachment.index,
            status: 'read',
            text,
            byteLength: bytes.byteLength,
        };
    } catch (error) {
        if (error instanceof CombinedLimitError) {
            return {
                index: attachment.index,
                status: 'rejected',
                reason: 'combined_limit',
            };
        }
        return {
            index: attachment.index,
            status: error instanceof RangeError ? 'rejected' : 'failed',
            reason:
                error instanceof RangeError ? 'too_large' : 'download_failed',
        };
    }
};

/**
 * Reads authorized Discord CDN text files and returns an outcome per input.
 * It never logs or persists content. Concurrent responses share the configured
 * aggregate byte limit, and workflow cancellation composes with the local deadline.
 */
export const readDiscordTextAttachments = async (
    input: readonly DiscordTextAttachmentInput[],
    options: {
        authorization: DiscordTextAttachmentReadAuthorization | undefined;
        fetcher?: typeof fetch;
        limits: DiscordTextAttachmentReadLimits;
        signal?: AbortSignal;
    }
): Promise<DiscordTextAttachmentResult[]> => {
    const { authorization, fetcher = fetch, limits } = options;
    const results: Array<DiscordTextAttachmentResult | undefined> = new Array(
        input.length
    );
    const candidates: Array<{
        inputIndex: number;
        attachment: DiscordTextAttachmentInput;
    }> = [];

    input.forEach((attachment, inputIndex) => {
        if (isVideoAttachment(attachment)) {
            results[inputIndex] = {
                index: attachment.index,
                status: 'unsupported',
                reason: 'unsupported_video',
            };
        } else if (!isSupportedTextAttachment(attachment)) {
            results[inputIndex] = {
                index: attachment.index,
                status: 'unsupported',
                reason: 'unsupported_format',
            };
        } else {
            candidates.push({ inputIndex, attachment });
        }
    });

    const selected = candidates.slice(0, limits.maxFiles);
    for (const candidate of candidates.slice(limits.maxFiles)) {
        results[candidate.inputIndex] = {
            index: candidate.attachment.index,
            status: 'rejected',
            reason: 'too_many',
        };
    }

    if (authorization !== 'trusted-service') {
        for (const candidate of selected) {
            results[candidate.inputIndex] = {
                index: candidate.attachment.index,
                status: 'failed',
                reason: 'download_failed',
            };
        }
        return results.map((result, index) => {
            if (result !== undefined) return result;
            return {
                index: input[index]!.index,
                status: 'failed',
                reason: 'download_failed',
            };
        });
    }

    const abortContext = createReadAbortContext(
        options.signal,
        limits.timeoutMs
    );
    const aggregateBudget: AggregateByteBudget = {
        maximumBytes: limits.maxTotalBytes,
        usedBytes: 0,
    };
    let reads: DiscordTextAttachmentResult[];
    try {
        reads = await Promise.all(
            selected.map(({ attachment }) =>
                readOneAttachment(
                    attachment,
                    fetcher,
                    abortContext.signal,
                    limits.maxFileBytes,
                    aggregateBudget
                )
            )
        );
    } finally {
        abortContext.cleanup();
    }

    reads.forEach((result, selectedIndex) => {
        const candidate = selected[selectedIndex]!;
        results[candidate.inputIndex] = result;
    });

    return results.map((result, index) => {
        if (result !== undefined) return result;
        const attachment = input[index]!;
        return {
            index: attachment.index,
            status: 'failed',
            reason: 'download_failed',
        };
    });
};
