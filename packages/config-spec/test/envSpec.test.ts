/**
 * @description: Verifies canonical environment defaults shared across runtime packages.
 * @footnote-scope: test
 * @footnote-module: EnvironmentSpecTests
 * @footnote-risk: medium - Incorrect defaults can silently route production requests to the wrong model.
 * @footnote-ethics: medium - Model defaults affect cost, quality, and the provenance users receive.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import {
    envConfigSourceByKey,
    envDefaultValues,
    envSpecByKey,
    settingsSpecEntries,
} from '../src/index.js';

test('OpenAI defaults use the balanced GPT-5.6 Terra profile', () => {
    assert.equal(envDefaultValues.DEFAULT_MODEL, 'gpt-5.6-terra');
    assert.equal(envDefaultValues.DEFAULT_PROFILE_ID, 'openai-text-medium');
});

test('image prompting defaults to the request-local GPT-5.6 Luna model', () => {
    assert.equal(envDefaultValues.IMAGE_DEFAULT_TEXT_MODEL, 'gpt-5.6-luna');
    assert.equal(
        envDefaultValues.IMAGE_DEFAULT_IMAGE_MODEL,
        'gpt-image-1-mini'
    );
});

test('presentation defaults stay disabled but select the tested profile and timeout', () => {
    assert.equal(envDefaultValues.CHAT_PRESENTATION_ENABLED, false);
    assert.equal(
        envDefaultValues.CHAT_PRESENTATION_PROFILE_ID,
        'openrouter-deepseek-v4-flash-0731'
    );
    assert.equal(envDefaultValues.CHAT_PRESENTATION_TIMEOUT_MS, 90000);
    assert.equal(
        envSpecByKey.CHAT_WORKFLOW_MAX_TOKENS_TOTAL_OVERRIDE?.kind,
        'integer'
    );
    assert.deepEqual(
        settingsSpecEntries.find(
            (entry) =>
                entry.envKey === 'CHAT_WORKFLOW_MAX_TOKENS_TOTAL_OVERRIDE'
        )?.path,
        ['chat-workflow', 'max-tokens-total-override']
    );
});

test('workflow allowance overrides use canonical YAML paths', () => {
    const overrides = [
        [
            'CHAT_WORKFLOW_MAX_WORKFLOW_STEPS_OVERRIDE',
            ['chat-workflow', 'max-workflow-steps-override'],
        ],
        [
            'CHAT_WORKFLOW_MAX_TOOL_CALLS_OVERRIDE',
            ['chat-workflow', 'max-tool-calls-override'],
        ],
        [
            'CHAT_WORKFLOW_MAX_DELIBERATION_CALLS_OVERRIDE',
            ['chat-workflow', 'max-deliberation-calls-override'],
        ],
        [
            'CHAT_WORKFLOW_MAX_SEARCH_RECOVERY_CYCLES',
            ['chat-workflow', 'max-search-recovery-cycles'],
        ],
        [
            'CHAT_WORKFLOW_MAX_TOKENS_TOTAL_OVERRIDE',
            ['chat-workflow', 'max-tokens-total-override'],
        ],
        [
            'CHAT_WORKFLOW_MAX_DURATION_MS_OVERRIDE',
            ['chat-workflow', 'max-duration-ms-override'],
        ],
    ] as const;

    for (const [envKey, path] of overrides) {
        assert.equal(envSpecByKey[envKey]?.kind, 'integer');
        assert.equal(envConfigSourceByKey[envKey], 'settings_yaml');
        assert.deepEqual(
            settingsSpecEntries.find((entry) => entry.envKey === envKey)?.path,
            path
        );
    }
});

test('Discord adapter token is a shared secret used by backend and bot', () => {
    const tokenSpec = envSpecByKey.DISCORD_ADAPTER_API_TOKEN;

    assert.equal(tokenSpec?.secret, true);
    assert.equal(tokenSpec?.owner, 'shared');
    assert.deepEqual(tokenSpec?.usedBy, [
        'packages/backend/src/config/sections/services.ts',
        'packages/discord-bot/src/config/runtime.ts',
    ]);
});

test('Discord text attachment limits are bounded runtime settings in footnote.yaml', () => {
    const limits = [
        [
            'CHAT_CONTEXT_DISCORD_TEXT_ATTACHMENT_MAX_FILES',
            5,
            ['chat-workflow', 'chat-context-discord-text-attachment-max-files'],
        ],
        [
            'CHAT_CONTEXT_DISCORD_TEXT_ATTACHMENT_MAX_FILE_BYTES',
            65536,
            [
                'chat-workflow',
                'chat-context-discord-text-attachment-max-file-bytes',
            ],
        ],
        [
            'CHAT_CONTEXT_DISCORD_TEXT_ATTACHMENT_MAX_TOTAL_BYTES',
            131072,
            [
                'chat-workflow',
                'chat-context-discord-text-attachment-max-total-bytes',
            ],
        ],
        [
            'CHAT_CONTEXT_DISCORD_TEXT_ATTACHMENT_TIMEOUT_MS',
            8000,
            [
                'chat-workflow',
                'chat-context-discord-text-attachment-timeout-ms',
            ],
        ],
    ] as const;

    for (const [envKey, defaultValue, path] of limits) {
        assert.equal(envDefaultValues[envKey], defaultValue);
        assert.equal(envSpecByKey[envKey]?.kind, 'integer');
        assert.equal(envConfigSourceByKey[envKey], 'settings_yaml');
        assert.deepEqual(
            settingsSpecEntries.find((entry) => entry.envKey === envKey)?.path,
            path
        );
    }
    assert.match(
        envSpecByKey.CHAT_CONTEXT_DISCORD_TEXT_ATTACHMENT_MAX_FILES
            ?.description ?? '',
        /1 through 8/u
    );
});

test('voice default mode is editable in setup YAML and defaults to Standard', () => {
    assert.equal(envDefaultValues.VOICE_DEFAULT_MODE, 'standard');
    assert.equal(envConfigSourceByKey.VOICE_DEFAULT_MODE, 'settings_yaml');
    assert.deepEqual(
        settingsSpecEntries.find(
            (entry) => entry.envKey === 'VOICE_DEFAULT_MODE'
        )?.path,
        ['voice', 'default-mode']
    );
});

test('Voice answer token ceiling is editable in setup YAML and defaults to auto', () => {
    assert.equal(envDefaultValues.VOICE_MAX_ANSWER_TOKENS, 'auto');
    assert.equal(envConfigSourceByKey.VOICE_MAX_ANSWER_TOKENS, 'settings_yaml');
    assert.deepEqual(
        settingsSpecEntries.find(
            (entry) => entry.envKey === 'VOICE_MAX_ANSWER_TOKENS'
        )?.path,
        ['voice', 'max-answer-tokens']
    );
    assert.equal(
        settingsSpecEntries.find(
            (entry) => entry.envKey === 'VOICE_MAX_ANSWER_TOKENS'
        )?.kind,
        'integer_or_auto'
    );
});

test('Voice progress phrase overrides use the speech settings path', () => {
    assert.equal(envSpecByKey.BOT_PROFILE_TTS_PROGRESS_PHRASES.kind, 'csv');
    assert.equal(
        envConfigSourceByKey.BOT_PROFILE_TTS_PROGRESS_PHRASES,
        'settings_yaml'
    );
    assert.deepEqual(
        settingsSpecEntries.find(
            (entry) => entry.envKey === 'BOT_PROFILE_TTS_PROGRESS_PHRASES'
        )?.path,
        ['speech', 'tts-progress-phrases']
    );
});

test('retired presentation validator settings are absent from the config spec', () => {
    assert.equal(
        Object.prototype.hasOwnProperty.call(
            envSpecByKey,
            'CHAT_PRESENTATION_VALIDATOR_PROFILE_ID'
        ),
        false
    );
    assert.equal(
        Object.prototype.hasOwnProperty.call(
            envSpecByKey,
            'CHAT_PRESENTATION_VALIDATOR_TIMEOUT_MS'
        ),
        false
    );
});

test('account auth keeps bootstrap values out of settings and the secret in env', () => {
    assert.equal(envConfigSourceByKey.OIDC_ISSUER_URL, 'bootstrap_env');
    assert.equal(envConfigSourceByKey.OIDC_CLIENT_ID, 'bootstrap_env');
    assert.equal(envConfigSourceByKey.OIDC_REDIRECT_URI, 'bootstrap_env');
    assert.equal(envConfigSourceByKey.OIDC_ADMIN_IDENTITIES, 'bootstrap_env');
    assert.equal(envConfigSourceByKey.OIDC_CLIENT_SECRET, 'secret_env');
    assert.equal(envSpecByKey.OIDC_CLIENT_SECRET.secret, true);
});

test('Discord generation profile binding remains bootstrap-only and optional', () => {
    assert.equal(envConfigSourceByKey.BOT_GENERATE_PROFILE_ID, 'bootstrap_env');
    assert.equal(envSpecByKey.BOT_GENERATE_PROFILE_ID.required, false);
    assert.equal(envSpecByKey.BOT_GENERATE_PROFILE_ID.secret, false);
    assert.equal(
        envSpecByKey.BOT_GENERATE_PROFILE_ID.defaultValue.kind,
        'none'
    );
});

test('TrustGraph target sets remain deployment configuration instead of settings YAML', () => {
    assert.equal(
        envConfigSourceByKey.EXECUTION_CONTRACT_TRUSTGRAPH_TARGETS,
        'bootstrap_env'
    );
    assert.equal(
        envSpecByKey.EXECUTION_CONTRACT_TRUSTGRAPH_TARGETS.secret,
        false
    );
    assert.equal(
        envConfigSourceByKey.EXECUTION_CONTRACT_TRUSTGRAPH_ENABLED,
        'bootstrap_env'
    );
    assert.equal(
        envConfigSourceByKey.EXECUTION_CONTRACT_TRUSTGRAPH_ADAPTER_MODE,
        'bootstrap_env'
    );
    assert.equal(
        envConfigSourceByKey.EXECUTION_CONTRACT_TRUSTGRAPH_BASE_URL,
        'bootstrap_env'
    );
    assert.equal(
        envConfigSourceByKey.FOOTNOTE_PUBLIC_NYC_SEPT11_RECORDS_ENABLED,
        'bootstrap_env'
    );
});
