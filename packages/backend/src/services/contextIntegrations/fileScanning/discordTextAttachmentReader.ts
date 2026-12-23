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

const readBoundedResponse = async (
    response: Response,
    maxBytes: number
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
        return bytes;
    }

    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let byteLength = 0;
    try {
        while (true) {
            const next = await reader.read();
            if (next.done) break;
            byteLength += next.value.byteLength;
            if (byteLength > maxBytes) {
                try {
                    await reader.cancel();
                } catch {
                    // Preserve the bounded-read outcome if transport cleanup fails.
                }
                throw new RangeError(
                    'Attachment response exceeded the read limit.'
                );
            }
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
    maxBytes: number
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
        const bytes = await readBoundedResponse(response, maxBytes);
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
        return {
            index: attachment.index,
            status: error instanceof RangeError ? 'rejected' : 'failed',
            reason:
                error instanceof RangeError ? 'too_large' : 'download_failed',
        };
    }
};

/**
 * Reads Discord CDN text files and returns an outcome for each input attachment.
 * It never logs or persists content and applies caller-provided bounded read limits.
 */
export const readDiscordTextAttachments = async (
    input: readonly DiscordTextAttachmentInput[],
    options: {
        fetcher?: typeof fetch;
        limits: DiscordTextAttachmentReadLimits;
    }
): Promise<DiscordTextAttachmentResult[]> => {
    const { fetcher = fetch, limits } = options;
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

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), limits.timeoutMs);
    let reads: DiscordTextAttachmentResult[];
    try {
        reads = await Promise.all(
            selected.map(({ attachment }) =>
                readOneAttachment(
                    attachment,
                    fetcher,
                    controller.signal,
                    limits.maxFileBytes
                )
            )
        );
    } finally {
        clearTimeout(timeout);
    }

    let totalBytes = 0;
    reads.forEach((result, selectedIndex) => {
        const candidate = selected[selectedIndex]!;
        if (result.status === 'read') {
            if (totalBytes + result.byteLength > limits.maxTotalBytes) {
                results[candidate.inputIndex] = {
                    index: result.index,
                    status: 'rejected',
                    reason: 'combined_limit',
                };
                return;
            }
            totalBytes += result.byteLength;
        }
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
