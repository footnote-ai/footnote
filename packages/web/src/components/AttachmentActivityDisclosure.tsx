/**
 * @description: Renders content-free attachment outcomes and model-input disposition.
 * @footnote-scope: web
 * @footnote-module: AttachmentActivityDisclosure
 * @footnote-risk: medium - Incorrect activity labels could imply processing or disclosure that did not occur.
 * @footnote-ethics: high - Attachment users need an accurate account without exposing file content or source credentials.
 */

import type {
    AttachmentActivity,
    ResponseMetadata,
} from '@footnote/contracts/policy';

export type GenerationProviderDisclosure = {
    requested: readonly string[];
    observed: readonly string[];
};

export type AttachmentActivityDisclosureProps = {
    activity?: readonly AttachmentActivity[];
    generationProviders?: GenerationProviderDisclosure;
    unavailable?: boolean;
};

const OUTCOME_LABELS: Record<AttachmentActivity['outcome'], string> = {
    text_read: 'Text read',
    image_described: 'Image described',
    not_read: 'Not read',
    processing_failed: 'Processing failed',
    not_processed: 'Not processed',
};

const REASON_LABELS: Record<
    NonNullable<AttachmentActivity['reason']>,
    string
> = {
    unsupported_format: 'Unsupported format',
    invalid_format: 'Invalid format',
    invalid_encoding: 'Invalid encoding',
    per_file_limit: 'Per-file size limit',
    combined_limit: 'Combined size limit',
    timeout: 'Read timed out',
    download_failed: 'Download failed',
    workflow_suppressed: 'Workflow did not process this attachment',
};

const DISPOSITION_LABELS: Record<
    NonNullable<AttachmentActivity['modelInputDisposition']>,
    string
> = {
    included: 'Text included in model input',
    truncated: 'Text truncated in model input',
    omitted: 'Text omitted from model input',
    not_applicable: 'Not applicable',
    unknown: 'Unknown',
};

const formatCount = (count: number, singular: string, plural: string): string =>
    `${count} ${count === 1 ? singular : plural}`;

const summarizeOutcomes = (activity: readonly AttachmentActivity[]): string => {
    const counts = new Map<AttachmentActivity['outcome'], number>();
    for (const item of activity) {
        counts.set(item.outcome, (counts.get(item.outcome) ?? 0) + 1);
    }

    const parts = Array.from(counts, ([outcome, count]) => {
        switch (outcome) {
            case 'text_read':
                return formatCount(count, 'text file read', 'text files read');
            case 'image_described':
                return formatCount(
                    count,
                    'image described',
                    'images described'
                );
            case 'not_read':
                return formatCount(count, 'not read', 'not read');
            case 'processing_failed':
                return formatCount(
                    count,
                    'processing failure',
                    'processing failures'
                );
            case 'not_processed':
                return formatCount(count, 'not processed', 'not processed');
        }
    });

    return `Attachment activity · ${parts.join(' · ')}`;
};

export const getGenerationProviderDisclosure = (
    metadata:
        Pick<ResponseMetadata, 'execution' | 'workflow'> | null | undefined
): GenerationProviderDisclosure => {
    const requestedProviders = new Set<string>();
    const observedProviders = new Set<string>();
    const addProvider = (provider: string | undefined): void => {
        const normalized = provider?.trim();
        if (normalized) requestedProviders.add(normalized);
    };
    const generationStepKinds = new Set([
        'generate',
        'assess',
        'revise',
        'condense',
        'presentation',
    ]);

    for (const step of metadata?.workflow?.steps ?? []) {
        if (!generationStepKinds.has(step.stepKind)) continue;
        for (const attempt of step.attempts ?? []) {
            addProvider(attempt.requestedProvider);
        }
    }

    if (metadata?.execution !== undefined) {
        for (const event of metadata.execution) {
            if (event.kind !== 'generation') continue;
            const observedProvider =
                event.upstreamAttribution?.inferenceProvider?.trim();
            if (observedProvider) observedProviders.add(observedProvider);
        }
    } else {
        for (const step of metadata?.workflow?.steps ?? []) {
            if (!generationStepKinds.has(step.stepKind)) continue;
            for (const attempt of step.attempts ?? []) {
                const observedProvider = attempt.actualProvider?.trim();
                if (observedProvider) observedProviders.add(observedProvider);
            }
        }
    }

    const sortProviders = (providers: ReadonlySet<string>): string[] =>
        Array.from(providers).sort((left, right) => left.localeCompare(right));
    return {
        requested: sortProviders(requestedProviders),
        observed: sortProviders(observedProviders),
    };
};

