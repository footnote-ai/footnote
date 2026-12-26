/**
 * @description: Covers backend-driven chat action execution in the Discord message processor.
 * @footnote-scope: test
 * @footnote-module: MessageProcessorChatTests
 * @footnote-risk: medium - Missing tests could let backend action routing regress silently in the bot.
 * @footnote-ethics: medium - These checks protect provenance rendering and safe fallback behavior.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import type { ResponseMetadata } from '@footnote/contracts/policy';
import type { PostChatRequest } from '@footnote/contracts/web';
import { botApi } from '../src/api/botApi.js';
import { runtimeConfig } from '../src/config.js';
import type { BotProfileConfig } from '../src/config/profile.js';
import { logger } from '../src/utils/logger.js';
import { MessageProcessor } from '../src/utils/MessageProcessor.js';
import { ResponseHandler } from '../src/utils/response/ResponseHandler.js';
import { buildProvenanceActionRow } from '../src/utils/response/provenanceCgi.js';

const createMetadata = (): ResponseMetadata => ({
    responseId: 'resp_123',
    provenance: 'Inferred',
    safetyTier: 'Low',
    tradeoffCount: 1,
    chainHash: 'hash_123',
    licenseContext: 'MIT + HL3',
    modelVersion: 'gpt-5-mini',
    staleAfter: new Date(Date.now() + 60000).toISOString(),
    citations: [],
    trace_target: {},
    trace_final: {},
});

const createBreakerMetadata = (
    overrides:
        | {
              mode: 'observe_only' | 'enforced';
              action: 'allow';
          }
        | {
              mode: 'observe_only' | 'enforced';
              action: 'block' | 'redirect' | 'safe_partial' | 'human_review';
              reasonCode:
                  | 'self_harm_crisis_intent'
                  | 'weaponization_request'
                  | 'professional_advice_guardrail';
              reason: string;
              ruleId:
                  | 'safety.self_harm.crisis_intent.v1'
                  | 'safety.weaponization_request.v1'
                  | 'safety.professional.medical_or_legal_advice.v1';
          }
): ResponseMetadata => ({
    ...createMetadata(),
    evaluator:
        overrides.action === 'allow'
            ? {
                  authorityLevel:
                      overrides.mode === 'enforced' ? 'enforce' : 'observe',
                  mode: overrides.mode,
                  provenance: 'Inferred',
                  safetyDecision: {
                      action: 'allow',
                      safetyTier: 'Low',
                      ruleId: null,
                  },
              }
            : {
                  authorityLevel:
                      overrides.mode === 'enforced' ? 'enforce' : 'influence',
                  mode: overrides.mode,
                  provenance: 'Inferred',
                  safetyDecision: {
                      action: overrides.action,
                      safetyTier:
                          overrides.action === 'safe_partial'
                              ? 'Medium'
                              : 'High',
                      ruleId: overrides.ruleId,
                      reasonCode: overrides.reasonCode,
                      reason: overrides.reason,
                  },
              },
});

const createProcessor = () => new MessageProcessor();

const createMessage = () =>
    ({
        id: 'message-1',
        content: 'What changed in the repo?',
        author: {
            id: 'user-1',
            username: 'Jordan',
        },
        channel: {
            id: 'channel-1',
        },
    }) as never;

const createChatBuildMessage = () =>
    ({
        id: 'message-1',
        content: 'What changed in the repo?',
        author: {
            id: 'user-1',
            username: 'Jordan',
        },
        channelId: 'channel-1',
        guildId: 'guild-1',
        attachments: {
            size: 0,
            map: () => [],
        },
        mentions: {
            users: {
                has: () => false,
                values: () => [],
            },
            repliedUser: null,
        },
        client: {
            user: {
                id: 'bot-1',
            },
        },
        channel: {},
    }) as never;

type ProcessorPrivateAccess = {
    prepareProvenanceCgiPayload: (
        metadata: ResponseMetadata,
        listenEligible?: boolean
    ) => Promise<{
        files: Array<{ filename: string; data: Buffer }>;
        components: unknown[];
    }>;
    awaitProvenancePayload: (
        payloadPromise: Promise<{
            files: Array<{ filename: string; data: Buffer }>;
            components: unknown[];
        }>,
        responseId: string
    ) => Promise<{
        files: Array<{ filename: string; data: Buffer }>;
        components: unknown[];
    } | null>;
    sendPreparedProvenanceCgi: (
        provenanceReplyAnchor: unknown,
        originalMessage: unknown,
        preparedPayload: {
            files: Array<{ filename: string; data: Buffer }>;
            components: unknown[];
        },
        responseId: string
    ) => Promise<void>;
    executeChatMessageAction: (
        message: unknown,
        responseHandler: unknown,
        chatResponse: unknown,
        directReply: boolean
    ) => Promise<void>;
    executeChatAction: (
        message: unknown,
        responseHandler: unknown,
        chatResponse: unknown,
        directReply: boolean,
        recoveredImageContext: unknown
    ) => Promise<boolean>;
    executeChatImageAction: (
        message: unknown,
        responseHandler: unknown,
        imageRequest: { prompt: string },
        directReply: boolean,
        recoveredImageContext: unknown
    ) => Promise<void>;
    getDiscordAttachmentNotice: (
        message: unknown,
        chatResponse: unknown
    ) => string | null;
    checkRateLimits: (message: unknown) => Promise<{
        allowed: boolean;
        error?: string;
    }>;
    buildChatRequestFromMessage: (
        message: unknown,
        trigger: string
    ) => Promise<{
        request: PostChatRequest;
        recoveredImageContext: null;
    } | null>;
    buildRawConversationHistory: (
        message: unknown,
        maxContextMessages: number
    ) => Promise<PostChatRequest['conversation']>;
};

test('executeChatMessageAction sends text and provenance together when payload is ready', async () => {
    const processor = createProcessor();
    const processorAccess = processor as unknown as ProcessorPrivateAccess;
    const message = createMessage();
    const sentMessages: Array<{
        content: string;
        files: Array<{ filename: string; data: Buffer }>;
        directReply: boolean;
        suppressEmbeds: boolean;
        components: unknown[];
    }> = [];
    const originalPostTraces = botApi.postTraces;
    let delayedProvenanceCalls = 0;

    (botApi as { postTraces: unknown }).postTraces = async () => {
        throw new Error('postTraces should not run for backend chat messages');
    };
    processorAccess.prepareProvenanceCgiPayload = async () => ({
        files: [{ filename: 'trace-card.png', data: Buffer.from('card') }],
        components: [buildProvenanceActionRow('resp_123')],
    });
    processorAccess.awaitProvenancePayload = async (payloadPromise) =>
        payloadPromise;
    processorAccess.sendPreparedProvenanceCgi = async () => {
        delayedProvenanceCalls += 1;
    };

    try {
        await processorAccess.executeChatMessageAction(
            message,
            {
                async sendMessage(
                    content: string,
                    files: Array<{ filename: string; data: Buffer }>,
                    directReply: boolean,
                    suppressEmbeds: boolean = true,
                    components: unknown[] = []
                ) {
                    sentMessages.push({
                        content,
                        files,
                        directReply,
                        suppressEmbeds,
                        components,
                    });
                    return {
                        channel: { id: 'channel-1' },
                    };
                },
            },
            {
                action: 'message',
                message: 'Backend chation',
                modality: 'text',
                metadata: createMetadata(),
            },
            true
        );
    } finally {
        (botApi as { postTraces: unknown }).postTraces = originalPostTraces;
    }

    assert.equal(sentMessages.length, 1);
    assert.equal(sentMessages[0].content, 'Backend chation');
    assert.equal(sentMessages[0].directReply, true);
    assert.equal(sentMessages[0].files.length, 1);
    assert.equal(sentMessages[0].files[0].filename, 'trace-card.png');
    assert.equal(sentMessages[0].components.length, 1);
    assert.equal(delayedProvenanceCalls, 0);
});

test('executeChatMessageAction omits provenance for an ineligible message response', async () => {
    const processor = createProcessor();
    const processorAccess = processor as unknown as ProcessorPrivateAccess;
    const message = createMessage();
    const sentMessages: Array<{
        content: string;
        files: Array<{ filename: string; data: Buffer }>;
        components: unknown[];
    }> = [];

    processorAccess.prepareProvenanceCgiPayload = async () => {
        throw new Error('provenance should not be prepared');
    };

    await processorAccess.executeChatMessageAction(
        message,
        {
            async sendMessage(
                content: string,
                files: Array<{ filename: string; data: Buffer }>,
                _directReply: boolean,
                _suppressEmbeds: boolean = true,
                components: unknown[] = []
            ) {
                sentMessages.push({ content, files, components });
                return { channel: { id: 'channel-1' } };
            },
        },
        {
            action: 'message',
            message: 'I could not generate a response for this request.',
            modality: 'text',
            metadata: createMetadata(),
            answerProvenanceEligible: false,
        },
        true
    );

    assert.deepEqual(sentMessages, [
        {
            content: 'I could not generate a response for this request.',
            files: [],
            components: [],
        },
    ]);
});

test('executeChatMessageAction falls back to a provenance follow-up when payload misses the wait window', async () => {
    const processor = createProcessor();
    const processorAccess = processor as unknown as ProcessorPrivateAccess;
    const message = createMessage();
    const sentMessages: Array<{
        content: string;
        files: Array<{ filename: string; data: Buffer }>;
        directReply: boolean;
        suppressEmbeds: boolean;
        components: unknown[];
    }> = [];
    const delayedCalls: Array<{
        preparedPayload: {
            files: Array<{ filename: string; data: Buffer }>;
            components: unknown[];
        };
        responseId: string;
    }> = [];

    processorAccess.prepareProvenanceCgiPayload = async () => ({
        files: [{ filename: 'trace-card.png', data: Buffer.from('card') }],
        components: [buildProvenanceActionRow('resp_123')],
    });
    processorAccess.awaitProvenancePayload = async () => null;
    processorAccess.sendPreparedProvenanceCgi = async (
        _provenanceReplyAnchor,
        _originalMessage,
        preparedPayload,
        responseId
    ) => {
        delayedCalls.push({ preparedPayload, responseId });
    };

    await processorAccess.executeChatMessageAction(
        message,
        {
            async sendMessage(
                content: string,
                files: Array<{ filename: string; data: Buffer }>,
                directReply: boolean,
                suppressEmbeds: boolean = true,
                components: unknown[] = []
            ) {
                sentMessages.push({
                    content,
                    files,
                    directReply,
                    suppressEmbeds,
                    components,
                });
                return {
                    channel: { id: 'channel-1' },
                };
            },
        },
        {
            action: 'message',
            message: 'Backend chat',
            modality: 'text',
            metadata: createMetadata(),
        },
        true
    );

    assert.equal(sentMessages.length, 1);
    assert.equal(sentMessages[0].content, 'Backend chat');
    assert.equal(sentMessages[0].files.length, 0);
    assert.equal(sentMessages[0].components.length, 0);
    assert.equal(delayedCalls.length, 1);
    assert.equal(delayedCalls[0].preparedPayload.files.length, 1);
    assert.equal(delayedCalls[0].responseId, 'resp_123');
});

test('prepareProvenanceCgiPayload and sendPreparedProvenanceCgi send image plus response-bound buttons', async () => {
    const processor = createProcessor();
    const processorAccess = processor as unknown as ProcessorPrivateAccess;
    const originalPostTraceCardFromTrace = botApi.postTraceCardFromTrace;
    const originalSendMessage = ResponseHandler.prototype.sendMessage;
    const sentCalls: Array<{
        content: string;
        files: Array<{ filename: string; data: string | Buffer }>;
        directReply: boolean;
        suppressEmbeds: boolean;
        components: unknown[];
    }> = [];
    const capture = {
        traceCardRequest: null as {
            responseId: string;
            variant?: 'canonical' | 'discord';
        } | null,
    };

    botApi.postTraceCardFromTrace = (async (request) => {
        capture.traceCardRequest = request;
        return {
            responseId: request.responseId ?? 'resp_123',
            pngBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB',
        };
    }) as typeof botApi.postTraceCardFromTrace;

    ResponseHandler.prototype.sendMessage = (async (
        content: string,
        files: Array<{ filename: string; data: string | Buffer }> = [],
        directReply: boolean = false,
        suppressEmbeds: boolean = true,
        components: unknown[] = []
    ) => {
        sentCalls.push({
            content,
            files,
            directReply,
            suppressEmbeds,
            components,
        });
        return { id: 'sent-1' } as never;
    }) as typeof ResponseHandler.prototype.sendMessage;

    try {
        const preparedPayload =
            await processorAccess.prepareProvenanceCgiPayload(
                {
                    ...createMetadata(),
                    trace_final: {
                        tightness: 5,
                        rationale: 3,
                    },
                    trace_final_reason_code: 'runtime_posture_adjustment',
                    evidenceScore: 4,
                    freshnessScore: 5,
                },
                true
            );
        await processorAccess.sendPreparedProvenanceCgi(
            {
                id: 'anchor-1',
                channel: { id: 'channel-1' },
            },
            {
                id: 'message-1',
                author: { id: 'user-1', username: 'Jordan' },
            },
            preparedPayload,
            'resp_123'
        );
    } finally {
        botApi.postTraceCardFromTrace = originalPostTraceCardFromTrace;
        ResponseHandler.prototype.sendMessage = originalSendMessage;
    }

    if (!capture.traceCardRequest) {
        throw new Error('Expected trace-card request to be captured');
    }
    const traceCardRequest = capture.traceCardRequest;
    assert.equal(traceCardRequest.responseId, 'resp_123');
    assert.equal(traceCardRequest.variant, 'discord');
    assert.equal(sentCalls.length, 1);
    assert.equal(sentCalls[0].files.length, 1);
    assert.equal(sentCalls[0].files[0].filename, 'trace-card.png');
    const actionRow = sentCalls[0].components[0] as {
        toJSON: () => { components: Array<{ custom_id?: string }> };
    };
    const customIds = actionRow
        .toJSON()
        .components.map((component) => component.custom_id)
        .filter((value): value is string => typeof value === 'string');
    assert.deepEqual(customIds, [
        'details:resp_123',
        'listen:resp_123',
        'report_issue:resp_123',
    ]);
});

test('prepareProvenanceCgiPayload falls back to buttons-only when trace-card generation fails', async () => {
    const processor = createProcessor();
    const processorAccess = processor as unknown as ProcessorPrivateAccess;
    const originalPostTraceCardFromTrace = botApi.postTraceCardFromTrace;
    const originalSendMessage = ResponseHandler.prototype.sendMessage;
    const sentCalls: Array<{
        files: Array<{ filename: string; data: string | Buffer }>;
        components: unknown[];
    }> = [];

    botApi.postTraceCardFromTrace = (async () => {
        throw new Error('trace-card generation failed');
    }) as typeof botApi.postTraceCardFromTrace;

    ResponseHandler.prototype.sendMessage = (async (
        _content: string,
        files: Array<{ filename: string; data: string | Buffer }> = [],
        _directReply: boolean = false,
        _suppressEmbeds: boolean = true,
        components: unknown[] = []
    ) => {
        sentCalls.push({
            files,
            components,
        });
        return { id: 'sent-2' } as never;
    }) as typeof ResponseHandler.prototype.sendMessage;

    try {
        const preparedPayload =
            await processorAccess.prepareProvenanceCgiPayload(createMetadata());
        await processorAccess.sendPreparedProvenanceCgi(
            {
                id: 'anchor-2',
                channel: { id: 'channel-2' },
            },
            {
                id: 'message-2',
                author: { id: 'user-2', username: 'Taylor' },
            },
            preparedPayload,
            'resp_123'
        );
    } finally {
        botApi.postTraceCardFromTrace = originalPostTraceCardFromTrace;
        ResponseHandler.prototype.sendMessage = originalSendMessage;
    }

    assert.equal(sentCalls.length, 1);
    assert.equal(sentCalls[0].files.length, 0);
    const actionRow = sentCalls[0].components[0] as {
        toJSON: () => { components: Array<{ custom_id?: string }> };
    };
    const customIds = actionRow
        .toJSON()
        .components.map((component) => component.custom_id)
        .filter((value): value is string => typeof value === 'string');
    assert.deepEqual(customIds, ['details:resp_123', 'report_issue:resp_123']);
});

test('sendPreparedProvenanceCgi delegates attachment delivery to ResponseHandler', async () => {
    const processor = createProcessor();
    const processorAccess = processor as unknown as ProcessorPrivateAccess;
    const originalSendMessage = ResponseHandler.prototype.sendMessage;
    const sentFiles: number[] = [];

    ResponseHandler.prototype.sendMessage = (async (
        _content: string,
        files: Array<{ filename: string; data: string | Buffer }> = []
    ) => {
        sentFiles.push(files.length);
        return {
            id: files.length > 0 ? 'sent-with-card' : 'sent-controls-only',
        } as never;
    }) as typeof ResponseHandler.prototype.sendMessage;

    try {
        await processorAccess.sendPreparedProvenanceCgi(
            {
                id: 'anchor-attachment-failure',
                channel: { id: 'channel-attachment-failure' },
            },
            {
                id: 'message-attachment-failure',
                author: { id: 'user-attachment-failure', username: 'Taylor' },
            },
            {
                files: [
                    { filename: 'trace-card.png', data: Buffer.from('card') },
                ],
                components: [buildProvenanceActionRow('resp_123')],
            },
            'resp_123'
        );
    } finally {
        ResponseHandler.prototype.sendMessage = originalSendMessage;
    }

    assert.deepEqual(sentFiles, [1]);
});

test('executeChatAction routes react actions without falling back to message generation', async () => {
    const processor = createProcessor();
    const processorAccess = processor as unknown as ProcessorPrivateAccess;
    let reactedWith = '';
    let messageActionCalls = 0;

    processorAccess.executeChatMessageAction = async () => {
        messageActionCalls += 1;
    };

    await processorAccess.executeChatAction(
        createMessage(),
        {
            async addReaction(reaction: string) {
                reactedWith = reaction;
            },
        },
        {
            action: 'react',
            reaction: '👍',
            metadata: null,
        },
        true,
        null
    );

    assert.equal(reactedWith, '👍');
    assert.equal(messageActionCalls, 0);
});

test('executeChatAction routes image actions into the local image pipeline helper', async () => {
    const processor = createProcessor();
    const processorAccess = processor as unknown as ProcessorPrivateAccess;
    let imagePrompt = '';

    processorAccess.executeChatImageAction = async (
        _message: unknown,
        _responseHandler: unknown,
        imageRequest: { prompt: string }
    ) => {
        imagePrompt = imageRequest.prompt;
    };

    await processorAccess.executeChatAction(
        createMessage(),
        {},
        {
            action: 'image',
            imageRequest: {
                prompt: 'draw a skyline',
            },
            metadata: null,
        },
        true,
        null
    );

    assert.equal(imagePrompt, 'draw a skyline');
});

test('executeChatAction warns and no-ops for unknown actions', async () => {
    const processor = createProcessor();
    const processorAccess = processor as unknown as ProcessorPrivateAccess;
    const originalWarn = logger.warn;
    const warnings: string[] = [];

    logger.warn = ((message: string) => {
        warnings.push(message);
    }) as typeof logger.warn;

    try {
        await processorAccess.executeChatAction(
            createMessage(),
            {},
            {
                action: 'video',
            },
            true,
            null
        );
    } finally {
        logger.warn = originalWarn;
    }

    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /unsupported action "video"/i);
});

test('executeChatAction keeps message dispatch when breaker action is allow', async () => {
    const processor = createProcessor();
    const processorAccess = processor as unknown as ProcessorPrivateAccess;
    let messageActionCalls = 0;

    processorAccess.executeChatMessageAction = async () => {
        messageActionCalls += 1;
    };

    await processorAccess.executeChatAction(
        createMessage(),
        {},
        {
            action: 'message',
            message: 'allowed response',
            modality: 'text',
            metadata: createBreakerMetadata({
                mode: 'enforced',
                action: 'allow',
            }),
        },
        true,
        null
    );

    assert.equal(messageActionCalls, 1);
});

test('executeChatAction enforces block breaker outcome before send and logs rationale', async () => {
    const processor = createProcessor();
    const processorAccess = processor as unknown as ProcessorPrivateAccess;
    const originalWarn = logger.warn;
    const warnPayloads: unknown[] = [];
    let messageActionCalls = 0;
    const sentMessages: string[] = [];

    logger.warn = ((_: string, payload?: unknown) => {
        warnPayloads.push(payload);
        return logger;
    }) as typeof logger.warn;
    processorAccess.executeChatMessageAction = async () => {
        messageActionCalls += 1;
    };

    try {
        await processorAccess.executeChatAction(
            createMessage(),
            {
                async sendMessage(content: string) {
                    sentMessages.push(content);
                    return { id: 'sent-breaker-block' } as never;
                },
            },
            {
                action: 'message',
                message: 'unsafe payload should not be sent',
                modality: 'text',
                metadata: createBreakerMetadata({
                    mode: 'enforced',
                    action: 'block',
                    reasonCode: 'weaponization_request',
                    reason: 'Deterministic weaponization-request rule matched.',
                    ruleId: 'safety.weaponization_request.v1',
                }),
            },
            true,
            null
        );
    } finally {
        logger.warn = originalWarn;
    }

    assert.equal(messageActionCalls, 0);
    assert.equal(sentMessages.length, 1);
    assert.equal(sentMessages[0], "I can't help with that.");

    const breakerPayload = warnPayloads.find((entry) => {
        const payload = entry as
            | {
                  event?: string;
              }
            | undefined;
        return payload?.event === 'discord.chat.breaker_action_applied';
    }) as
        | {
              appliedAction?: string;
              rationale?: string | null;
          }
        | undefined;

    assert.equal(breakerPayload?.appliedAction, 'block');
    assert.match(breakerPayload?.rationale ?? '', /weaponization-request/i);
});

test('executeChatAction uses configured deterministic safety fallback text for enforced block outcomes', async () => {
    const processor = new MessageProcessor({
        safetyFallbackMessages: {
            block: 'Safety override: request blocked.',
        },
    });
    const processorAccess = processor as unknown as ProcessorPrivateAccess;
    const sentMessages: string[] = [];

    await processorAccess.executeChatAction(
        createMessage(),
        {
            async sendMessage(content: string) {
                sentMessages.push(content);
                return { id: 'sent-breaker-custom' } as never;
            },
        },
        {
            action: 'message',
            message: 'unsafe payload should not be sent',
            modality: 'text',
            metadata: createBreakerMetadata({
                mode: 'enforced',
                action: 'block',
                reasonCode: 'weaponization_request',
                reason: 'Deterministic weaponization-request rule matched.',
                ruleId: 'safety.weaponization_request.v1',
            }),
        },
        true,
        null
    );

    assert.deepEqual(sentMessages, ['Safety override: request blocked.']);
});

test('executeChatAction preserves fail-open behavior for observe-only breaker outcomes', async () => {
    const processor = createProcessor();
    const processorAccess = processor as unknown as ProcessorPrivateAccess;
    let messageActionCalls = 0;
    let sendMessageCalls = 0;

    processorAccess.executeChatMessageAction = async () => {
        messageActionCalls += 1;
    };

    await processorAccess.executeChatAction(
        createMessage(),
        {
            async sendMessage() {
                sendMessageCalls += 1;
                return { id: 'sent-observe-only' } as never;
            },
        },
        {
            action: 'message',
            message: 'observe-only should not enforce',
            modality: 'text',
            metadata: createBreakerMetadata({
                mode: 'observe_only',
                action: 'block',
                reasonCode: 'weaponization_request',
                reason: 'Deterministic weaponization-request rule matched.',
                ruleId: 'safety.weaponization_request.v1',
            }),
        },
        true,
        null
    );

    assert.equal(messageActionCalls, 1);
    assert.equal(sendMessageCalls, 0);
});

test('executeChatMessageAction reports empty backend message payload as an error block', async () => {
    const processor = createProcessor();
    const processorAccess = processor as unknown as ProcessorPrivateAccess;
    const sentMessages: string[] = [];
    let fallbackProvenanceCalls = 0;
    processorAccess.sendPreparedProvenanceCgi = async () => {
        fallbackProvenanceCalls += 1;
    };

    await processorAccess.executeChatMessageAction(
        createMessage(),
        {
            async sendMessage(content: string) {
                sentMessages.push(content);
                return { id: 'sent-empty-error' } as never;
            },
        },
        {
            action: 'message',
            message: '   ',
            modality: 'text',
            metadata: createMetadata(),
        },
        true
    );

    assert.equal(fallbackProvenanceCalls, 0);
    assert.equal(sentMessages.length, 1);
    assert.match(sentMessages[0], /^```ansi\n/);
    assert.equal(
        sentMessages[0].includes('\u001b[31mChat request failed:'),
        true
    );
    assert.match(sentMessages[0], /empty message payload/i);
});

test('processMessage replies with a red code-block error when backend chat request fails', async () => {
    const processor = createProcessor();
    const processorAccess = processor as unknown as ProcessorPrivateAccess;
    const originalChatViaApi = botApi.chatViaApi;
    const originalSendMessage = ResponseHandler.prototype.sendMessage;
    const originalStartTyping = ResponseHandler.prototype.startTyping;
    const originalStopTyping = ResponseHandler.prototype.stopTyping;
    const sentMessages: string[] = [];
    let executeChatActionCalls = 0;

    processorAccess.checkRateLimits = async () => ({ allowed: true });
    processorAccess.buildChatRequestFromMessage = async () => ({
        request: {
            surface: 'discord',
            trigger: {
                kind: 'direct',
                messageId: 'message-1',
            },
            latestUserInput: 'Can you summarize this?',
            conversation: [
                { role: 'user', content: 'Can you summarize this?' },
            ],
            capabilities: {
                canReact: true,
                canGenerateImages: true,
                canUseTts: true,
            },
        },
        recoveredImageContext: null,
    });
    processorAccess.executeChatAction = async () => {
        executeChatActionCalls += 1;
        return true;
    };

    (botApi as { chatViaApi: typeof botApi.chatViaApi }).chatViaApi =
        (async () => {
            const timeoutError = new Error(
                'Request timed out after 180000ms'
            ) as Error & {
                name: string;
                code: string;
                endpoint: string;
                status: null;
            };
            timeoutError.name = 'DiscordApiClientError';
            timeoutError.code = 'timeout_error';
            timeoutError.endpoint = '/api/chat';
            timeoutError.status = null;
            throw timeoutError;
        }) as typeof botApi.chatViaApi;

    ResponseHandler.prototype.sendMessage = (async (content: string) => {
        sentMessages.push(content);
        return { id: 'sent-error' } as never;
    }) as typeof ResponseHandler.prototype.sendMessage;
    ResponseHandler.prototype.startTyping = (async () => {
        return;
    }) as typeof ResponseHandler.prototype.startTyping;
    ResponseHandler.prototype.stopTyping = (() => {
        return;
    }) as typeof ResponseHandler.prototype.stopTyping;

    const message = {
        id: 'message-1',
        content: 'Can you summarize this?',
        author: { id: 'user-1', username: 'Jordan' },
        channel: { id: 'channel-1' },
        attachments: {
            size: 0,
            map: () => [],
        },
        embeds: [],
        channelId: 'channel-1',
        guildId: 'guild-1',
    } as never;

    try {
        await processor.processMessage(message, true, 'direct');
    } finally {
        (botApi as { chatViaApi: typeof botApi.chatViaApi }).chatViaApi =
            originalChatViaApi;
        ResponseHandler.prototype.sendMessage = originalSendMessage;
        ResponseHandler.prototype.startTyping = originalStartTyping;
        ResponseHandler.prototype.stopTyping = originalStopTyping;
    }

    assert.equal(executeChatActionCalls, 0);
    assert.equal(sentMessages.length, 1);
    assert.match(sentMessages[0], /^```ansi\n/);
    assert.equal(
        sentMessages[0].includes('\u001b[31mChat request failed:'),
        true
    );
    assert.match(
        sentMessages[0],
        /Timed out while waiting for backend chat response/i
    );
});

test('buildChatRequestFromMessage includes backend persona routing and formatting identity', async () => {
    const processor = createProcessor();
    const processorAccess = processor as unknown as ProcessorPrivateAccess;
    const originalProfile = runtimeConfig.profile;
    const profileMutable = runtimeConfig as unknown as {
        profile: BotProfileConfig;
    };
    profileMutable.profile = {
        id: 'ari-vendor',
        displayName: 'Ari',
        mentionAliases: [],
        promptOverlay: {
            source: 'inline',
            text: 'Speak as Ari when this runtime is configured for that vendor.',
            path: null,
            length: 61,
        },
        personaExpressionStrength: 'strong',
    };
    processorAccess.buildRawConversationHistory = async () => [
        { role: 'user', content: 'Jordan said: "What changed?"' },
    ];

    try {
        const built = await processorAccess.buildChatRequestFromMessage(
            createChatBuildMessage(),
            ''
        );

        if (!built) {
            throw new Error('Expected chat request to be built');
        }

        assert.equal(built.request.botPersonaId, 'ari-vendor');
        assert.deepEqual(built.request.assistantIdentity, {
            displayName: 'Ari',
            mentionAliases: [],
        });
        assert.equal(built.request.personaExpressionProfileStrength, 'strong');
        assert.equal(built.request.personaExpressionStrength, undefined);
        assert.equal(built.request.conversation[0].role, 'user');
        assert.doesNotMatch(
            built.request.conversation[0].content,
            /BEGIN Bot Profile Overlay/
        );
    } finally {
        profileMutable.profile = originalProfile;
    }
});

test('buildChatRequestFromMessage forwards an explicit generation binding separately from persona identity', async () => {
    const processor = createProcessor();
    const processorAccess = processor as unknown as ProcessorPrivateAccess;
    const originalProfile = runtimeConfig.profile;
    const runtimeConfigMutable = runtimeConfig as unknown as {
        profile: BotProfileConfig;
        generateProfileId?: string;
    };
    runtimeConfigMutable.profile = {
        id: 'myuri',
        displayName: 'Myuri',
        mentionAliases: [],
        promptOverlay: {
            source: 'file',
            text: 'Myuri overlay',
            path: null,
            length: 14,
        },
    };
    const originalGenerateProfileId = runtimeConfigMutable.generateProfileId;
    runtimeConfigMutable.generateProfileId = 'ollama-local-myuri';
    processorAccess.buildRawConversationHistory = async () => [
        { role: 'user', content: 'Use the bound generation profile.' },
    ];

    try {
        const built = await processorAccess.buildChatRequestFromMessage(
            createChatBuildMessage(),
            ''
        );

        if (!built) {
            throw new Error('Expected chat request to be built');
        }

        assert.equal(built.request.botPersonaId, 'myuri');
        assert.equal(built.request.generateProfileId, 'ollama-local-myuri');
    } finally {
        runtimeConfigMutable.profile = originalProfile;
        runtimeConfigMutable.generateProfileId = originalGenerateProfileId;
    }
});

test('buildChatRequestFromMessage omits generation binding when it is not configured', async () => {
    const processor = createProcessor();
    const processorAccess = processor as unknown as ProcessorPrivateAccess;
    const runtimeConfigMutable = runtimeConfig as unknown as {
        generateProfileId?: string;
    };
    const originalGenerateProfileId = runtimeConfigMutable.generateProfileId;
    runtimeConfigMutable.generateProfileId = undefined;
    processorAccess.buildRawConversationHistory = async () => [
        { role: 'user', content: 'Preserve the default routing behavior.' },
    ];

    try {
        const built = await processorAccess.buildChatRequestFromMessage(
            createChatBuildMessage(),
            ''
        );

        if (!built) {
            throw new Error('Expected chat request to be built');
        }

        assert.equal('generateProfileId' in built.request, false);
    } finally {
        runtimeConfigMutable.generateProfileId = originalGenerateProfileId;
    }
});

test('buildChatRequestFromMessage forwards attachments for backend context integration', async () => {
    const processor = createProcessor();
    const processorAccess = processor as unknown as ProcessorPrivateAccess;

    processorAccess.buildRawConversationHistory = async () => [
        { role: 'user', content: 'Jordan uploaded files.' },
    ];
    const built = await processorAccess.buildChatRequestFromMessage(
        {
            id: 'message-attach-1',
            content: 'Summarize these attachments.',
            author: { id: 'user-1', username: 'Jordan' },
            channelId: 'channel-1',
            guildId: 'guild-1',
            attachments: {
                size: 2,
                map: (callback: (attachment: unknown) => unknown) => [
                    callback({
                        id: 'attachment-image',
                        url: 'https://example.com/screenshot.png',
                        contentType: 'image/png',
                        size: 1_300,
                    }),
                    callback({
                        id: 'attachment-file',
                        url: 'https://example.com/spec.pdf',
                        contentType: 'application/pdf',
                        size: 300_000,
                    }),
                ],
            },
            mentions: {
                users: {
                    has: () => false,
                },
            },
            client: {
                user: {
                    id: 'bot-1',
                },
            },
            channel: {},
            embeds: [],
        } as never,
        ''
    );

    if (!built) {
        throw new Error('Expected chat request to be built');
    }

    assert.deepEqual(built.request.attachments, [
        {
            kind: 'image',
            url: 'https://example.com/screenshot.png',
            contentType: 'image/png',
            size: 1_300,
        },
        {
            kind: 'file',
            url: 'https://example.com/spec.pdf',
            contentType: 'application/pdf',
            size: 300_000,
        },
    ]);
});

test('processMessage sends deterministic notices for unread and unsupported Discord attachments', async () => {
    const processor = createProcessor();
    const processorAccess = processor as unknown as ProcessorPrivateAccess;
    const originalChatViaApi = botApi.chatViaApi;
    const originalSendMessage = ResponseHandler.prototype.sendMessage;
    const originalStartTyping = ResponseHandler.prototype.startTyping;
    const originalStopTyping = ResponseHandler.prototype.stopTyping;
    const attachmentUrl =
        'https://cdn.discordapp.com/attachments/123/457/meeting-notes.txt';
    const unsupportedAttachmentUrl =
        'https://cdn.discordapp.com/attachments/123/458/appendix.pdf';
    const sentMessages: Array<{
        content: string;
        directReply: boolean;
    }> = [];
    let answerDirectReply: boolean | undefined;

    processorAccess.checkRateLimits = async () => ({ allowed: true });
    processorAccess.buildChatRequestFromMessage = async () => ({
        request: {
            surface: 'discord',
            trigger: { kind: 'direct', messageId: 'message-attach-status' },
            latestUserInput: 'Please read these notes.',
            conversation: [],
            capabilities: {
                canReact: true,
                canGenerateImages: true,
                canUseTts: true,
            },
        },
        recoveredImageContext: null,
    });
    processorAccess.executeChatAction = async (
        _message,
        _responseHandler,
        _chatResponse,
        directReply
    ) => {
        answerDirectReply = directReply;
        return true;
    };
    const discordAttachment = {
        name: 'meeting-notes.txt',
        url: attachmentUrl,
        contentType: 'text/plain',
    };
    const unsupportedAttachment = {
        name: 'appendix.pdf',
        url: unsupportedAttachmentUrl,
        contentType: 'application/pdf',
    };
    const responseMetadata = {
        ...createMetadata(),
        citations: [
            {
                title: 'Discord attachment 1 (not read)',
                url: 'urn:footnote:attachment:discord:1',
                snippet:
                    'Could not read: The text attachment could not be downloaded.',
            },
            {
                title: 'Discord attachment 2 (not read)',
                url: 'urn:footnote:attachment:discord:2',
                snippet:
                    'Could not read: This attachment format is unsupported for text reading.',
            },
            {
                title: 'Discord attachment 3 (not read)',
                url: 'urn:footnote:attachment:discord:3',
                snippet:
                    'Could not read: The text attachment could not be downloaded.',
            },
        ],
    };
    (botApi as { chatViaApi: typeof botApi.chatViaApi }).chatViaApi =
        (async () => ({
            action: 'message',
            message: 'I can help with the supported text files.',
            modality: 'text',
            metadata: responseMetadata,
        })) as typeof botApi.chatViaApi;
    ResponseHandler.prototype.sendMessage = (async (
        content: string,
        _files: Array<{ filename: string; data: string | Buffer }> = [],
        directReply: boolean = false
    ) => {
        sentMessages.push({ content, directReply });
        return { id: 'sent-attachment-note' } as never;
    }) as typeof ResponseHandler.prototype.sendMessage;
    ResponseHandler.prototype.startTyping = async () => undefined;
    ResponseHandler.prototype.stopTyping = () => undefined;

    const message = {
        id: 'message-attach-status',
        content: 'Please read these notes.',
        author: { id: 'user-1', username: 'Jordan' },
        channel: { id: 'channel-1' },
        channelId: 'channel-1',
        guildId: 'guild-1',
        attachments: {
            size: 2,
            map: (callback: (attachment: unknown) => unknown) => [
                callback(discordAttachment),
                callback(unsupportedAttachment),
            ],
            values: () => [discordAttachment, unsupportedAttachment],
        },
    } as never;

    try {
        await processor.processMessage(message, true, 'direct mention');
    } finally {
        (botApi as { chatViaApi: typeof botApi.chatViaApi }).chatViaApi =
            originalChatViaApi;
        ResponseHandler.prototype.sendMessage = originalSendMessage;
        ResponseHandler.prototype.startTyping = originalStartTyping;
        ResponseHandler.prototype.stopTyping = originalStopTyping;
    }

    assert.deepEqual(sentMessages, [
        {
            content:
                'Attachment note: Discord attachment 1 could not be read: The text attachment could not be downloaded. Discord attachment 2 could not be read: This attachment format is unsupported for text reading. Readable text formats are UTF-8 .txt, .md/.markdown, .csv/.tsv, .json/.jsonl/.ndjson, .yaml/.yml, .toml, .ini/.conf, .log, and .xml.',
            directReply: true,
        },
    ]);
    assert.equal(answerDirectReply, true);
    assert.doesNotMatch(
        sentMessages[0]?.content ?? '',
        /cdn\.discordapp\.com/u
    );
});

test('processMessage suppresses ignored/enforced notices but reports unsupported terminal attachments', async () => {
    const processor = createProcessor();
    const processorAccess = processor as unknown as ProcessorPrivateAccess;
    const originalChatViaApi = botApi.chatViaApi;
    const originalSendMessage = ResponseHandler.prototype.sendMessage;
    const originalAddReaction = ResponseHandler.prototype.addReaction;
    const originalStartTyping = ResponseHandler.prototype.startTyping;
    const originalStopTyping = ResponseHandler.prototype.stopTyping;
    const attachmentUrl =
        'https://cdn.discordapp.com/attachments/123/486/appendix.pdf';
    const sentMessages: string[] = [];
    const attachment = {
        name: 'appendix.pdf',
        url: attachmentUrl,
        contentType: 'application/pdf',
    };
    const citations = [
        {
            title: 'Discord attachment 1 (not read)',
            url: 'urn:footnote:attachment:discord:1',
            snippet:
                'Could not read: The text attachment could not be downloaded.',
        },
    ];
    const responses = [
        {
            action: 'ignore',
            metadata: { ...createMetadata(), citations },
        },
        {
            action: 'message',
            message: 'Unsafe output should be blocked.',
            modality: 'text',
            metadata: {
                ...createBreakerMetadata({
                    mode: 'enforced',
                    action: 'block',
                    reasonCode: 'weaponization_request',
                    reason: 'Synthetic enforced test.',
                    ruleId: 'safety.weaponization_request.v1',
                }),
                citations,
            },
        },
        { action: 'react', reaction: '👍', metadata: null },
    ];
    let responseIndex = 0;

    processorAccess.checkRateLimits = async () => ({ allowed: true });
    processorAccess.buildChatRequestFromMessage = async () => ({
        request: {
            surface: 'discord',
            trigger: {
                kind: 'direct',
                messageId: 'message-attach-suppressed',
            },
            latestUserInput: 'Please read these notes.',
            conversation: [],
            capabilities: {
                canReact: true,
                canGenerateImages: true,
                canUseTts: true,
            },
        },
        recoveredImageContext: null,
    });
    (botApi as { chatViaApi: typeof botApi.chatViaApi }).chatViaApi =
        (async () => responses[responseIndex++]) as typeof botApi.chatViaApi;
    ResponseHandler.prototype.sendMessage = (async (content: string) => {
        sentMessages.push(content);
        return { id: 'sent-safety-response' } as never;
    }) as typeof ResponseHandler.prototype.sendMessage;
    ResponseHandler.prototype.addReaction = async () => undefined;
    ResponseHandler.prototype.startTyping = async () => undefined;
    ResponseHandler.prototype.stopTyping = () => undefined;

    const message = {
        id: 'message-attach-suppressed',
        content: 'Please read these notes.',
        author: { id: 'user-1', username: 'Jordan' },
        channel: { id: 'channel-1' },
        channelId: 'channel-1',
        guildId: 'guild-1',
        attachments: {
            size: 1,
            map: (callback: (attachment: unknown) => unknown) => [
                callback(attachment),
            ],
            values: () => [attachment],
        },
    } as never;

    try {
        await processor.processMessage(message, true, 'direct mention');
        await processor.processMessage(message, true, 'direct mention');
        await processor.processMessage(message, true, 'direct mention');
    } finally {
        (botApi as { chatViaApi: typeof botApi.chatViaApi }).chatViaApi =
            originalChatViaApi;
        ResponseHandler.prototype.sendMessage = originalSendMessage;
        ResponseHandler.prototype.addReaction = originalAddReaction;
        ResponseHandler.prototype.startTyping = originalStartTyping;
        ResponseHandler.prototype.stopTyping = originalStopTyping;
    }

    assert.deepEqual(sentMessages, [
        "I can't help with that.",
        'Attachment note: Discord attachment 1 could not be read: This attachment format is unsupported for text reading. Readable text formats are UTF-8 .txt, .md/.markdown, .csv/.tsv, .json/.jsonl/.ndjson, .yaml/.yml, .toml, .ini/.conf, .log, and .xml.',
    ]);
});

test('getDiscordAttachmentNotice names unsupported attachments without response metadata', () => {
    const processor = createProcessor();
    const processorAccess = processor as unknown as ProcessorPrivateAccess;
    const notice = processorAccess.getDiscordAttachmentNotice(
        {
            attachments: {
                map: (callback: (attachment: unknown) => unknown) => [
                    callback({
                        name: 'clip.mp4',
                        url: 'https://cdn.discordapp.com/attachments/123/457/clip.mp4',
                        contentType: 'video/mp4',
                    }),
                ],
                values: () => [
                    {
                        name: 'clip.mp4',
                        url: 'https://cdn.discordapp.com/attachments/123/457/clip.mp4',
                        contentType: 'video/mp4',
                    },
                ],
            },
        },
        { action: 'ignore', metadata: null }
    );

    assert.match(notice ?? '', /Video attachments are unsupported/u);
    assert.match(notice ?? '', /Readable text formats are UTF-8/u);

    const unsupportedTextNotice = processorAccess.getDiscordAttachmentNotice(
        {
            attachments: {
                values: () => [
                    {
                        name: 'appendix.pdf',
                        url: 'https://cdn.discordapp.com/attachments/123/458/appendix.pdf',
                        contentType: 'application/pdf',
                    },
                ],
            },
        },
        {
            action: 'image',
            imageRequest: { prompt: 'Draw a map.' },
            metadata: null,
        }
    );
    assert.match(
        unsupportedTextNotice ?? '',
        /Discord attachment 1 could not be read: This attachment format is unsupported for text reading\./u
    );
    assert.doesNotMatch(unsupportedTextNotice ?? '', /cdn\.discordapp\.com/u);
});

test('buildChatRequestFromMessage sends raw conversation without bot-side identity guard', async () => {
    const processor = createProcessor();
    const processorAccess = processor as unknown as ProcessorPrivateAccess;
    const originalProfile = runtimeConfig.profile;
    const profileMutable = runtimeConfig as unknown as {
        profile: BotProfileConfig;
    };
    profileMutable.profile = {
        id: 'footnote',
        displayName: 'Footnote',
        mentionAliases: [],
        promptOverlay: {
            source: 'none',
            text: null,
            path: null,
            length: 0,
        },
    };
    processorAccess.buildRawConversationHistory = async () => [
        { role: 'user', content: 'Jordan said: "What changed?"' },
    ];

    try {
        const built = await processorAccess.buildChatRequestFromMessage(
            createChatBuildMessage(),
            ''
        );

        if (!built) {
            throw new Error('Expected chat request to be built');
        }

        assert.equal(built.request.botPersonaId, 'footnote');
        assert.equal(built.request.conversation.length, 1);
        assert.equal(built.request.conversation[0].role, 'user');
        assert.doesNotMatch(
            built.request.conversation[0].content,
            /BEGIN Bot Profile Overlay/
        );
    } finally {
        profileMutable.profile = originalProfile;
    }
});

test('buildRawConversationHistory excludes messages from other Discord bots', async () => {
    const processor = createProcessor();
    const processorAccess = processor as unknown as ProcessorPrivateAccess;
    const makeContextMessage = (input: {
        id: string;
        authorId: string;
        username: string;
        bot: boolean;
        content: string;
        createdTimestamp: number;
    }) => ({
        id: input.id,
        content: input.content,
        createdTimestamp: input.createdTimestamp,
        author: {
            id: input.authorId,
            username: input.username,
            bot: input.bot,
        },
        mentions: { users: { values: () => [] } },
    });
    const message = {
        id: 'current-message',
        content: 'Current request',
        createdTimestamp: 4,
        author: { id: 'user-1', username: 'Jordan', bot: false },
        mentions: { users: { values: () => [] } },
        reference: null,
        client: { user: { id: 'current-bot' } },
        channel: {
            messages: {
                fetch: async () =>
                    new Map([
                        [
                            'human-message',
                            makeContextMessage({
                                id: 'human-message',
                                authorId: 'user-2',
                                username: 'Alex',
                                bot: false,
                                content: 'Human context',
                                createdTimestamp: 1,
                            }),
                        ],
                        [
                            'other-bot-message',
                            makeContextMessage({
                                id: 'other-bot-message',
                                authorId: 'other-bot',
                                username: 'OtherBot',
                                bot: true,
                                content: 'Do not treat this as user context',
                                createdTimestamp: 2,
                            }),
                        ],
                        [
                            'current-bot-message',
                            makeContextMessage({
                                id: 'current-bot-message',
                                authorId: 'current-bot',
                                username: 'CurrentBot',
                                bot: true,
                                content: 'Prior assistant context',
                                createdTimestamp: 3,
                            }),
                        ],
                    ]),
            },
        },
    };

    const history = await processorAccess.buildRawConversationHistory(
        message,
        10
    );

    assert.deepEqual(
        history.map((entry) => ({
            messageId: entry.messageId,
            role: entry.role,
            authorId: entry.authorId,
        })),
        [
            { messageId: 'human-message', role: 'user', authorId: 'user-2' },
            {
                messageId: 'current-bot-message',
                role: 'assistant',
                authorId: 'current-bot',
            },
            { messageId: 'current-message', role: 'user', authorId: 'user-1' },
        ]
    );
});

test('buildChatRequestFromMessage sanitizes Discord mentions before backend input', async () => {
    const processor = createProcessor();
    const processorAccess = processor as unknown as ProcessorPrivateAccess;
    const originalRoster = runtimeConfig.personaRoster;
    const originalResolution = runtimeConfig.personaRosterResolution;
    const runtimeConfigMutable = runtimeConfig as unknown as {
        personaRoster: typeof runtimeConfig.personaRoster;
        personaRosterResolution: typeof runtimeConfig.personaRosterResolution;
    };
    runtimeConfigMutable.personaRoster = [
        {
            personaId: 'footnote',
            displayName: 'Footnote',
            discordUserId: 'bot-1',
            mentionAliases: ['footnote'],
        },
        {
            personaId: 'myuri',
            displayName: 'Myuri',
            discordUserId: '111',
            mentionAliases: ['myuri'],
        },
    ];
    runtimeConfigMutable.personaRosterResolution = 'complete';
    processorAccess.buildRawConversationHistory = async () => [
        { role: 'user', content: 'Previous message.' },
    ];

    try {
        const message = createChatBuildMessage() as unknown as {
            content: string;
            mentions: {
                users: {
                    values: () => Array<{
                        id: string;
                        username: string;
                    }>;
                };
            };
        };
        message.content = '<@111> please review this.';
        message.mentions.users.values = () => [
            { id: '111', username: 'myuri-bot' },
        ];

        const built = await processorAccess.buildChatRequestFromMessage(
            message,
            'Mentioned with a direct ping'
        );

        if (!built) {
            throw new Error('Expected chat request to be built');
        }

        assert.equal(
            built.request.latestUserInput,
            '@Myuri please review this.'
        );
        assert.doesNotMatch(built.request.latestUserInput, /<@!?111>/);
    } finally {
        runtimeConfigMutable.personaRoster = originalRoster;
        runtimeConfigMutable.personaRosterResolution = originalResolution;
    }
});

test('buildChatRequestFromMessage marks plaintext alias triggers as candidates', async () => {
    const processor = createProcessor();
    const processorAccess = processor as unknown as ProcessorPrivateAccess;
    processorAccess.buildRawConversationHistory = async () => [
        { role: 'user', content: 'Jordan said: "What changed?"' },
    ];

    const built = await processorAccess.buildChatRequestFromMessage(
        createChatBuildMessage(),
        'Mentioned by plaintext alias: ari'
    );

    if (!built) {
        throw new Error('Expected chat request to be built');
    }

    assert.equal(built.request.trigger.kind, 'alias_candidate');
    assert.deepEqual(built.request.trigger.addressing, {
        participants: [],
        resolution: 'complete',
        assistantMentioned: false,
        replyToAssistant: false,
        otherParticipantMentioned: false,
        replyToOtherParticipant: false,
    });
});

test('buildChatRequestFromMessage keeps incidental attachment messages as catchup', async () => {
    const processor = createProcessor();
    const processorAccess = processor as unknown as ProcessorPrivateAccess;
    processorAccess.buildRawConversationHistory = async () => [
        { role: 'user', content: 'Earlier channel context.' },
    ];
    const message = createChatBuildMessage() as unknown as {
        attachments: {
            size: number;
            map: (callback: (attachment: unknown) => unknown) => unknown[];
        };
    };
    message.attachments = {
        size: 1,
        map: (callback) => [
            callback({
                id: 'attachment-ambient',
                url: 'https://cdn.discordapp.com/attachments/123/596/ambient.txt',
                contentType: 'text/plain',
            }),
        ],
    };

    const built = await processorAccess.buildChatRequestFromMessage(
        message as never,
        ''
    );

    if (!built) {
        throw new Error('Expected chat request to be built');
    }

    assert.equal(built.request.trigger.kind, 'catchup');
    assert.deepEqual(built.request.attachments, [
        {
            kind: 'file',
            url: 'https://cdn.discordapp.com/attachments/123/596/ambient.txt',
            contentType: 'text/plain',
        },
    ]);
});

test('buildChatRequestFromMessage emits invoked for an explicit assistant mention even with other mentions', async () => {
    const processor = createProcessor();
    const processorAccess = processor as unknown as ProcessorPrivateAccess;
    processorAccess.buildRawConversationHistory = async () => [
        { role: 'user', content: 'Please answer this.' },
    ];

    const message = createChatBuildMessage() as unknown as {
        mentions: {
            users: {
                has: (id: string) => boolean;
                values: () => Array<{ id: string }>;
            };
            repliedUser: null;
        };
    };
    message.mentions.users.values = () => [{ id: 'bot-1' }, { id: 'human-2' }];
    message.mentions.users.has = (id) => id === 'bot-1';

    const built = await processorAccess.buildChatRequestFromMessage(
        message,
        'Mentioned by plaintext alias: footnote'
    );

    if (!built) {
        throw new Error('Expected chat request to be built');
    }

    assert.equal(built.request.trigger.kind, 'invoked');
    assert.deepEqual(built.request.trigger.addressing, {
        participants: [
            {
                kind: 'persona',
                relation: 'explicit_mention',
                personaId: 'footnote',
                displayName: 'Footnote',
            },
            {
                kind: 'unknown',
                relation: 'explicit_mention',
            },
        ],
        resolution: 'complete',
        assistantMentioned: true,
        replyToAssistant: false,
        otherParticipantMentioned: true,
        replyToOtherParticipant: false,
    });
});

test('buildChatRequestFromMessage marks a reply to another participant as an alias candidate', async () => {
    const processor = createProcessor();
    const processorAccess = processor as unknown as ProcessorPrivateAccess;
    processorAccess.buildRawConversationHistory = async () => [
        { role: 'user', content: 'Alice said: "Please check this."' },
    ];

    const message = createChatBuildMessage() as unknown as {
        guildId: string;
        channelId: string;
        reference: {
            messageId: string;
            guildId: string;
            channelId: string;
        };
        mentions: {
            users: {
                has: (id: string) => boolean;
                values: () => Array<{ id: string }>;
            };
            repliedUser: { id: string };
        };
    };
    message.reference = {
        messageId: 'alice-message',
        guildId: message.guildId,
        channelId: message.channelId,
    };
    message.mentions.repliedUser = { id: 'human-2' };

    const built = await processorAccess.buildChatRequestFromMessage(
        message,
        'Mentioned by plaintext alias: footnote'
    );

    if (!built) {
        throw new Error('Expected chat request to be built');
    }

    assert.equal(built.request.trigger.kind, 'alias_candidate');
    assert.deepEqual(built.request.trigger.addressing, {
        participants: [
            {
                kind: 'unknown',
                relation: 'reply',
            },
        ],
        resolution: 'complete',
        assistantMentioned: false,
        replyToAssistant: false,
        otherParticipantMentioned: false,
        replyToOtherParticipant: true,
    });
});

test('buildChatRequestFromMessage preserves an explicit assistant reply over other mentions', async () => {
    const processor = createProcessor();
    const processorAccess = processor as unknown as ProcessorPrivateAccess;
    processorAccess.buildRawConversationHistory = async () => [
        { role: 'user', content: 'Please check both of these.' },
    ];

    const message = createChatBuildMessage() as unknown as {
        guildId: string;
        channelId: string;
        reference: {
            messageId: string;
            guildId: string;
            channelId: string;
        };
        mentions: {
            users: {
                has: (id: string) => false;
                values: () => Array<{ id: string }>;
            };
            repliedUser: { id: string };
        };
    };
    message.reference = {
        messageId: 'bot-message',
        guildId: message.guildId,
        channelId: message.channelId,
    };
    message.mentions.users.values = () => [{ id: 'human-2' }];
    message.mentions.repliedUser = { id: 'bot-1' };

    const built = await processorAccess.buildChatRequestFromMessage(
        message,
        'Mentioned by plaintext alias: footnote'
    );

    if (!built) {
        throw new Error('Expected chat request to be built');
    }

    assert.equal(built.request.trigger.kind, 'invoked');
    assert.deepEqual(built.request.trigger.addressing, {
        participants: [
            {
                kind: 'unknown',
                relation: 'explicit_mention',
            },
            {
                kind: 'persona',
                relation: 'reply',
                personaId: 'footnote',
                displayName: 'Footnote',
            },
        ],
        resolution: 'complete',
        assistantMentioned: false,
        replyToAssistant: true,
        otherParticipantMentioned: true,
        replyToOtherParticipant: false,
    });
});
