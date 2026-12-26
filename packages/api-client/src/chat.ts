/**
 * @description: Chat endpoint methods used by Footnote web and Discord clients.
 * @footnote-scope: utility
 * @footnote-module: SharedChatApi
 * @footnote-risk: medium - Chat API failures can break primary user conversation paths.
 * @footnote-ethics: medium - Stable chat transport keeps backend reasoning and provenance visible to users.
 */
import type {
    GetChatProfilesResponse,
    PostChatRequest,
    PostChatResponse,
} from '@footnote/contracts/web';
import type { ToolExecutionContext } from '@footnote/contracts/policy';
import type { ApiRequester } from './client.js';
import {
    loadGetChatProfilesResponseValidator,
    loadPostChatResponseValidator,
} from './lazyWebValidators.js';

export type CreateChatApiOptions = {
    traceApiToken?: string;
    discordAdapterToken?: string;
};

export type UnknownChatActionResponse = {
    action: string;
    [key: string]: unknown;
};

export type ChatQuestionOptions = {
    turnstileToken?: string;
    signal?: AbortSignal;
    onRequestStarted?: () => void;
};

export type DiscordChatApiResponse =
    PostChatResponse | UnknownChatActionResponse;

export type ChatToolExecutionContext = ToolExecutionContext;

export type ChatApi = {
    getChatProfiles: (options?: {
        signal?: AbortSignal;
    }) => Promise<GetChatProfilesResponse>;
    chatViaApi: (
        request: PostChatRequest,
        options?: { signal?: AbortSignal }
    ) => Promise<DiscordChatApiResponse>;
    chatQuestion: (
        request: PostChatRequest,
        options?: ChatQuestionOptions
    ) => Promise<PostChatResponse>;
};

const isChatApiResponse = (value: unknown): value is DiscordChatApiResponse =>
    Boolean(
        value &&
        typeof value === 'object' &&
        typeof (value as { action?: unknown }).action === 'string' &&
        (value as { action: string }).action.trim().length > 0
    );

export const createChatApi = (
    requestJson: ApiRequester,
    { traceApiToken, discordAdapterToken }: CreateChatApiOptions = {}
): ChatApi => {
    /**
     * @api.operationId: getChatProfiles
     * @api.path: GET /api/chat/profiles
     */
    const getChatProfiles = async (options?: {
        signal?: AbortSignal;
    }): Promise<GetChatProfilesResponse> => {
        const validateResponse = await loadGetChatProfilesResponseValidator();

        const response = await requestJson<GetChatProfilesResponse>(
            '/api/chat/profiles',
            {
                method: 'GET',
                signal: options?.signal,
                cache: 'no-store',
                validateResponse,
            }
        );

        return response.data;
    };

    /**
     * @api.operationId: postChat
     * @api.path: POST /api/chat
     */
    const chatViaApi = async (
        request: PostChatRequest,
        options?: { signal?: AbortSignal }
    ): Promise<DiscordChatApiResponse> => {
        const headers: Record<string, string> = {};

        if (discordAdapterToken) {
            headers['X-Discord-Adapter-Token'] = discordAdapterToken;
        }
        if (traceApiToken) {
            headers['X-Trace-Token'] = traceApiToken;
        }

        const response = await requestJson<unknown>('/api/chat', {
            method: 'POST',
            headers,
            body: request,
            signal: options?.signal,
        });

        if (!isChatApiResponse(response.data)) {
            throw new Error(
                'Chat API response did not include an action discriminator.'
            );
        }

        return response.data;
    };

    /**
     * @api.operationId: postChat
     * @api.path: POST /api/chat
     */
    const chatQuestion = async (
        request: PostChatRequest,
        options?: ChatQuestionOptions
    ): Promise<PostChatResponse> => {
        const validateResponse = await loadPostChatResponseValidator();
        const headers: Record<string, string> = {};

        if (options?.turnstileToken) {
            headers['x-turnstile-token'] = options.turnstileToken;
        }
        if (request.sessionId) {
            headers['x-session-id'] = request.sessionId;
        }

        options?.onRequestStarted?.();
        const response = await requestJson<PostChatResponse>('/api/chat', {
            method: 'POST',
            headers,
            body: request,
            signal: options?.signal,
            validateResponse,
        });

        return response.data;
    };

    return {
        getChatProfiles,
        chatViaApi,
        chatQuestion,
    };
};
