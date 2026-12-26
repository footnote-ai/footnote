/**
 * @description: Verifies bounded operator configuration for Discord text attachment reads.
 * @footnote-scope: test
 * @footnote-module: DiscordTextAttachmentConfigTests
 * @footnote-risk: low - Tests guard invalid or unbounded attachment-read settings.
 * @footnote-ethics: medium - Attachment limits constrain prompt size and remote reads.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { buildServiceSections } from '../src/config/sections/services.js';

const getDiscordTextAttachmentLimits = (env: NodeJS.ProcessEnv = {}) =>
    buildServiceSections(env, () => undefined).chatWorkflow.contextIntegrations
        .discordTextAttachments;

test('Discord text attachment limits keep the existing bounded defaults', () => {
    assert.deepEqual(getDiscordTextAttachmentLimits(), {
        maxFiles: 5,
        maxFileBytes: 64 * 1024,
        maxTotalBytes: 128 * 1024,
        timeoutMs: 8_000,
    });
});

test('Discord text attachment limits accept safe in-range overrides', () => {
    assert.deepEqual(
        getDiscordTextAttachmentLimits({
            CHAT_CONTEXT_DISCORD_TEXT_ATTACHMENT_MAX_FILES: '8',
            CHAT_CONTEXT_DISCORD_TEXT_ATTACHMENT_MAX_FILE_BYTES: '131072',
            CHAT_CONTEXT_DISCORD_TEXT_ATTACHMENT_MAX_TOTAL_BYTES: '262144',
            CHAT_CONTEXT_DISCORD_TEXT_ATTACHMENT_TIMEOUT_MS: '12000',
        }),
        {
            maxFiles: 8,
            maxFileBytes: 131_072,
            maxTotalBytes: 262_144,
            timeoutMs: 12_000,
        }
    );
});

test('Discord text attachment limits fall back on invalid or unsafe values', () => {
    const warnings: string[] = [];
    const { chatWorkflow } = buildServiceSections(
        {
            CHAT_CONTEXT_DISCORD_TEXT_ATTACHMENT_MAX_FILES: '9',
            CHAT_CONTEXT_DISCORD_TEXT_ATTACHMENT_MAX_FILE_BYTES: '262145',
            CHAT_CONTEXT_DISCORD_TEXT_ATTACHMENT_MAX_TOTAL_BYTES: 'Infinity',
            CHAT_CONTEXT_DISCORD_TEXT_ATTACHMENT_TIMEOUT_MS: '9007199254740992',
        },
        (message) => warnings.push(message)
    );

    assert.deepEqual(chatWorkflow.contextIntegrations.discordTextAttachments, {
        maxFiles: 5,
        maxFileBytes: 64 * 1024,
        maxTotalBytes: 128 * 1024,
        timeoutMs: 8_000,
    });
    assert.equal(warnings.length, 4);
    for (const key of [
        'CHAT_CONTEXT_DISCORD_TEXT_ATTACHMENT_MAX_FILES',
        'CHAT_CONTEXT_DISCORD_TEXT_ATTACHMENT_MAX_FILE_BYTES',
        'CHAT_CONTEXT_DISCORD_TEXT_ATTACHMENT_MAX_TOTAL_BYTES',
        'CHAT_CONTEXT_DISCORD_TEXT_ATTACHMENT_TIMEOUT_MS',
    ]) {
        assert.ok(warnings.some((warning) => warning.includes(key)));
    }
});