const formatDisposition = (item: AttachmentActivity): string | undefined => {
    if (item.outcome === 'text_read') {
        return DISPOSITION_LABELS[item.modelInputDisposition ?? 'unknown'];
    }
    if (
        item.modelInputDisposition === 'included' ||
        item.modelInputDisposition === 'truncated'
    ) {
        return undefined;
    }
    return item.modelInputDisposition === undefined
        ? undefined
        : DISPOSITION_LABELS[item.modelInputDisposition];
};

const formatByteLength = (byteLength: number): string =>
    `${new Intl.NumberFormat('en-US').format(byteLength)} bytes`;

const AttachmentActivityDisclosure = ({
    activity,
    generationProviders = { requested: [], observed: [] },
    unavailable = false,
}: AttachmentActivityDisclosureProps): JSX.Element | null => {
    if (!activity || activity.length === 0) {
        return unavailable ? (
            <p className="attachment-activity__unavailable" role="status">
                Attachment activity is unavailable in this trace.
            </p>
        ) : null;
    }

    return (
        <details className="trace-details attachment-activity">
            <summary>{summarizeOutcomes(activity)}</summary>
            <p className="trace-details__copy">
                Model input status records assembly into the request; it does
                not establish what the model read or relied on.
            </p>
            <p className="attachment-activity__provider">
                <strong>
                    Generation providers recorded for this response:
                </strong>
                <br />
                Requested:{' '}
                {generationProviders.requested.length > 0
                    ? generationProviders.requested.join(', ')
                    : 'Unknown (not recorded)'}
                <br />
                Observed:{' '}
                {generationProviders.observed.length > 0
                    ? generationProviders.observed.join(', ')
                    : 'Unknown (not recorded)'}
            </p>
            <p className="trace-details__copy">
                Provider metadata is response-wide; it does not identify which
                attachments, if any, were sent to a provider.
            </p>
            <ol className="attachment-activity__items">
                {activity.map((item, index) => (
                    <li
                        className="attachment-activity__item"
                        key={`${item.slot}:${index}`}
                    >
                        <strong>
                            Attachment {item.slot}:{' '}
                            {OUTCOME_LABELS[item.outcome]}
                        </strong>
                        <dl className="attachment-activity__facts">
                            {item.mediaType !== undefined && (
                                <div>
                                    <dt>Type</dt>
                                    <dd>
                                        <code>{item.mediaType}</code>
                                    </dd>
                                </div>
                            )}
                            {item.byteLength !== undefined && (
                                <div>
                                    <dt>Size</dt>
                                    <dd>{formatByteLength(item.byteLength)}</dd>
                                </div>
                            )}
                            {item.reason !== undefined && (
                                <div>
                                    <dt>Reason</dt>
                                    <dd>{REASON_LABELS[item.reason]}</dd>
                                </div>
                            )}
                            {formatDisposition(item) !== undefined && (
                                <div>
                                    <dt>Model input</dt>
                                    <dd>{formatDisposition(item)}</dd>
                                </div>
                            )}
                        </dl>
                    </li>
                ))}
            </ol>
        </details>
    );
};

export default AttachmentActivityDisclosure;
