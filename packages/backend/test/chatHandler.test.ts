/**
 * @description: Validates trusted-service auth and public CAPTCHA enforcement for /api/chat.
 * @footnote-scope: test
 * @footnote-module: ChatHandlerTests
 * @footnote-risk: medium - Missing tests could let internal auth bypass or public auth regress silently.
 * @footnote-ethics: medium - Chat auth controls abuse prevention and trusted service access.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import type {
    GenerationRequest,
    GenerationRuntime,
} from '@footnote/agent-runtime';
import type { ResponseMetadata } from '@footnote/contracts/policy';
import type { PostChatRequest } from '@footnote/contracts/web';
import { createMetadata } from './fixtures/responseMetadataFixture.js';
import { createChatHandler } from '../src/handlers/chat.js';
import { runtimeConfig } from '../src/config.js';
import type { RuntimeConfig } from '../src/config/types.js';
import { parseBooleanEnv } from '../src/config/parsers.js';
import type { CreateChatServiceOptions } from '../src/services/chatService.js';
import {
    createScopeOwnershipValidatorFromTenancyService,
    resolveExecutionContractTrustGraphRuntimeOptions,
    StubTrustGraphEvidenceAdapter,
    TrustGraphOwnershipValidationPolicy,
} from '../src/services/executionContractTrustGraph/index.js';
import { SimpleRateLimiter } from '../src/services/rateLimiter.js';
import { logger } from '../src/utils/logger.js';
import type { AccountSession } from '../src/services/accountAuth.js';
import { createInMemoryAccountStore } from '../src/storage/accounts/sqliteAccountStore.js';

type MutableEnv = NodeJS.ProcessEnv & {
    TURNSTILE_SECRET_KEY?: string;
    TURNSTILE_SITE_KEY?: string;
    TURNSTILE_ALLOWED_HOSTNAMES?: string;
    AGENT_API_TOKEN?: string;
    DISCORD_ADAPTER_API_TOKEN?: string;
    TRACE_API_TOKEN?: string;
    REFLECT_SERVICE_TOKEN?: string;
    REFLECT_SERVICE_RATE_LIMIT?: string;
    REFLECT_SERVICE_RATE_LIMIT_WINDOW_MS?: string;
};

const restoreTurnstileEnv = (
    env: MutableEnv,
    key:
        | 'TURNSTILE_SECRET_KEY'
        | 'TURNSTILE_SITE_KEY'
        | 'TURNSTILE_ALLOWED_HOSTNAMES',
    value: string | undefined
): void => {
    if (value === undefined) {
        delete env[key];
        return;
    }

    env[key] = value;
};

type TestServer = {
    close: () => Promise<void>;
    url: string;
};

type CreateTestServerOptions = {
    generationRuntime?: GenerationRuntime | null;
    responseText?: string;
    ipRateLimiter?: SimpleRateLimiter;
    sessionRateLimiter?: SimpleRateLimiter;
    serviceRateLimiter?: SimpleRateLimiter;
    executionContractTrustGraph?: CreateChatServiceOptions['executionContractTrustGraph'];
    accountAuthService?: Parameters<
        typeof createChatHandler
    >[0]['accountAuthService'];
    accountStore?: Parameters<typeof createChatHandler>[0]['accountStore'];
    storeTrace?: (metadata: ResponseMetadata) => Promise<void>;
    onGenerationRequest?: (request: GenerationRequest) => void;
    logRequest?: (
        req: http.IncomingMessage,
        res: http.ServerResponse,
        extra?: string
    ) => void;
};

const TEST_TIMESTAMP = new Date('2026-04-04T00:00:00.000Z').toISOString();

const createExecutionContractTrustGraphRuntimeConfig = (
    overrides: Partial<RuntimeConfig['executionContractTrustGraph']> = {}
): RuntimeConfig['executionContractTrustGraph'] => {
    const { adapter, ownership, ...rest } = overrides;

    return {
        enabled: true,
        killSwitchExternalRetrieval: false,
        policyId: 'chat_handler_runtime_policy',
        timeoutMs: 100,
        maxCalls: 1,
        adapter: {
            mode: 'none',
            baseUrl: null,
            apiToken: null,
            workspaceRef: null,
            targets: [],
            graphRagLimits: {
                maxQueryChars: 8000,
                entityLimit: 50,
                tripleLimit: 30,
                maxSubgraphSize: 1000,
                maxPathLength: 2,
                maxResponseChars: 12000,
                maxSources: 20,
                maxSourceUriChars: 2048,
                maxSourceTitleChars: 512,
            },
            stubMode: 'success',
            ...(adapter ?? {}),
        },
        ownership: {
            bindingMode: 'none',
            validatorId: 'backend_tenancy_http_v1',
            endpointUrl: null,
            apiToken: null,
            ...(ownership ?? {}),
        },
        ...rest,
    };
};

const createChatRequest = (
    overrides: Partial<PostChatRequest> = {}
): PostChatRequest => ({
    surface: 'discord',
    trigger: { kind: 'direct' },
    latestUserInput: 'What changed?',
    conversation: [
        {
            role: 'user',
            content: 'What changed?',
        },
    ],
    capabilities: {
        canReact: true,
        canGenerateImages: true,
        canUseTts: true,
    },
    ...overrides,
});

const createTestServer = (
    options: CreateTestServerOptions = {}
): Promise<TestServer> =>
    new Promise((resolve) => {
        // Keep tests deterministic when they mutate process.env after runtimeConfig
        // has already been initialized at import time.
        const mutableRuntimeConfig = runtimeConfig as typeof runtimeConfig;
        mutableRuntimeConfig.trace.apiToken =
            process.env.TRACE_API_TOKEN?.trim() || null;
        mutableRuntimeConfig.agent.apiToken =
            process.env.AGENT_API_TOKEN?.trim() || null;
        mutableRuntimeConfig.reflect.serviceToken =
            process.env.REFLECT_SERVICE_TOKEN?.trim() || null;
        mutableRuntimeConfig.discordAdapter.apiToken =
            process.env.DISCORD_ADAPTER_API_TOKEN?.trim() || null;
        mutableRuntimeConfig.turnstile.secretKey =
            process.env.TURNSTILE_SECRET_KEY?.trim() || null;
        mutableRuntimeConfig.turnstile.siteKey =
            process.env.TURNSTILE_SITE_KEY?.trim() || null;
        mutableRuntimeConfig.turnstile.allowedHostnames = (
            process.env.TURNSTILE_ALLOWED_HOSTNAMES || ''
        )
            .split(',')
            .map((entry) => entry.trim())
            .filter((entry) => entry.length > 0);
        mutableRuntimeConfig.server.trustProxy = parseBooleanEnv(
            process.env.WEB_TRUST_PROXY,
            false
        );

        const serviceRateLimit = Number.parseInt(
            process.env.REFLECT_SERVICE_RATE_LIMIT || '30',
            10
        );
        const serviceRateLimitWindowMs = Number.parseInt(
            process.env.REFLECT_SERVICE_RATE_LIMIT_WINDOW_MS || '60000',
            10
        );
        const executionContractTrustGraph =
            options.executionContractTrustGraph === undefined
                ? undefined
                : {
                      ...options.executionContractTrustGraph,
                      targets: options.executionContractTrustGraph.targets ?? [
                          {
                              id: 'test-target',
                              flow: 'test-flow',
                              collection: 'test-collection',
                              description: 'Neutral test retrieval target.',
                          },
                      ],
                  };
        const plannerTargetIds =
            executionContractTrustGraph?.targets?.[0]?.id !== undefined
                ? [executionContractTrustGraph.targets[0].id]
                : [];
        const generationRuntime =
            options.generationRuntime !== undefined
                ? options.generationRuntime
                : ({
                      kind: 'test-runtime',
                      async generate(request: GenerationRequest) {
                          options.onGenerationRequest?.(request);
                          const isPlannerRequest = request.messages.some(
                              (message) =>
                                  message.content.includes(
                                      'Planner request summary:'
                                  )
                          );
                          if (isPlannerRequest) {
                              return {
                                  text: JSON.stringify({
                                      action: 'message',
                                      modality: 'text',
                                      requestedCapabilityProfile:
                                          'balanced-general',
                                      safetyTier: 'Low',
                                      reasoning: 'The request expects a reply.',
                                      ...(plannerTargetIds.length > 0 && {
                                          trustGraphTargetIds: plannerTargetIds,
                                      }),
                                      generation: {
                                          reasoningEffort: 'low',
                                          verbosity: 'low',
                                          temperament: {
                                              tightness: 4,
                                              rationale: 3,
                                              attribution: 4,
                                              caution: 3,
                                              extent: 3,
                                          },
                                      },
                                  }),
                                  model: 'gpt-5-mini',
                              };
                          }

                          return {
                              text: options.responseText ?? 'service response',
                              model: 'gpt-5-mini',
                              provenance: 'Inferred',
                              citations: [],
                          };
                      },
                  } satisfies GenerationRuntime);

        const handler = createChatHandler({
            generationRuntime,
            ipRateLimiter:
                options.ipRateLimiter ??
                new SimpleRateLimiter({ limit: 5, window: 60000 }),
            sessionRateLimiter:
                options.sessionRateLimiter ??
                new SimpleRateLimiter({
                    limit: 5,
                    window: 60000,
                }),
            serviceRateLimiter:
                options.serviceRateLimiter ??
                new SimpleRateLimiter({
                    limit: serviceRateLimit,
                    window: serviceRateLimitWindowMs,
                }),
            storeTrace: options.storeTrace ?? (async () => undefined),
            logRequest: options.logRequest ?? (() => undefined),
            buildResponseMetadata: () => createMetadata(),
            maxChatBodyBytes: 20000,
            executionContractTrustGraph,
            accountAuthService: options.accountAuthService,
            accountStore: options.accountStore,
        });

        const server = http.createServer((req, res) => {
            void handler(req, res);
        });

        server.listen(0, '127.0.0.1', () => {
            const address = server.address();
            assert.ok(address && typeof address === 'object');
            resolve({
                url: `http://127.0.0.1:${address.port}`,
                close: () =>
                    new Promise((closeResolve, closeReject) => {
                        server.close((error) => {
                            if (error) {
                                closeReject(error);
                                return;
                            }
                            closeResolve();
                        });
                    }),
            });
        });
    });

test('ordinary Discord chat accepts a user ID in its surface context', async () => {
    const env = process.env as MutableEnv;
    const previousTraceToken = env.TRACE_API_TOKEN;
    const previousTurnstileSecret = env.TURNSTILE_SECRET_KEY;
    const previousTurnstileSite = env.TURNSTILE_SITE_KEY;
    const discordUserId = '12345678901234567';
    const generationSignals: AbortSignal[] = [];
    env.TRACE_API_TOKEN = 'trace-secret';
    env.TURNSTILE_SECRET_KEY = 'turnstile-secret';
    env.TURNSTILE_SITE_KEY = 'turnstile-site';

    const server = await createTestServer({
        onGenerationRequest: (request) => {
            if (request.signal !== undefined) {
                generationSignals.push(request.signal);
            }
        },
    });
    try {
        const response = await fetch(`${server.url}/api/chat`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-Trace-Token': 'trace-secret',
            },
            body: JSON.stringify(
                createChatRequest({
                    surfaceContext: { userId: discordUserId },
                })
            ),
        });

        assert.equal(response.status, 200);
        assert.ok(generationSignals.length > 0);
        assert.ok(generationSignals.every((signal) => !signal.aborted));
    } finally {
        await server.close();
        env.TRACE_API_TOKEN = previousTraceToken;
        env.TURNSTILE_SECRET_KEY = previousTurnstileSecret;
        env.TURNSTILE_SITE_KEY = previousTurnstileSite;
    }
});

test('Discord text attachment reads require the dedicated adapter credential and an explicit invocation trigger', async () => {
    const env = process.env as MutableEnv;
    const previousTraceToken = env.TRACE_API_TOKEN;
    const previousAgentToken = env.AGENT_API_TOKEN;
    const previousDiscordAdapterToken = env.DISCORD_ADAPTER_API_TOKEN;
    const previousReflectServiceToken = env.REFLECT_SERVICE_TOKEN;
    const previousTurnstileSecret = env.TURNSTILE_SECRET_KEY;
    const previousTurnstileSite = env.TURNSTILE_SITE_KEY;
    const originalFetch = globalThis.fetch;
    const attachmentUrl =
        'https://cdn.discordapp.com/attachments/123/499/meeting-notes.txt';
    const attachmentText = 'x'.repeat(13 * 1024 + 1);
    assert.equal(Buffer.byteLength(attachmentText), 13 * 1024 + 1);
    let attachmentFetchCalls = 0;
    const generationRequests: GenerationRequest[] = [];

    env.TRACE_API_TOKEN = 'trace-secret';
    env.AGENT_API_TOKEN = 'agent-secret';
    env.DISCORD_ADAPTER_API_TOKEN = 'discord-adapter-secret';
    env.REFLECT_SERVICE_TOKEN = 'service-secret';
    delete env.TURNSTILE_SECRET_KEY;
    delete env.TURNSTILE_SITE_KEY;
    globalThis.fetch = async (input, init) => {
        const requestedUrl =
            input instanceof URL
                ? input
                : new URL(typeof input === 'string' ? input : input.url);
        if (requestedUrl.hostname === 'cdn.discordapp.com') {
            attachmentFetchCalls += 1;
            return new Response(attachmentText, {
                headers: { 'content-type': 'text/plain; charset=utf-8' },
            });
        }
        return originalFetch(input, init);
    };

    const server = await createTestServer({
        onGenerationRequest: (request) => generationRequests.push(request),
    });
    const attachmentRequest = (
        triggerKind: PostChatRequest['trigger']['kind']
    ) =>
        JSON.stringify(
            createChatRequest({
                surface: 'discord',
                trigger: {
                    kind: triggerKind,
                    ...(triggerKind === 'invoked' && {
                        addressing: {
                            participants: [
                                {
                                    kind: 'persona' as const,
                                    relation: 'explicit_mention' as const,
                                    personaId: 'footnote',
                                    displayName: 'Footnote',
                                },
                            ],
                            resolution: 'complete' as const,
                            assistantMentioned: true,
                            replyToAssistant: false,
                            otherParticipantMentioned: false,
                            replyToOtherParticipant: false,
                        },
                    }),
                },
                attachments: [
                    {
                        kind: 'file',
                        url: attachmentUrl,
                        contentType: 'text/plain',
                    },
                ],
            })
        );
    const publicBody = attachmentRequest('direct');

    try {
        const publicResponse = await originalFetch(`${server.url}/api/chat`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: publicBody,
        });
        assert.equal(publicResponse.status, 200);
        assert.equal(attachmentFetchCalls, 0);
        assert.equal(
            generationRequests.some((request) =>
                JSON.stringify(request.messages).includes(attachmentText)
            ),
            false
        );

        const traceTokenResponse = await originalFetch(
            `${server.url}/api/chat`,
            {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'X-Trace-Token': 'trace-secret',
                },
                body: attachmentRequest('submit'),
            }
        );
        assert.equal(traceTokenResponse.status, 200);
        assert.equal(attachmentFetchCalls, 0);

        const agentTokenResponse = await originalFetch(
            `${server.url}/api/chat`,
            {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'X-Agent-Token': 'agent-secret',
                },
                body: attachmentRequest('invoked'),
            }
        );
        assert.equal(agentTokenResponse.status, 200);
        assert.equal(attachmentFetchCalls, 0);

        const reflectServiceResponse = await originalFetch(
            `${server.url}/api/chat`,
            {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'X-Service-Token': 'service-secret',
                },
                body: attachmentRequest('submit'),
            }
        );
        assert.equal(reflectServiceResponse.status, 200);
        assert.equal(attachmentFetchCalls, 0);

        const adapterResponse = await originalFetch(`${server.url}/api/chat`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-Discord-Adapter-Token': 'discord-adapter-secret',
                'X-Trace-Token': 'trace-secret',
            },
            body: attachmentRequest('submit'),
        });
        assert.equal(adapterResponse.status, 200);
        assert.equal(attachmentFetchCalls, 1);
        assert.equal(
            generationRequests.some((request) =>
                JSON.stringify(request.messages).includes(attachmentText)
            ),
            true
        );

        for (const triggerKind of [
            'direct',
            'alias_candidate',
            'catchup',
        ] as const) {
            const generationRequestStart = generationRequests.length;
            const ambientResponse = await originalFetch(
                `${server.url}/api/chat`,
                {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        'X-Trace-Token': 'trace-secret',
                    },
                    body: attachmentRequest(triggerKind),
                }
            );
            assert.equal(ambientResponse.status, 200);
            assert.equal(attachmentFetchCalls, 1);
            assert.equal(
                generationRequests
                    .slice(generationRequestStart)
                    .some((request) =>
                        JSON.stringify(request.messages).includes(
                            attachmentText
                        )
                    ),
                false,
                `${triggerKind} requests must not receive attachment text`
            );
        }

        const invokedRequestStart = generationRequests.length;
        const invokedResponse = await originalFetch(`${server.url}/api/chat`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-Discord-Adapter-Token': 'discord-adapter-secret',
                'X-Trace-Token': 'trace-secret',
            },
            body: attachmentRequest('invoked'),
        });
        assert.equal(invokedResponse.status, 200);
        assert.equal(attachmentFetchCalls, 2);
        assert.equal(
            generationRequests
                .slice(invokedRequestStart)
                .some((request) =>
                    JSON.stringify(request.messages).includes(attachmentText)
                ),
            true
        );

        const trustedWebResponse = await originalFetch(
            `${server.url}/api/chat`,
            {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'X-Trace-Token': 'trace-secret',
                },
                body: JSON.stringify(
                    createChatRequest({
                        surface: 'web',
                        trigger: { kind: 'submit' },
                        attachments: [
                            {
                                kind: 'file',
                                url: attachmentUrl,
                                contentType: 'text/plain',
                            },
                        ],
                    })
                ),
            }
        );
        assert.equal(trustedWebResponse.status, 200);
        assert.equal(attachmentFetchCalls, 2);
    } finally {
        globalThis.fetch = originalFetch;
        await server.close();
        if (previousTraceToken === undefined) delete env.TRACE_API_TOKEN;
        else env.TRACE_API_TOKEN = previousTraceToken;
        if (previousAgentToken === undefined) delete env.AGENT_API_TOKEN;
        else env.AGENT_API_TOKEN = previousAgentToken;
        if (previousDiscordAdapterToken === undefined)
            delete env.DISCORD_ADAPTER_API_TOKEN;
        else env.DISCORD_ADAPTER_API_TOKEN = previousDiscordAdapterToken;
        if (previousReflectServiceToken === undefined)
            delete env.REFLECT_SERVICE_TOKEN;
        else env.REFLECT_SERVICE_TOKEN = previousReflectServiceToken;
        restoreTurnstileEnv(
            env,
            'TURNSTILE_SECRET_KEY',
            previousTurnstileSecret
        );
        restoreTurnstileEnv(env, 'TURNSTILE_SITE_KEY', previousTurnstileSite);
    }
});

test('chat cancellation reaches provider generation after the client disconnects', async () => {
    const env = process.env as MutableEnv;
    const previousTraceToken = env.TRACE_API_TOKEN;
    env.TRACE_API_TOKEN = 'trace-secret';

    let resolveGenerationStarted: ((signal: AbortSignal) => void) | undefined;
    let generationCalls = 0;
    const generationStarted = new Promise<AbortSignal>((resolve) => {
        resolveGenerationStarted = resolve;
    });
    const server = await createTestServer({
        generationRuntime: {
            kind: 'test-runtime',
            generate: (request) => {
                generationCalls += 1;
                assert.ok(request.signal);
                resolveGenerationStarted?.(request.signal);
                return new Promise((_resolve, reject) => {
                    request.signal?.addEventListener(
                        'abort',
                        () =>
                            reject(
                                Object.assign(new Error('aborted'), {
                                    name: 'AbortError',
                                })
                            ),
                        { once: true }
                    );
                });
            },
        },
    });
    const body = JSON.stringify(
        createChatRequest({ surface: 'web', trigger: { kind: 'submit' } })
    );
    const request = http.request(`${server.url}/api/chat`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(body),
            'X-Trace-Token': 'trace-secret',
        },
    });
    request.on('error', () => undefined);

    try {
        request.end(body);
        const signal = await generationStarted;
        request.destroy();
        if (signal.aborted) {
            assert.equal(signal.aborted, true);
        } else {
            await new Promise<void>((resolve, reject) => {
                const timeout = setTimeout(
                    () => reject(new Error('request signal was not aborted')),
                    2_000
                );
                signal.addEventListener(
                    'abort',
                    () => {
                        clearTimeout(timeout);
                        resolve();
                    },
                    { once: true }
                );
            });
        }
        assert.equal(signal.aborted, true);
        assert.equal(generationCalls, 1);
    } finally {
        request.destroy();
        await server.close();
        env.TRACE_API_TOKEN = previousTraceToken;
    }
});

test('chat disconnect hides a non-cancellable completed planner result without rewriting its usage', async () => {
    const env = process.env as MutableEnv;
    const previousTraceToken = env.TRACE_API_TOKEN;
    const originalInfo = logger.info;
    env.TRACE_API_TOKEN = 'trace-secret';

    let resolveGenerationStarted: ((signal: AbortSignal) => void) | undefined;
    let finishGeneration:
        | ((result: Awaited<ReturnType<GenerationRuntime['generate']>>) => void)
        | undefined;
    let generationCalls = 0;
    let responseDelivered = false;
    let storedMetadata: ResponseMetadata | undefined;
    let resolveUsageRecorded: (() => void) | undefined;
    const generationStarted = new Promise<AbortSignal>((resolve) => {
        resolveGenerationStarted = resolve;
    });
    const usageRecorded = new Promise<void>((resolve) => {
        resolveUsageRecorded = resolve;
    });
    const costRecords: Array<Record<string, unknown>> = [];
    logger.info = ((message: unknown) => {
        if (typeof message === 'string') {
            try {
                const record: unknown = JSON.parse(message);
                if (
                    typeof record === 'object' &&
                    record !== null &&
                    'event' in record &&
                    record.event === 'backend_llm_cost'
                ) {
                    costRecords.push(record as Record<string, unknown>);
                    resolveUsageRecorded?.();
                }
            } catch {
                // Other human-readable log messages are not usage records.
            }
        }
    }) as unknown as typeof logger.info;

    const server = await createTestServer({
        storeTrace: async (metadata) => {
            storedMetadata = metadata;
        },
        generationRuntime: {
            kind: 'test-runtime',
            generate: (request) => {
                generationCalls += 1;
                assert.ok(request.signal);
                resolveGenerationStarted?.(request.signal);
                // This fixture deliberately ignores the AbortSignal and returns normally.
                return new Promise((resolve) => {
                    finishGeneration = resolve;
                });
            },
        },
    });
    const body = JSON.stringify(
        createChatRequest({ surface: 'web', trigger: { kind: 'submit' } })
    );
    const request = http.request(`${server.url}/api/chat`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(body),
            'X-Trace-Token': 'trace-secret',
        },
    });
    request.on('response', () => {
        responseDelivered = true;
    });
    request.on('error', () => undefined);

    try {
        request.end(body);
        const signal = await generationStarted;
        request.destroy();
        if (!signal.aborted) {
            await new Promise<void>((resolve, reject) => {
                const timeout = setTimeout(
                    () => reject(new Error('request signal was not aborted')),
                    2_000
                );
                signal.addEventListener(
                    'abort',
                    () => {
                        clearTimeout(timeout);
                        resolve();
                    },
                    { once: true }
                );
            });
        }
        assert.equal(signal.aborted, true);

        finishGeneration?.({
            text: JSON.stringify({
                action: 'message',
                modality: 'text',
                requestedCapabilityProfile: 'balanced-general',
                safetyTier: 'Low',
                reasoning: 'The request expects a reply.',
                generation: {
                    reasoningEffort: 'low',
                    verbosity: 'low',
                    temperament: {
                        tightness: 4,
                        rationale: 3,
                        attribution: 4,
                        caution: 3,
                        extent: 3,
                    },
                },
            }),
            model: 'gpt-5-mini',
            usage: {
                promptTokens: 17,
                completionTokens: 9,
                totalTokens: 26,
            },
        });

        await usageRecorded;
        assert.equal(generationCalls, 1);
        assert.equal(responseDelivered, false);
        assert.equal(costRecords.length, 1);
        assert.equal(costRecords[0]?.feature, 'chat_planner');
        assert.equal(costRecords[0]?.promptTokens, 17);
        assert.equal(costRecords[0]?.completionTokens, 9);
        assert.equal(costRecords[0]?.totalTokens, 26);
    } finally {
        request.destroy();
        await server.close();
        logger.info = originalInfo;
        env.TRACE_API_TOKEN = previousTraceToken;
    }
    assert.ok(storedMetadata);
    // Usage is recorded above, but this interrupted path has no WorkflowRecord to assign a Run/Step status.
    assert.equal(storedMetadata.workflow, undefined);
});

test('validated account memories reach generation and session lookup failures fail open', async () => {
    const env = process.env as MutableEnv;
    const previousTraceToken = env.TRACE_API_TOKEN;
    env.TRACE_API_TOKEN = 'trace-secret';

    const accountStore = createInMemoryAccountStore();
    const account = accountStore.resolveOrCreateAccount({
        issuer: 'https://issuer.example',
        subject: 'memory-owner',
    });
    accountStore.addMemory(account.id, 'I prefer short answers.');
    const session: AccountSession = {
        sessionId: 'validated-session',
        accountId: account.id,
        isAdministrator: false,
        principal: {
            issuer: 'https://issuer.example',
            subject: 'memory-owner',
            displayName: null,
        },
        csrfToken: 'csrf',
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
    };
    const authService = {
        enabled: true,
        startLogin: async () => ({
            ok: false as const,
            reason: 'disabled' as const,
        }),
        completeLogin: async () => ({
            ok: false as const,
            reason: 'disabled' as const,
        }),
        getSession: (sessionId: string) =>
            sessionId === session.sessionId ? session : null,
        clearSession: () => true,
        invalidateAccountSessions: () => undefined,
        beginAccountDeletion: () => undefined,
        finishAccountDeletion: () => undefined,
        findAccountByDiscordUserId: () => null,
    } satisfies NonNullable<
        Parameters<typeof createChatHandler>[0]['accountAuthService']
    >;
    const generationRequests: GenerationRequest[] = [];
    const server = await createTestServer({
        accountAuthService: authService,
        accountStore,
        onGenerationRequest: (request) => generationRequests.push(request),
    });
    try {
        const response = await fetch(`${server.url}/api/chat`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-Trace-Token': 'trace-secret',
                Cookie: 'footnote_account_session=validated-session',
            },
            body: JSON.stringify(
                createChatRequest({
                    surface: 'web',
                    trigger: { kind: 'submit' },
                })
            ),
        });

        assert.equal(response.status, 200);
        const memoryMessage = generationRequests
            .flatMap((request) => request.messages)
            .find((message) =>
                message.content.includes('I prefer short answers.')
            );
        assert.equal(memoryMessage?.role, 'user');
    } finally {
        await server.close();
    }

    const brokenAuthService = {
        ...authService,
        getSession: () => {
            throw new Error('session lookup details');
        },
    } satisfies NonNullable<
        Parameters<typeof createChatHandler>[0]['accountAuthService']
    >;
    const failOpenRequests: GenerationRequest[] = [];
    const failOpenServer = await createTestServer({
        accountAuthService: brokenAuthService,
        accountStore,
        onGenerationRequest: (request) => failOpenRequests.push(request),
    });
    try {
        const response = await fetch(`${failOpenServer.url}/api/chat`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-Trace-Token': 'trace-secret',
                Cookie: 'footnote_account_session=validated-session',
            },
            body: JSON.stringify(
                createChatRequest({
                    surface: 'web',
                    trigger: { kind: 'submit' },
                })
            ),
        });

        assert.equal(response.status, 200);
        assert.equal(
            failOpenRequests
                .flatMap((request) => request.messages)
                .some((message) =>
                    message.content.includes('I prefer short answers.')
                ),
            false
        );
    } finally {
        await failOpenServer.close();
        env.TRACE_API_TOKEN = previousTraceToken;
    }
});

test('chat accepts trusted service calls with x-trace-token and no turnstile token', async () => {
    const env = process.env as MutableEnv;
    const previousTraceToken = env.TRACE_API_TOKEN;
    const previousTurnstileSecret = env.TURNSTILE_SECRET_KEY;
    const previousTurnstileSite = env.TURNSTILE_SITE_KEY;

    env.TRACE_API_TOKEN = 'trace-secret';
    env.TURNSTILE_SECRET_KEY = 'turnstile-secret';
    env.TURNSTILE_SITE_KEY = 'turnstile-site';

    const server = await createTestServer({
        responseText: 'Ari: service response',
    });

    try {
        const response = await fetch(`${server.url}/api/chat`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-Trace-Token': 'trace-secret',
            },
            body: JSON.stringify(
                createChatRequest({
                    assistantIdentity: {
                        displayName: 'Ari Vendor',
                        mentionAliases: ['Ari'],
                    },
                })
            ),
        });

        assert.equal(response.status, 200);
        const payload = (await response.json()) as {
            action: string;
            message: string;
            modality: string;
            metadata: ResponseMetadata;
        };
        assert.equal(payload.action, 'message');
        assert.equal(payload.message, 'service response');
        assert.equal(payload.metadata.responseId, 'chat_test_response');
    } finally {
        await server.close();
        env.TRACE_API_TOKEN = previousTraceToken;
        env.TURNSTILE_SECRET_KEY = previousTurnstileSecret;
        env.TURNSTILE_SITE_KEY = previousTurnstileSite;
    }
});

test('chat accepts trusted agent calls through the shared endpoint', async () => {
    const env = process.env as MutableEnv;
    const previousAgentToken = env.AGENT_API_TOKEN;
    const previousTurnstileSecret = env.TURNSTILE_SECRET_KEY;
    const previousTurnstileSite = env.TURNSTILE_SITE_KEY;

    env.AGENT_API_TOKEN = 'agent-secret';
    env.TURNSTILE_SECRET_KEY = 'turnstile-secret';
    env.TURNSTILE_SITE_KEY = 'turnstile-site';

    try {
        const server = await createTestServer({
            responseText: 'agent response',
        });

        try {
            const response = await fetch(`${server.url}/api/chat`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'X-Agent-Token': 'agent-secret',
                },
                body: JSON.stringify(
                    createChatRequest({
                        surface: 'web',
                        trigger: { kind: 'submit' },
                    })
                ),
            });

            assert.equal(response.status, 200);
            const payload = (await response.json()) as {
                action: string;
                message: string;
            };
            assert.equal(payload.action, 'message');
            assert.equal(payload.message, 'agent response');
        } finally {
            await server.close();
        }
    } finally {
        env.AGENT_API_TOKEN = previousAgentToken;
        env.TURNSTILE_SECRET_KEY = previousTurnstileSecret;
        env.TURNSTILE_SITE_KEY = previousTurnstileSite;
    }
});

test('chat rejects public calls without service token or turnstile token', async () => {
    const env = process.env as MutableEnv;
    const previousTraceToken = env.TRACE_API_TOKEN;
    const previousTurnstileSecret = env.TURNSTILE_SECRET_KEY;
    const previousTurnstileSite = env.TURNSTILE_SITE_KEY;

    env.TRACE_API_TOKEN = 'trace-secret';
    env.TURNSTILE_SECRET_KEY = 'turnstile-secret';
    env.TURNSTILE_SITE_KEY = 'turnstile-site';

    const server = await createTestServer();

    try {
        const response = await fetch(`${server.url}/api/chat`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
            },
            body: JSON.stringify(createChatRequest()),
        });

        assert.equal(response.status, 403);
        const payload = (await response.json()) as {
            error: string;
            details: string;
        };
        assert.equal(payload.error, 'CAPTCHA verification failed');
        assert.equal(payload.details, 'Missing turnstile token');
    } finally {
        await server.close();
        env.TRACE_API_TOKEN = previousTraceToken;
        env.TURNSTILE_SECRET_KEY = previousTurnstileSecret;
        env.TURNSTILE_SITE_KEY = previousTurnstileSite;
    }
});

test('chat constrains web requests to message actions', async () => {
    const env = process.env as MutableEnv;
    const previousTraceToken = env.TRACE_API_TOKEN;
    const previousTurnstileSecret = env.TURNSTILE_SECRET_KEY;
    const previousTurnstileSite = env.TURNSTILE_SITE_KEY;

    env.TRACE_API_TOKEN = 'trace-secret';
    env.TURNSTILE_SECRET_KEY = 'turnstile-secret';
    env.TURNSTILE_SITE_KEY = 'turnstile-site';

    const server = await createTestServer();

    try {
        const response = await fetch(`${server.url}/api/chat`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-Trace-Token': 'trace-secret',
            },
            body: JSON.stringify(
                createChatRequest({
                    surface: 'web',
                    trigger: { kind: 'submit' },
                    capabilities: {
                        canReact: false,
                        canGenerateImages: false,
                        canUseTts: false,
                    },
                })
            ),
        });

        assert.equal(response.status, 200);
        const payload = (await response.json()) as {
            action: string;
            metadata: ResponseMetadata;
        };
        assert.equal(payload.action, 'message');
        assert.equal(payload.metadata.responseId, 'chat_test_response');
    } finally {
        await server.close();
        env.TRACE_API_TOKEN = previousTraceToken;
        env.TURNSTILE_SECRET_KEY = previousTurnstileSecret;
        env.TURNSTILE_SITE_KEY = previousTurnstileSite;
    }
});

test('chat returns provider_unavailable when generation runtime is not configured', async () => {
    const env = process.env as MutableEnv;
    const previousTraceToken = env.TRACE_API_TOKEN;
    const previousTurnstileSecret = env.TURNSTILE_SECRET_KEY;
    const previousTurnstileSite = env.TURNSTILE_SITE_KEY;

    env.TRACE_API_TOKEN = 'trace-secret';
    env.TURNSTILE_SECRET_KEY = 'turnstile-secret';
    env.TURNSTILE_SITE_KEY = 'turnstile-site';

    const server = await createTestServer({
        generationRuntime: null,
    });

    try {
        const response = await fetch(`${server.url}/api/chat`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-Trace-Token': 'trace-secret',
            },
            body: JSON.stringify(createChatRequest()),
        });

        assert.equal(response.status, 503);
        const payload = (await response.json()) as {
            error: string;
            details?: string;
        };
        assert.equal(payload.error, 'Generation provider unavailable');
        assert.equal(payload.details, 'provider_unavailable');
    } finally {
        await server.close();
        env.TRACE_API_TOKEN = previousTraceToken;
        env.TURNSTILE_SECRET_KEY = previousTurnstileSecret;
        env.TURNSTILE_SITE_KEY = previousTurnstileSite;
    }
});

test('chat service requests use a separate service rate limiter bucket', async () => {
    const env = process.env as MutableEnv;
    const previousServiceToken = env.REFLECT_SERVICE_TOKEN;
    const previousServiceLimit = env.REFLECT_SERVICE_RATE_LIMIT;
    const previousServiceWindow = env.REFLECT_SERVICE_RATE_LIMIT_WINDOW_MS;
    const previousTurnstileSecret = env.TURNSTILE_SECRET_KEY;
    const previousTurnstileSite = env.TURNSTILE_SITE_KEY;

    env.REFLECT_SERVICE_TOKEN = 'service-secret';
    env.REFLECT_SERVICE_RATE_LIMIT = '1';
    env.REFLECT_SERVICE_RATE_LIMIT_WINDOW_MS = '60000';
    env.TURNSTILE_SECRET_KEY = 'turnstile-secret';
    env.TURNSTILE_SITE_KEY = 'turnstile-site';

    const server = await createTestServer();

    try {
        const firstResponse = await fetch(`${server.url}/api/chat`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-Service-Token': 'service-secret',
            },
            body: JSON.stringify(
                createChatRequest({
                    latestUserInput: 'first request',
                    conversation: [{ role: 'user', content: 'first request' }],
                })
            ),
        });
        assert.equal(firstResponse.status, 200);

        const secondResponse = await fetch(`${server.url}/api/chat`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-Service-Token': 'service-secret',
            },
            body: JSON.stringify(
                createChatRequest({
                    latestUserInput: 'second request',
                    conversation: [{ role: 'user', content: 'second request' }],
                })
            ),
        });
        assert.equal(secondResponse.status, 429);
        const payload = (await secondResponse.json()) as {
            error: string;
        };
        assert.equal(payload.error, 'Too many requests from this service');
    } finally {
        await server.close();
        env.REFLECT_SERVICE_TOKEN = previousServiceToken;
        env.REFLECT_SERVICE_RATE_LIMIT = previousServiceLimit;
        env.REFLECT_SERVICE_RATE_LIMIT_WINDOW_MS = previousServiceWindow;
        env.TURNSTILE_SECRET_KEY = previousTurnstileSecret;
        env.TURNSTILE_SITE_KEY = previousTurnstileSite;
    }
});

test('chat trusted service requests stay in one bucket even if client IP changes', async () => {
    const env = process.env as MutableEnv;
    const previousServiceToken = env.REFLECT_SERVICE_TOKEN;
    const previousServiceLimit = env.REFLECT_SERVICE_RATE_LIMIT;
    const previousServiceWindow = env.REFLECT_SERVICE_RATE_LIMIT_WINDOW_MS;
    const previousTurnstileSecret = env.TURNSTILE_SECRET_KEY;
    const previousTurnstileSite = env.TURNSTILE_SITE_KEY;
    const previousTrustProxy = process.env.WEB_TRUST_PROXY;

    env.REFLECT_SERVICE_TOKEN = 'service-secret';
    env.REFLECT_SERVICE_RATE_LIMIT = '1';
    env.REFLECT_SERVICE_RATE_LIMIT_WINDOW_MS = '60000';
    env.TURNSTILE_SECRET_KEY = 'turnstile-secret';
    env.TURNSTILE_SITE_KEY = 'turnstile-site';
    process.env.WEB_TRUST_PROXY = 'true';

    const server = await createTestServer();

    try {
        const firstResponse = await fetch(`${server.url}/api/chat`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-Service-Token': 'service-secret',
                'X-Forwarded-For': '203.0.113.10',
            },
            body: JSON.stringify(
                createChatRequest({
                    latestUserInput: 'first request',
                    conversation: [{ role: 'user', content: 'first request' }],
                })
            ),
        });
        assert.equal(firstResponse.status, 200);

        const secondResponse = await fetch(`${server.url}/api/chat`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-Service-Token': 'service-secret',
                'X-Forwarded-For': '203.0.113.99',
            },
            body: JSON.stringify(
                createChatRequest({
                    latestUserInput: 'second request',
                    conversation: [{ role: 'user', content: 'second request' }],
                })
            ),
        });
        assert.equal(secondResponse.status, 429);
        const payload = (await secondResponse.json()) as {
            error: string;
        };
        assert.equal(payload.error, 'Too many requests from this service');
    } finally {
        await server.close();
        env.REFLECT_SERVICE_TOKEN = previousServiceToken;
        env.REFLECT_SERVICE_RATE_LIMIT = previousServiceLimit;
        env.REFLECT_SERVICE_RATE_LIMIT_WINDOW_MS = previousServiceWindow;
        env.TURNSTILE_SECRET_KEY = previousTurnstileSecret;
        env.TURNSTILE_SITE_KEY = previousTurnstileSite;
        process.env.WEB_TRUST_PROXY = previousTrustProxy;
    }
});

test('chat does not expose raw upstream error details to clients', async () => {
    const env = process.env as MutableEnv;
    const previousTraceToken = env.TRACE_API_TOKEN;
    const previousTurnstileSecret = env.TURNSTILE_SECRET_KEY;
    const previousTurnstileSite = env.TURNSTILE_SITE_KEY;

    env.TRACE_API_TOKEN = 'trace-secret';
    env.TURNSTILE_SECRET_KEY = 'turnstile-secret';
    env.TURNSTILE_SITE_KEY = 'turnstile-site';

    const server = await createTestServer({
        generationRuntime: {
            kind: 'test-runtime',
            async generate(request) {
                const isPlannerRequest = request.messages.some((message) =>
                    message.content.includes('Planner request summary:')
                );
                if (isPlannerRequest) {
                    return {
                        text: '{"action":"message","modality":"text","requestedCapabilityProfile":"balanced-general","safetyTier":"Low","reasoning":"The request expects a reply.","generation":{"reasoningEffort":"low","verbosity":"low","temperament":{"tightness":4,"rationale":3,"attribution":4,"caution":3,"extent":4}}}',
                        model: 'gpt-5-mini',
                    };
                }
                throw new Error('VoltAgent upstream leaked diagnostic details');
            },
        },
        logRequest: () => undefined,
    });

    try {
        const response = await fetch(`${server.url}/api/chat`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-Trace-Token': 'trace-secret',
            },
            body: JSON.stringify(createChatRequest()),
        });

        const rawPayload = await response.text();
        if (response.status === 502) {
            const payload = JSON.parse(rawPayload) as {
                error: string;
                details?: string;
            };
            assert.deepEqual(payload, {
                error: 'AI generation failed',
            });
        } else {
            assert.equal(response.status, 200);
        }
        assert.equal(
            rawPayload.includes('VoltAgent upstream leaked diagnostic details'),
            false
        );
    } finally {
        await server.close();
        env.TRACE_API_TOKEN = previousTraceToken;
        env.TURNSTILE_SECRET_KEY = previousTurnstileSecret;
        env.TURNSTILE_SITE_KEY = previousTurnstileSite;
    }
});

test('chat accepts public calls when allowlist is unset and Turnstile hostname matches the request host', async () => {
    const env = process.env as MutableEnv;
    const previousTurnstileSecret = env.TURNSTILE_SECRET_KEY;
    const previousTurnstileSite = env.TURNSTILE_SITE_KEY;
    const previousAllowedHostnames = env.TURNSTILE_ALLOWED_HOSTNAMES;
    const originalFetch = globalThis.fetch;

    env.TURNSTILE_SECRET_KEY = 'turnstile-secret';
    env.TURNSTILE_SITE_KEY = 'turnstile-site';
    delete env.TURNSTILE_ALLOWED_HOSTNAMES;

    globalThis.fetch = (async (input, init) => {
        const url =
            typeof input === 'string'
                ? input
                : input instanceof URL
                  ? input.toString()
                  : input.url;
        if (
            url === 'https://challenges.cloudflare.com/turnstile/v0/siteverify'
        ) {
            return new Response(
                JSON.stringify({
                    success: true,
                    hostname: '127.0.0.1',
                    'challenge-ts': new Date().toISOString(),
                }),
                {
                    status: 200,
                    headers: {
                        'Content-Type': 'application/json',
                    },
                }
            );
        }

        return originalFetch(input, init);
    }) as typeof fetch;

    const server = await createTestServer();

    try {
        const response = await fetch(`${server.url}/api/chat`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-Turnstile-Token': 'captcha-token',
            },
            body: JSON.stringify(
                createChatRequest({
                    surface: 'web',
                    trigger: { kind: 'submit' },
                    latestUserInput: 'public request',
                    conversation: [{ role: 'user', content: 'public request' }],
                    capabilities: {
                        canReact: false,
                        canGenerateImages: false,
                        canUseTts: false,
                    },
                })
            ),
        });

        assert.equal(response.status, 200);
        const payload = (await response.json()) as {
            action: string;
            message: string;
        };
        assert.equal(payload.action, 'message');
        assert.equal(payload.message, 'service response');
    } finally {
        globalThis.fetch = originalFetch;
        await server.close();
        restoreTurnstileEnv(
            env,
            'TURNSTILE_SECRET_KEY',
            previousTurnstileSecret
        );
        restoreTurnstileEnv(env, 'TURNSTILE_SITE_KEY', previousTurnstileSite);
        restoreTurnstileEnv(
            env,
            'TURNSTILE_ALLOWED_HOSTNAMES',
            previousAllowedHostnames
        );
    }
});

test('chat ignores formatting identity supplied by an untrusted public caller', async () => {
    const env = process.env as MutableEnv;
    const previousTurnstileSecret = env.TURNSTILE_SECRET_KEY;
    const previousTurnstileSite = env.TURNSTILE_SITE_KEY;
    const previousAllowedHostnames = env.TURNSTILE_ALLOWED_HOSTNAMES;
    const originalFetch = globalThis.fetch;

    env.TURNSTILE_SECRET_KEY = 'turnstile-secret';
    env.TURNSTILE_SITE_KEY = 'turnstile-site';
    delete env.TURNSTILE_ALLOWED_HOSTNAMES;

    globalThis.fetch = (async (input, init) => {
        const url =
            typeof input === 'string'
                ? input
                : input instanceof URL
                  ? input.toString()
                  : input.url;
        if (
            url === 'https://challenges.cloudflare.com/turnstile/v0/siteverify'
        ) {
            return new Response(
                JSON.stringify({
                    success: true,
                    hostname: '127.0.0.1',
                    'challenge-ts': new Date().toISOString(),
                }),
                {
                    status: 200,
                    headers: { 'Content-Type': 'application/json' },
                }
            );
        }

        return originalFetch(input, init);
    }) as typeof fetch;

    const server = await createTestServer({
        responseText: 'Ari: service response',
    });

    try {
        const response = await fetch(`${server.url}/api/chat`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-Turnstile-Token': 'captcha-token',
            },
            body: JSON.stringify(
                createChatRequest({
                    assistantIdentity: {
                        displayName: 'Ari Vendor',
                        mentionAliases: ['Ari'],
                    },
                })
            ),
        });

        assert.equal(response.status, 200);
        const payload = (await response.json()) as { message: string };
        assert.equal(payload.message, 'Ari: service response');
    } finally {
        globalThis.fetch = originalFetch;
        await server.close();
        restoreTurnstileEnv(
            env,
            'TURNSTILE_SECRET_KEY',
            previousTurnstileSecret
        );
        restoreTurnstileEnv(env, 'TURNSTILE_SITE_KEY', previousTurnstileSite);
        restoreTurnstileEnv(
            env,
            'TURNSTILE_ALLOWED_HOSTNAMES',
            previousAllowedHostnames
        );
    }
});

test('chat rate limits public callers before calling Turnstile', async () => {
    const env = process.env as MutableEnv;
    const previousTurnstileSecret = env.TURNSTILE_SECRET_KEY;
    const previousTurnstileSite = env.TURNSTILE_SITE_KEY;
    const previousAllowedHostnames = env.TURNSTILE_ALLOWED_HOSTNAMES;
    const originalFetch = globalThis.fetch;
    let turnstileCalls = 0;

    env.TURNSTILE_SECRET_KEY = 'turnstile-secret';
    env.TURNSTILE_SITE_KEY = 'turnstile-site';
    env.TURNSTILE_ALLOWED_HOSTNAMES = '127.0.0.1';

    globalThis.fetch = (async (input, init) => {
        const url =
            typeof input === 'string'
                ? input
                : input instanceof URL
                  ? input.toString()
                  : input.url;
        if (
            url === 'https://challenges.cloudflare.com/turnstile/v0/siteverify'
        ) {
            turnstileCalls += 1;
            return new Response(
                JSON.stringify({
                    success: true,
                    hostname: '127.0.0.1',
                    'challenge-ts': new Date().toISOString(),
                }),
                {
                    status: 200,
                    headers: {
                        'Content-Type': 'application/json',
                    },
                }
            );
        }

        return originalFetch(input, init);
    }) as typeof fetch;

    const server = await createTestServer({
        ipRateLimiter: new SimpleRateLimiter({ limit: 1, window: 60000 }),
        sessionRateLimiter: new SimpleRateLimiter({ limit: 5, window: 60000 }),
    });

    try {
        const firstResponse = await fetch(`${server.url}/api/chat`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-Turnstile-Token': 'captcha-token',
            },
            body: JSON.stringify(
                createChatRequest({
                    surface: 'web',
                    trigger: { kind: 'submit' },
                    latestUserInput: 'first public request',
                    conversation: [
                        { role: 'user', content: 'first public request' },
                    ],
                    capabilities: {
                        canReact: false,
                        canGenerateImages: false,
                        canUseTts: false,
                    },
                })
            ),
        });
        assert.equal(firstResponse.status, 200);
        assert.equal(turnstileCalls, 1);

        const secondResponse = await fetch(`${server.url}/api/chat`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-Turnstile-Token': 'captcha-token',
            },
            body: JSON.stringify(
                createChatRequest({
                    surface: 'web',
                    trigger: { kind: 'submit' },
                    latestUserInput: 'second public request',
                    conversation: [
                        { role: 'user', content: 'second public request' },
                    ],
                    capabilities: {
                        canReact: false,
                        canGenerateImages: false,
                        canUseTts: false,
                    },
                })
            ),
        });
        assert.equal(secondResponse.status, 429);
        assert.equal(turnstileCalls, 1);
    } finally {
        globalThis.fetch = originalFetch;
        await server.close();
        env.TURNSTILE_SECRET_KEY = previousTurnstileSecret;
        env.TURNSTILE_SITE_KEY = previousTurnstileSite;
        env.TURNSTILE_ALLOWED_HOSTNAMES = previousAllowedHostnames;
    }
});

test('chat sends the canonical client IP to Turnstile', async () => {
    const env = process.env as MutableEnv;
    const previousTurnstileSecret = env.TURNSTILE_SECRET_KEY;
    const previousTurnstileSite = env.TURNSTILE_SITE_KEY;
    const previousAllowedHostnames = env.TURNSTILE_ALLOWED_HOSTNAMES;
    const previousTrustProxy = process.env.WEB_TRUST_PROXY;
    const originalFetch = globalThis.fetch;
    const observedRemoteIps: Array<string | null> = [];

    env.TURNSTILE_SECRET_KEY = 'turnstile-secret';
    env.TURNSTILE_SITE_KEY = 'turnstile-site';
    env.TURNSTILE_ALLOWED_HOSTNAMES = '127.0.0.1';
    process.env.WEB_TRUST_PROXY = 'true';

    globalThis.fetch = (async (input, init) => {
        const url =
            typeof input === 'string'
                ? input
                : input instanceof URL
                  ? input.toString()
                  : input.url;
        if (
            url === 'https://challenges.cloudflare.com/turnstile/v0/siteverify'
        ) {
            const body =
                typeof init?.body === 'string'
                    ? init.body
                    : String(init?.body ?? '');
            observedRemoteIps.push(new URLSearchParams(body).get('remoteip'));
            return new Response(
                JSON.stringify({
                    success: true,
                    hostname: '127.0.0.1',
                    'challenge-ts': new Date().toISOString(),
                }),
                {
                    status: 200,
                    headers: { 'Content-Type': 'application/json' },
                }
            );
        }

        return originalFetch(input, init);
    }) as typeof fetch;

    const server = await createTestServer();

    const requestBody = (latestUserInput: string): string =>
        JSON.stringify(
            createChatRequest({
                surface: 'web',
                trigger: { kind: 'submit' },
                latestUserInput,
                conversation: [{ role: 'user', content: latestUserInput }],
                capabilities: {
                    canReact: false,
                    canGenerateImages: false,
                    canUseTts: false,
                },
            })
        );

    try {
        const directResponse = await fetch(`${server.url}/api/chat`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-Turnstile-Token': 'captcha-token',
                'Fly-Client-IP': '203.0.113.20',
                'CF-Connecting-IP': '1.2.3.4',
                'X-Forwarded-For': '1.2.3.4',
                'X-Session-Id': 'direct-ip-test',
            },
            body: requestBody('direct request'),
        });
        assert.equal(directResponse.status, 200);

        const cloudflareResponse = await fetch(`${server.url}/api/chat`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-Turnstile-Token': 'captcha-token',
                'Fly-Client-IP': '173.245.48.1',
                'CF-Connecting-IP': '2001:db8::20',
                'X-Forwarded-For': '1.2.3.4',
                'X-Session-Id': 'cloudflare-ip-test',
            },
            body: requestBody('cloudflare request'),
        });
        assert.equal(cloudflareResponse.status, 200);
        assert.deepEqual(observedRemoteIps, ['203.0.113.20', '2001:db8::20']);
    } finally {
        await server.close();
        globalThis.fetch = originalFetch;
        restoreTurnstileEnv(
            env,
            'TURNSTILE_SECRET_KEY',
            previousTurnstileSecret
        );
        restoreTurnstileEnv(env, 'TURNSTILE_SITE_KEY', previousTurnstileSite);
        restoreTurnstileEnv(
            env,
            'TURNSTILE_ALLOWED_HOSTNAMES',
            previousAllowedHostnames
        );
        process.env.WEB_TRUST_PROXY = previousTrustProxy;
    }
});

test('chat runtime path includes advisory TrustGraph metadata when configured', async () => {
    const env = process.env as MutableEnv;
    const previousTraceToken = env.TRACE_API_TOKEN;
    const previousTurnstileSecret = env.TURNSTILE_SECRET_KEY;
    const previousTurnstileSite = env.TURNSTILE_SITE_KEY;

    env.TRACE_API_TOKEN = 'trace-secret';
    env.TURNSTILE_SECRET_KEY = 'turnstile-secret';
    env.TURNSTILE_SITE_KEY = 'turnstile-site';

    const scopeOwnershipValidator =
        createScopeOwnershipValidatorFromTenancyService({
            validatorId: 'backend_tenancy_v1',
            service: {
                validateScopeOwnership: async () => ({
                    owned: true,
                    checkedAt: TEST_TIMESTAMP,
                    evidence: ['ownership_lookup:allow'],
                }),
            },
        });
    const server = await createTestServer({
        executionContractTrustGraph: {
            adapter: new StubTrustGraphEvidenceAdapter('success'),
            budget: {
                timeoutMs: 100,
                maxCalls: 1,
            },
            ownershipValidationPolicy:
                TrustGraphOwnershipValidationPolicy.required({
                    policyId: 'chat_handler_runtime_policy',
                }),
            scopeOwnershipValidator,
        },
    });

    try {
        const response = await fetch(`${server.url}/api/chat`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-Trace-Token': 'trace-secret',
            },
            body: JSON.stringify(
                createChatRequest({
                    surfaceContext: {
                        userId: 'user_1',
                        channelId: 'project_1',
                    },
                })
            ),
        });

        assert.equal(response.status, 200);
        const payload = (await response.json()) as {
            action: string;
            message: string;
            metadata: ResponseMetadata & {
                trustGraph?: {
                    adapterStatus?: string;
                    terminalAuthority?: string;
                    failOpenBehavior?: string;
                    verificationRequired?: boolean;
                    scopeValidation?: {
                        ok?: boolean;
                        normalizedScope?: {
                            userId?: string;
                            projectId?: string;
                        };
                    };
                    adapterBundle?: unknown;
                    provenanceJoin?: { externalEvidenceBundleId?: string };
                };
            };
        };
        assert.equal(payload.action, 'message');
        assert.equal(payload.message, 'service response');
        assert.equal(payload.metadata.trustGraph?.adapterStatus, 'success');
        assert.equal(
            payload.metadata.trustGraph?.terminalAuthority,
            'backend_execution_contract'
        );
        assert.equal(
            payload.metadata.trustGraph?.failOpenBehavior,
            'local_behavior'
        );
        assert.equal(payload.metadata.trustGraph?.verificationRequired, true);
        assert.deepEqual(payload.metadata.trustGraph?.scopeValidation, {
            ok: true,
            normalizedScope: {
                userId: '[redacted]',
                projectId: '[redacted]',
            },
        });
        assert.equal(
            Object.prototype.hasOwnProperty.call(
                payload.metadata.trustGraph ?? {},
                'adapterBundle'
            ),
            false
        );
        assert.ok(
            typeof payload.metadata.trustGraph?.provenanceJoin
                ?.externalEvidenceBundleId === 'string'
        );
        assert.equal(
            Object.prototype.hasOwnProperty.call(
                payload.metadata.trustGraph?.provenanceJoin ?? {},
                'scopeTuple'
            ),
            false
        );
    } finally {
        await server.close();
        env.TRACE_API_TOKEN = previousTraceToken;
        env.TURNSTILE_SECRET_KEY = previousTurnstileSecret;
        env.TURNSTILE_SITE_KEY = previousTurnstileSite;
    }
});

test('chat TrustGraph ON/OFF keeps action authority stable in runtime path', async () => {
    const env = process.env as MutableEnv;
    const previousTraceToken = env.TRACE_API_TOKEN;
    const previousTurnstileSecret = env.TURNSTILE_SECRET_KEY;
    const previousTurnstileSite = env.TURNSTILE_SITE_KEY;

    env.TRACE_API_TOKEN = 'trace-secret';
    env.TURNSTILE_SECRET_KEY = 'turnstile-secret';
    env.TURNSTILE_SITE_KEY = 'turnstile-site';

    const scopeOwnershipValidator =
        createScopeOwnershipValidatorFromTenancyService({
            validatorId: 'backend_tenancy_v1',
            service: {
                validateScopeOwnership: async () => ({
                    owned: true,
                    checkedAt: TEST_TIMESTAMP,
                    evidence: ['ownership_lookup:allow'],
                }),
            },
        });

    const runRequest = async (trustGraphEnabled: boolean) => {
        const server = await createTestServer({
            ...(trustGraphEnabled && {
                executionContractTrustGraph: {
                    adapter: new StubTrustGraphEvidenceAdapter('success'),
                    budget: {
                        timeoutMs: 100,
                        maxCalls: 1,
                    },
                    ownershipValidationPolicy:
                        TrustGraphOwnershipValidationPolicy.required({
                            policyId: 'chat_handler_runtime_policy',
                        }),
                    scopeOwnershipValidator,
                },
            }),
        });

        try {
            const response = await fetch(`${server.url}/api/chat`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'X-Trace-Token': 'trace-secret',
                },
                body: JSON.stringify(
                    createChatRequest({
                        surfaceContext: {
                            userId: 'user_1',
                            channelId: 'project_1',
                        },
                    })
                ),
            });

            assert.equal(response.status, 200);
            return (await response.json()) as {
                action: string;
                message: string;
                metadata: ResponseMetadata & {
                    trustGraph?: unknown;
                };
            };
        } finally {
            await server.close();
        }
    };

    try {
        const withoutTrustGraph = await runRequest(false);
        const withTrustGraph = await runRequest(true);

        assert.equal(withoutTrustGraph.action, 'message');
        assert.equal(withTrustGraph.action, 'message');
        assert.equal(withoutTrustGraph.message, withTrustGraph.message);
        assert.equal(withoutTrustGraph.metadata.provenance, 'Inferred');
        assert.equal(withTrustGraph.metadata.provenance, 'Inferred');
        assert.equal(withoutTrustGraph.metadata.trustGraph, undefined);
        assert.ok(withTrustGraph.metadata.trustGraph);
    } finally {
        env.TRACE_API_TOKEN = previousTraceToken;
        env.TURNSTILE_SECRET_KEY = previousTurnstileSecret;
        env.TURNSTILE_SITE_KEY = previousTurnstileSite;
    }
});

test('chat TrustGraph ownership deny fails closed and skips adapter invocation', async () => {
    const env = process.env as MutableEnv;
    const previousTraceToken = env.TRACE_API_TOKEN;
    const previousTurnstileSecret = env.TURNSTILE_SECRET_KEY;
    const previousTurnstileSite = env.TURNSTILE_SITE_KEY;

    env.TRACE_API_TOKEN = 'trace-secret';
    env.TURNSTILE_SECRET_KEY = 'turnstile-secret';
    env.TURNSTILE_SITE_KEY = 'turnstile-site';

    let adapterInvoked = false;
    const server = await createTestServer({
        executionContractTrustGraph: {
            adapter: {
                async getEvidenceBundle() {
                    adapterInvoked = true;
                    throw new Error(
                        'adapter should not execute when ownership denies'
                    );
                },
            },
            budget: {
                timeoutMs: 100,
                maxCalls: 1,
            },
            ownershipValidationPolicy:
                TrustGraphOwnershipValidationPolicy.required({
                    policyId: 'chat_handler_runtime_policy',
                }),
            scopeOwnershipValidator:
                createScopeOwnershipValidatorFromTenancyService({
                    validatorId: 'backend_tenancy_v1',
                    service: {
                        validateScopeOwnership: async () => ({
                            owned: false,
                            checkedAt: TEST_TIMESTAMP,
                            evidence: ['ownership_lookup:deny'],
                            denialReason: 'tenant_mismatch',
                            details: 'scope is outside tenant boundary',
                        }),
                    },
                }),
        },
    });

    try {
        const response = await fetch(`${server.url}/api/chat`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-Trace-Token': 'trace-secret',
            },
            body: JSON.stringify(
                createChatRequest({
                    surfaceContext: {
                        userId: 'user_1',
                        channelId: 'project_1',
                    },
                })
            ),
        });

        assert.equal(response.status, 200);
        const payload = (await response.json()) as {
            action: string;
            metadata: ResponseMetadata & {
                trustGraph?: {
                    adapterStatus?: string;
                    scopeValidation?: {
                        ok?: boolean;
                        details?: string;
                    };
                };
            };
        };
        assert.equal(payload.action, 'message');
        assert.equal(
            payload.metadata.trustGraph?.adapterStatus,
            'scope_denied'
        );
        assert.equal(payload.metadata.trustGraph?.scopeValidation?.ok, false);
        assert.match(
            payload.metadata.trustGraph?.scopeValidation?.details ?? '',
            /tenant_mismatch/i
        );
        assert.equal(adapterInvoked, false);
    } finally {
        await server.close();
        env.TRACE_API_TOKEN = previousTraceToken;
        env.TURNSTILE_SECRET_KEY = previousTurnstileSecret;
        env.TURNSTILE_SITE_KEY = previousTurnstileSite;
    }
});

test('chat TrustGraph adapter timeout/error still returns local response', async () => {
    const env = process.env as MutableEnv;
    const previousTraceToken = env.TRACE_API_TOKEN;
    const previousTurnstileSecret = env.TURNSTILE_SECRET_KEY;
    const previousTurnstileSite = env.TURNSTILE_SITE_KEY;

    env.TRACE_API_TOKEN = 'trace-secret';
    env.TURNSTILE_SECRET_KEY = 'turnstile-secret';
    env.TURNSTILE_SITE_KEY = 'turnstile-site';

    const scopeOwnershipValidator =
        createScopeOwnershipValidatorFromTenancyService({
            validatorId: 'backend_tenancy_v1',
            service: {
                validateScopeOwnership: async () => ({
                    owned: true,
                    checkedAt: TEST_TIMESTAMP,
                    evidence: ['ownership_lookup:allow'],
                }),
            },
        });

    const runCase = async (mode: 'timeout' | 'failure') => {
        const server = await createTestServer({
            executionContractTrustGraph: {
                adapter: new StubTrustGraphEvidenceAdapter(mode),
                budget: {
                    timeoutMs: 50,
                    maxCalls: 1,
                },
                ownershipValidationPolicy:
                    TrustGraphOwnershipValidationPolicy.required({
                        policyId: 'chat_handler_runtime_policy',
                    }),
                scopeOwnershipValidator,
            },
        });

        try {
            const response = await fetch(`${server.url}/api/chat`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'X-Trace-Token': 'trace-secret',
                },
                body: JSON.stringify(
                    createChatRequest({
                        surfaceContext: {
                            userId: 'user_1',
                            channelId: 'project_1',
                        },
                    })
                ),
            });

            assert.equal(response.status, 200);
            return (await response.json()) as {
                action: string;
                message: string;
                metadata: ResponseMetadata & {
                    trustGraph?: { adapterStatus?: string };
                };
            };
        } finally {
            await server.close();
        }
    };

    try {
        const timeoutPayload = await runCase('timeout');
        assert.equal(timeoutPayload.action, 'message');
        assert.equal(timeoutPayload.message, 'service response');
        assert.equal(
            timeoutPayload.metadata.trustGraph?.adapterStatus,
            'timeout'
        );

        const errorPayload = await runCase('failure');
        assert.equal(errorPayload.action, 'message');
        assert.equal(errorPayload.message, 'service response');
        assert.equal(errorPayload.metadata.trustGraph?.adapterStatus, 'error');
    } finally {
        env.TRACE_API_TOKEN = previousTraceToken;
        env.TURNSTILE_SECRET_KEY = previousTurnstileSecret;
        env.TURNSTILE_SITE_KEY = previousTurnstileSite;
    }
});

test('Execution Contract TrustGraph config disabled and kill switch both remove advisory path', async () => {
    const env = process.env as MutableEnv;
    const previousTraceToken = env.TRACE_API_TOKEN;
    const previousTurnstileSecret = env.TURNSTILE_SECRET_KEY;
    const previousTurnstileSite = env.TURNSTILE_SITE_KEY;

    env.TRACE_API_TOKEN = 'trace-secret';
    env.TURNSTILE_SECRET_KEY = 'turnstile-secret';
    env.TURNSTILE_SITE_KEY = 'turnstile-site';

    const runCase = async (
        config: RuntimeConfig['executionContractTrustGraph']
    ) => {
        const resolved =
            resolveExecutionContractTrustGraphRuntimeOptions(config);
        const server = await createTestServer({
            executionContractTrustGraph: resolved,
        });

        try {
            const response = await fetch(`${server.url}/api/chat`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'X-Trace-Token': 'trace-secret',
                },
                body: JSON.stringify(
                    createChatRequest({
                        surfaceContext: {
                            userId: 'user_1',
                            channelId: 'project_1',
                        },
                    })
                ),
            });
            assert.equal(response.status, 200);
            return (await response.json()) as {
                metadata: ResponseMetadata & {
                    trustGraph?: unknown;
                };
            };
        } finally {
            await server.close();
        }
    };

    try {
        const disabledPayload = await runCase(
            createExecutionContractTrustGraphRuntimeConfig({
                enabled: false,
                adapter: {
                    mode: 'stub',
                    baseUrl: null,
                    apiToken: null,
                    workspaceRef: null,
                    targets: [],
                    graphRagLimits: {
                        maxQueryChars: 8000,
                        entityLimit: 50,
                        tripleLimit: 30,
                        maxSubgraphSize: 1000,
                        maxPathLength: 2,
                        maxResponseChars: 12000,
                        maxSources: 20,
                        maxSourceUriChars: 2048,
                        maxSourceTitleChars: 512,
                    },
                    stubMode: 'success',
                },
            })
        );
        assert.equal(disabledPayload.metadata.trustGraph, undefined);

        const killSwitchPayload = await runCase(
            createExecutionContractTrustGraphRuntimeConfig({
                enabled: true,
                killSwitchExternalRetrieval: true,
                adapter: {
                    mode: 'stub',
                    baseUrl: null,
                    apiToken: null,
                    workspaceRef: null,
                    targets: [],
                    graphRagLimits: {
                        maxQueryChars: 8000,
                        entityLimit: 50,
                        tripleLimit: 30,
                        maxSubgraphSize: 1000,
                        maxPathLength: 2,
                        maxResponseChars: 12000,
                        maxSources: 20,
                        maxSourceUriChars: 2048,
                        maxSourceTitleChars: 512,
                    },
                    stubMode: 'success',
                },
            })
        );
        assert.equal(killSwitchPayload.metadata.trustGraph, undefined);
    } finally {
        env.TRACE_API_TOKEN = previousTraceToken;
        env.TURNSTILE_SECRET_KEY = previousTurnstileSecret;
        env.TURNSTILE_SITE_KEY = previousTurnstileSite;
    }
});

test('Execution Contract TrustGraph runtime wiring threads ownership validation timeout budget', () => {
    const config = createExecutionContractTrustGraphRuntimeConfig({
        enabled: true,
        timeoutMs: 321,
        adapter: {
            mode: 'none',
            baseUrl: null,
            apiToken: null,
            workspaceRef: null,
            targets: [],
            graphRagLimits: {
                maxQueryChars: 8000,
                entityLimit: 50,
                tripleLimit: 30,
                maxSubgraphSize: 1000,
                maxPathLength: 2,
                maxResponseChars: 12000,
                maxSources: 20,
                maxSourceUriChars: 2048,
                maxSourceTitleChars: 512,
            },
            stubMode: 'success',
        },
        ownership: {
            bindingMode: 'none',
            validatorId: 'backend_tenancy_http_v1',
            endpointUrl: null,
            apiToken: null,
        },
    });

    const resolved = resolveExecutionContractTrustGraphRuntimeOptions(config);
    assert.equal(
        resolved?.scopeValidationPolicy?.ownershipValidationTimeoutMs,
        321
    );
});

test('Execution Contract TrustGraph target failures preserve safe error details in logs', async () => {
    const config = createExecutionContractTrustGraphRuntimeConfig({
        adapter: {
            mode: 'http',
            baseUrl: 'http://127.0.0.1:1',
            apiToken: 'adapter-secret',
            workspaceRef: 'footnote',
            targets: [
                {
                    id: 'history',
                    flow: 'history-flow',
                    collection: 'history-collection',
                    description: 'Historical meeting notes.',
                },
            ],
            graphRagLimits: {
                maxQueryChars: 8000,
                entityLimit: 50,
                tripleLimit: 30,
                maxSubgraphSize: 1000,
                maxPathLength: 2,
                maxResponseChars: 12000,
                maxSources: 20,
                maxSourceUriChars: 2048,
                maxSourceTitleChars: 512,
            },
            stubMode: 'success',
        },
    });
    const originalWarn = logger.warn;
    let observedWarning:
        { message: string; metadata: Record<string, unknown> } | undefined;

    logger.warn = ((message: string, metadata?: unknown) => {
        if (
            message.startsWith(
                'chat.execution_contract_trustgraph.target_failed '
            )
        ) {
            observedWarning = {
                message,
                metadata:
                    metadata !== null && typeof metadata === 'object'
                        ? (metadata as Record<string, unknown>)
                        : {},
            };
        }
        return undefined;
    }) as unknown as typeof logger.warn;

    try {
        const resolved =
            resolveExecutionContractTrustGraphRuntimeOptions(config);
        assert.ok(resolved?.adapter);
        const originalFetch = globalThis.fetch;
        globalThis.fetch = (() =>
            Promise.reject(
                'trustgraph_adapter_aborted_by_signal'
            )) as unknown as typeof fetch;

        try {
            await assert.rejects(
                resolved.adapter.getEvidenceBundle({
                    queryIntent: 'What changed?',
                    scopeTuple: { userId: 'user_1', projectId: 'project_1' },
                    budget: { timeoutMs: 100, maxCalls: 1 },
                    targetIds: ['history'],
                })
            );
        } finally {
            globalThis.fetch = originalFetch;
        }

        assert.match(
            observedWarning?.message ?? '',
            /^chat\.execution_contract_trustgraph\.target_failed /u
        );
        assert.equal(observedWarning?.metadata.targetId, 'history');
        assert.equal(observedWarning?.metadata.flow, 'history-flow');
        assert.equal(
            observedWarning?.metadata.collection,
            'history-collection'
        );
        assert.equal(observedWarning?.metadata.errorName, 'AbortError');
        assert.match(String(observedWarning?.metadata.reason), /aborted/i);
        assert.notEqual(observedWarning?.metadata.reason, 'unknown_error');
        assert.equal(
            JSON.stringify(observedWarning).includes('adapter-secret'),
            false
        );
    } finally {
        logger.warn = originalWarn;
    }
});

test('Execution Contract TrustGraph response truncation preserves safe size details in logs', async () => {
    const config = createExecutionContractTrustGraphRuntimeConfig({
        adapter: {
            mode: 'http',
            baseUrl: 'http://trustgraph.test',
            apiToken: 'adapter-secret',
            workspaceRef: 'footnote',
            targets: [
                {
                    id: 'history',
                    flow: 'history-flow',
                    collection: 'history-collection',
                    description: 'Historical meeting notes.',
                },
            ],
            graphRagLimits: {
                maxQueryChars: 8000,
                entityLimit: 50,
                tripleLimit: 30,
                maxSubgraphSize: 1000,
                maxPathLength: 2,
                maxResponseChars: 12000,
                maxSources: 20,
                maxSourceUriChars: 2048,
                maxSourceTitleChars: 512,
            },
            stubMode: 'success',
        },
    });
    const originalWarn = logger.warn;
    let observedWarning:
        { message: string; metadata: Record<string, unknown> } | undefined;

    logger.warn = ((message: string, metadata?: unknown) => {
        if (
            message.startsWith(
                'chat.execution_contract_trustgraph.target_response_truncated '
            )
        ) {
            observedWarning = {
                message,
                metadata:
                    metadata !== null && typeof metadata === 'object'
                        ? (metadata as Record<string, unknown>)
                        : {},
            };
        }
        return undefined;
    }) as unknown as typeof logger.warn;

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (() =>
        Promise.resolve(
            new Response(
                JSON.stringify({
                    response: 'x'.repeat(12001),
                    sources: [{ uri: 'urn:history' }],
                }),
                { headers: { 'content-type': 'application/json' } }
            )
        )) as unknown as typeof fetch;

    try {
        const resolved =
            resolveExecutionContractTrustGraphRuntimeOptions(config);
        assert.ok(resolved?.adapter);
        const bundle = await resolved.adapter.getEvidenceBundle({
            queryIntent: 'What changed?',
            scopeTuple: { userId: 'user_1', projectId: 'project_1' },
            budget: { timeoutMs: 100, maxCalls: 1 },
            targetIds: ['history'],
        });

        assert.equal(bundle.items.length, 1);
        assert.equal(
            bundle.items[0]?.retrievalReason,
            'trustgraph_graph_rag_source_backed_response_truncated'
        );
        assert.match(
            observedWarning?.message ?? '',
            /^chat\.execution_contract_trustgraph\.target_response_truncated /u
        );
        assert.equal(observedWarning?.metadata.targetId, 'history');
        assert.equal(observedWarning?.metadata.originalResponseChars, 12001);
        assert.equal(
            observedWarning?.metadata.retainedResponseChars,
            bundle.items[0]?.claimText.length
        );
        assert.equal(
            JSON.stringify(observedWarning).includes('adapter-secret'),
            false
        );
    } finally {
        globalThis.fetch = originalFetch;
        logger.warn = originalWarn;
    }
});

test('Execution Contract TrustGraph runtime wiring binds deployment scope to configured collections', async () => {
    const config = createExecutionContractTrustGraphRuntimeConfig({
        enabled: true,
        adapter: {
            mode: 'stub',
            baseUrl: null,
            apiToken: null,
            workspaceRef: 'footnote',
            targets: [
                {
                    id: 'history',
                    flow: 'history-flow',
                    collection: 'history-collection',
                    description: 'Historical meeting notes.',
                },
                {
                    id: 'operator',
                    flow: 'operator-flow',
                    collection: 'operator-collection',
                    description: 'Operator documentation.',
                },
            ],
            graphRagLimits: {
                maxQueryChars: 8000,
                entityLimit: 50,
                tripleLimit: 30,
                maxSubgraphSize: 1000,
                maxPathLength: 2,
                maxResponseChars: 12000,
                maxSources: 20,
                maxSourceUriChars: 2048,
                maxSourceTitleChars: 512,
            },
            stubMode: 'success',
        },
        ownership: {
            bindingMode: 'deployment',
            validatorId: 'backend_deployment_scope_v1',
            endpointUrl: null,
            apiToken: null,
        },
    });

    const resolved = resolveExecutionContractTrustGraphRuntimeOptions(config);
    assert.ok(resolved?.scopeOwnershipValidator);
    assert.equal(resolved?.deploymentCollectionId, 'history-collection');

    const allowed = await resolved.scopeOwnershipValidator.validateOwnership({
        userId: 'user_1',
        collectionId: 'history-collection',
    });
    const denied = await resolved.scopeOwnershipValidator.validateOwnership({
        userId: 'user_1',
        collectionId: 'other-context',
    });
    const operator = await resolved.scopeOwnershipValidator.validateOwnership({
        userId: 'user_1',
        collectionId: 'operator-collection',
    });

    assert.equal(allowed.decision, 'allow');
    assert.equal(operator.decision, 'allow');
    assert.equal(denied.decision, 'deny');
});

test('incomplete deployment TrustGraph wiring skips caller-scoped retrieval', async () => {
    const config = createExecutionContractTrustGraphRuntimeConfig({
        enabled: true,
        adapter: {
            mode: 'stub',
            baseUrl: null,
            apiToken: null,
            workspaceRef: 'footnote',
            targets: [],
            graphRagLimits: {
                maxQueryChars: 8000,
                entityLimit: 50,
                tripleLimit: 30,
                maxSubgraphSize: 1000,
                maxPathLength: 2,
                maxResponseChars: 12000,
                maxSources: 20,
                maxSourceUriChars: 2048,
                maxSourceTitleChars: 512,
            },
            stubMode: 'success',
        },
        ownership: {
            bindingMode: 'deployment',
            validatorId: 'backend_deployment_scope_v1',
            endpointUrl: null,
            apiToken: null,
        },
    });

    const resolved = resolveExecutionContractTrustGraphRuntimeOptions(config);
    assert.equal(resolved, undefined);

    const env = process.env as MutableEnv;
    const previousTraceToken = env.TRACE_API_TOKEN;
    const previousTurnstileSecret = env.TURNSTILE_SECRET_KEY;
    const previousTurnstileSite = env.TURNSTILE_SITE_KEY;

    env.TRACE_API_TOKEN = 'trace-secret';
    env.TURNSTILE_SECRET_KEY = 'turnstile-secret';
    env.TURNSTILE_SITE_KEY = 'turnstile-site';

    const server = await createTestServer({
        executionContractTrustGraph: resolved,
    });

    try {
        const response = await fetch(`${server.url}/api/chat`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-Trace-Token': 'trace-secret',
            },
            body: JSON.stringify(
                createChatRequest({
                    surfaceContext: {
                        userId: 'user_1',
                        channelId: 'caller-project',
                        guildId: 'caller-collection',
                    },
                })
            ),
        });

        assert.equal(response.status, 200);
        const payload = (await response.json()) as {
            metadata: ResponseMetadata & { trustGraph?: unknown };
        };
        assert.equal(payload.metadata.trustGraph, undefined);
    } finally {
        await server.close();
        env.TRACE_API_TOKEN = previousTraceToken;
        env.TURNSTILE_SECRET_KEY = previousTurnstileSecret;
        env.TURNSTILE_SITE_KEY = previousTurnstileSite;
    }
});

test('Execution Contract TrustGraph runtime wiring fails fast when http adapter base URL is missing', () => {
    const config = createExecutionContractTrustGraphRuntimeConfig({
        enabled: true,
        adapter: {
            mode: 'http',
            baseUrl: null,
            apiToken: 'adapter-secret',
            workspaceRef: null,
            targets: [
                {
                    id: 'default',
                    flow: 'default',
                    collection: 'footnote-repository-context',
                    description: 'Repository documentation.',
                },
            ],
            graphRagLimits: {
                maxQueryChars: 8000,
                entityLimit: 50,
                tripleLimit: 30,
                maxSubgraphSize: 1000,
                maxPathLength: 2,
                maxResponseChars: 12000,
                maxSources: 20,
                maxSourceUriChars: 2048,
                maxSourceTitleChars: 512,
            },
            stubMode: 'success',
        },
    });

    assert.throws(
        () => resolveExecutionContractTrustGraphRuntimeOptions(config),
        /execution_contract_trustgraph_http_adapter_missing_base_url/
    );
});

test('Execution Contract TrustGraph runtime wiring fails fast when http adapter token is missing', () => {
    const config = createExecutionContractTrustGraphRuntimeConfig({
        enabled: true,
        adapter: {
            mode: 'http',
            baseUrl: 'http://trustgraph.internal',
            apiToken: null,
            workspaceRef: null,
            targets: [
                {
                    id: 'default',
                    flow: 'default',
                    collection: 'footnote-repository-context',
                    description: 'Repository documentation.',
                },
            ],
            graphRagLimits: {
                maxQueryChars: 8000,
                entityLimit: 50,
                tripleLimit: 30,
                maxSubgraphSize: 1000,
                maxPathLength: 2,
                maxResponseChars: 12000,
                maxSources: 20,
                maxSourceUriChars: 2048,
                maxSourceTitleChars: 512,
            },
            stubMode: 'success',
        },
    });

    assert.throws(
        () => resolveExecutionContractTrustGraphRuntimeOptions(config),
        /execution_contract_trustgraph_http_adapter_missing_api_token/
    );
});

test('Execution Contract TrustGraph runtime wiring does not fail startup when feature is disabled', () => {
    const config = createExecutionContractTrustGraphRuntimeConfig({
        enabled: false,
        adapter: {
            mode: 'http',
            baseUrl: null,
            apiToken: null,
            workspaceRef: null,
            targets: [],
            graphRagLimits: {
                maxQueryChars: 8000,
                entityLimit: 50,
                tripleLimit: 30,
                maxSubgraphSize: 1000,
                maxPathLength: 2,
                maxResponseChars: 12000,
                maxSources: 20,
                maxSourceUriChars: 2048,
                maxSourceTitleChars: 512,
            },
            stubMode: 'success',
        },
    });

    const resolved = resolveExecutionContractTrustGraphRuntimeOptions(config);
    assert.equal(resolved, undefined);
});

test('Execution Contract TrustGraph observability emits deny timeout and error events', async () => {
    const env = process.env as MutableEnv;
    const previousTraceToken = env.TRACE_API_TOKEN;
    const previousTurnstileSecret = env.TURNSTILE_SECRET_KEY;
    const previousTurnstileSite = env.TURNSTILE_SITE_KEY;
    const originalWarn = logger.warn;
    const observedEvents: Array<Record<string, unknown>> = [];

    env.TRACE_API_TOKEN = 'trace-secret';
    env.TURNSTILE_SECRET_KEY = 'turnstile-secret';
    env.TURNSTILE_SITE_KEY = 'turnstile-site';

    logger.warn = ((message: unknown) => {
        if (typeof message === 'object' && message !== null) {
            const payload = message as Record<string, unknown>;
            if (
                payload.event ===
                'chat.execution_contract_trustgraph.runtime_outcome'
            ) {
                observedEvents.push(payload);
            }
        }
        return undefined;
    }) as unknown as typeof logger.warn;

    type ExecutionContractTrustGraphOptions = NonNullable<
        CreateChatServiceOptions['executionContractTrustGraph']
    >;
    const run = async (input: {
        adapter: ExecutionContractTrustGraphOptions['adapter'];
        ownershipValidator: ExecutionContractTrustGraphOptions['scopeOwnershipValidator'];
    }) => {
        const server = await createTestServer({
            executionContractTrustGraph: {
                adapter: input.adapter,
                budget: {
                    timeoutMs: 50,
                    maxCalls: 1,
                },
                ownershipValidationPolicy:
                    TrustGraphOwnershipValidationPolicy.required({
                        policyId: 'chat_handler_runtime_policy',
                    }),
                scopeOwnershipValidator: input.ownershipValidator,
            },
        });

        try {
            const response = await fetch(`${server.url}/api/chat`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'X-Trace-Token': 'trace-secret',
                },
                body: JSON.stringify(
                    createChatRequest({
                        surfaceContext: {
                            userId: 'user_1',
                            channelId: 'project_1',
                        },
                    })
                ),
            });
            assert.equal(response.status, 200);
        } finally {
            await server.close();
        }
    };

    try {
        await run({
            adapter: new StubTrustGraphEvidenceAdapter('success'),
            ownershipValidator: createScopeOwnershipValidatorFromTenancyService(
                {
                    validatorId: 'backend_tenancy_v1',
                    service: {
                        validateScopeOwnership: async () => ({
                            owned: false,
                            checkedAt: TEST_TIMESTAMP,
                            evidence: ['ownership_lookup:deny'],
                            denialReason: 'tenant_mismatch',
                            details: 'scope is outside tenant boundary',
                        }),
                    },
                }
            ),
        });
        await run({
            adapter: new StubTrustGraphEvidenceAdapter('timeout'),
            ownershipValidator: createScopeOwnershipValidatorFromTenancyService(
                {
                    validatorId: 'backend_tenancy_v1',
                    service: {
                        validateScopeOwnership: async () => ({
                            owned: true,
                            checkedAt: TEST_TIMESTAMP,
                            evidence: ['ownership_lookup:allow'],
                        }),
                    },
                }
            ),
        });
        await run({
            adapter: new StubTrustGraphEvidenceAdapter('failure'),
            ownershipValidator: createScopeOwnershipValidatorFromTenancyService(
                {
                    validatorId: 'backend_tenancy_v1',
                    service: {
                        validateScopeOwnership: async () => ({
                            owned: true,
                            checkedAt: TEST_TIMESTAMP,
                            evidence: ['ownership_lookup:allow'],
                        }),
                    },
                }
            ),
        });

        assert.ok(
            observedEvents.some((event) => event.scopeDenied === true),
            'expected scope-denied observability event'
        );
        assert.ok(
            observedEvents.some((event) => event.timeout === true),
            'expected timeout observability event'
        );
        assert.ok(
            observedEvents.some((event) => event.adapterError === true),
            'expected adapter-error observability event'
        );
    } finally {
        logger.warn = originalWarn;
        env.TRACE_API_TOKEN = previousTraceToken;
        env.TURNSTILE_SECRET_KEY = previousTurnstileSecret;
        env.TURNSTILE_SITE_KEY = previousTurnstileSite;
    }
});
