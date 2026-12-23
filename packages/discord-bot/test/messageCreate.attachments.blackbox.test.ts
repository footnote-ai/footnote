/**
 * @description: Verifies a direct Discord mention forwards its question and text attachment metadata.
 * @footnote-scope: test
 * @footnote-module: DiscordAttachmentAcceptanceTest
 * @footnote-risk: medium - A routing regression can silently drop an attached user input.
 * @footnote-ethics: medium - Uses synthetic attachment metadata without reading or logging file contents.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import type { Message } from 'discord.js';
import type { PostChatRequest } from '@footnote/contracts/web';

import { botApi } from '../src/api/botApi.js';
import { MessageCreate } from '../src/events/MessageCreate.js';
import { MessageProcessor } from '../src/utils/MessageProcessor.js';
import { ResponseHandler } from '../src/utils/response/ResponseHandler.js';

type SyntheticAttachment = {
    id: string;
    name: string;
    url: string;
    contentType: string;
    size: number;
};

type MessageCreateProcessorAccess = {
    messageProcessor: {
        processMessage: (
            message: Message,
            directReply: boolean,
            trigger: string
        ) => Promise<void>;
    };
};

test('a directly mentioned Discord message forwards its question and text attachment to chat', async () => {
    const attachment: SyntheticAttachment = {
        id: 'synthetic-text-attachment',
        name: 'message.txt',
        url: 'https://cdn.discordapp.com/attachments/synthetic/message.txt',
        contentType: 'text/plain; charset=utf-8',
        size: 13_000,
    };
    const attachmentValues = [attachment];
    const message = {
        id: 'synthetic-discord-message',
        content: '<@bot-1> thoughts about the attached?',
        guildId: 'synthetic-guild',
        channelId: 'synthetic-channel',
        createdTimestamp: Date.now(),
        author: {
            id: 'synthetic-user',
            bot: false,
            username: 'Synthetic user',
        },
        client: {
            user: {
                id: 'bot-1',
                username: 'FootnoteBot',
            },
        },
        attachments: {
            size: attachmentValues.length,
            map: <T>(callback: (value: SyntheticAttachment) => T): T[] =>
                attachmentValues.map(callback),
        },
        embeds: [],
        mentions: {
            users: {
                has: (userId: string) => userId === 'bot-1',
                values: () =>
                    [
                        {
                            id: 'bot-1',
                            username: 'FootnoteBot',
                            bot: true,
                        },
                    ].values(),
            },
            repliedUser: null,
        },
        reference: undefined,
        channel: {
            id: 'synthetic-channel',
            type: 'GUILD_TEXT',
            isThread: () => false,
            isTextBased: () => true,
            messages: {
                fetch: async () => new Map<string, Message>(),
            },
        },
    } as unknown as Message;

    const originalChatViaApi = botApi.chatViaApi;
    const originalStartTyping = ResponseHandler.prototype.startTyping;
    const originalStopTyping = ResponseHandler.prototype.stopTyping;
    const chatRequests: PostChatRequest[] = [];
    botApi.chatViaApi = async (request) => {
        chatRequests.push(request);
        return { action: 'ignore', metadata: null };
    };
    ResponseHandler.prototype.startTyping = async () => undefined;
    ResponseHandler.prototype.stopTyping = () => undefined;

    try {
        const processor = new MessageProcessor();
        const event = new MessageCreate({ contextManager: null });
        const eventAccess = event as unknown as MessageCreateProcessorAccess;
        eventAccess.messageProcessor.processMessage = (
            incomingMessage,
            directReply,
            trigger
        ) => processor.processMessage(incomingMessage, directReply, trigger);

        await event.execute(message);

        assert.equal(chatRequests.length, 1);
        assert.equal(chatRequests[0]?.surface, 'discord');
        assert.equal(chatRequests[0]?.trigger.kind, 'invoked');
        assert.ok(
            chatRequests[0]?.latestUserInput.includes(
                'thoughts about the attached?'
            )
        );
        assert.deepEqual(chatRequests[0]?.attachments, [
            {
                kind: 'file',
                url: attachment.url,
                contentType: attachment.contentType,
            },
        ]);
    } finally {
        botApi.chatViaApi = originalChatViaApi;
        ResponseHandler.prototype.startTyping = originalStartTyping;
        ResponseHandler.prototype.stopTyping = originalStopTyping;
    }
});
