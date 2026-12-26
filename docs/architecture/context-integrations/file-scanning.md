# File Scanning Context Integration

This document describes the backend-owned `file_scan` context integration.

`file_scan` runs in workflow context-step execution and provides attachment
grounding signals before generation. It is advisory and fail-open.

## Scope

`file_scan` currently handles:

- image attachments (via backend image-description task service)
- eligible Discord text attachments (read as untrusted context evidence only
  on backend-authenticated trusted-service requests)
- non-image attachments (as typed attachment context metadata)

It does not grant terminal authority or policy authority.

## Discord text attachments

Text reads run only when the parsed surface is Discord, the backend has
authenticated the caller as a trusted service, and the adapter reports an
explicit invocation trigger (`submit` for a slash command or `invoked` for an
explicit mention or reply to Footnote). Direct, alias-candidate, and catchup
triggers do not authorize text reads. The surface value alone does not
authorize a CDN read. This authority is derived by the backend and stays
outside the request body and serialized workflow state. The backend fetches
HTTPS URLs from `cdn.discordapp.com` or `media.discordapp.net`; redirects are
rejected. Files must use a supported text extension or text MIME type, decode
as strict UTF-8, and contain no unsupported control characters. The supported
extensions are `.txt`, `.md`, `.markdown`, `.csv`, `.tsv`, `.json`, `.jsonl`,
`.ndjson`, `.yaml`, `.yml`, `.toml`, `.ini`, `.conf`, `.log`, and `.xml`. These
format and host rules are fixed in code.

Attachment contents are JSON-encoded as untrusted advisory evidence for the
normal chat model input. They are not appended to `latestUserInput`, and raw
Discord text is excluded from persisted workflow artifacts. The configured chat
model provider may receive this evidence. The existing opt-in
`FOOTNOTE_DEBUG_CAPTURE_MODEL_IO=true` can persist other serialized model
messages, bounded/redacted to 16,384 code units. File-scan attachment evidence
is replaced with a content-free marker in captured inputs, and captured output
is omitted for attempts that received attachment text.

Discord attachment citations use content-free internal references of the form
`urn:footnote:attachment:discord:<slot>`, where `slot` is the attachment's
1-based position in the request. They omit CDN URLs, signed query strings,
filenames, and Discord attachment IDs, and are displayed as text rather than
external links.

Operators can tune four resource limits in the `chat-workflow` section of
`footnote.yaml`. Invalid, non-integer, unsafe, or out-of-range values warn and
fall back to the default.

| Environment setting                                    | `footnote.yaml` key                                    | Default | Allowed range |
| ------------------------------------------------------ | ------------------------------------------------------ | ------: | ------------: |
| `CHAT_CONTEXT_DISCORD_TEXT_ATTACHMENT_MAX_FILES`       | `chat-context-discord-text-attachment-max-files`       |       5 |          1–10 |
| `CHAT_CONTEXT_DISCORD_TEXT_ATTACHMENT_MAX_FILE_BYTES`  | `chat-context-discord-text-attachment-max-file-bytes`  |  65,536 |     1–262,144 |
| `CHAT_CONTEXT_DISCORD_TEXT_ATTACHMENT_MAX_TOTAL_BYTES` | `chat-context-discord-text-attachment-max-total-bytes` | 131,072 |     1–524,288 |
| `CHAT_CONTEXT_DISCORD_TEXT_ATTACHMENT_TIMEOUT_MS`      | `chat-context-discord-text-attachment-timeout-ms`      |   8,000 |      1–30,000 |

Example using the defaults:

```yaml
chat-workflow:
    chat-context-discord-text-attachment-max-files: 5
    chat-context-discord-text-attachment-max-file-bytes: 65536
    chat-context-discord-text-attachment-max-total-bytes: 131072
    chat-context-discord-text-attachment-timeout-ms: 8000
```

The per-file limit applies while each response is streamed. Concurrent reads
share the combined byte budget, so a response is cancelled when the aggregate
would exceed it. The configured timeout is one reader-call deadline across all
selected files; workflow cancellation can end the read sooner.

When every generation profile reachable by a route with no Ollama candidates
declares a positive `maxInputTokens`, model-input assembly also limits
attachment text to the estimated prompt capacity left after the other
messages. If any reachable profile has no declared input limit, the existing
attachment byte limits remain the only attachment-text cap.

The Ollama profile's static `maxInputTokens` does not establish the deployed
runtime's `num_ctx`, and no authoritative runtime context limit currently
reaches model-input assembly. If any reachable generation candidate uses
Ollama, recognized Discord text attachment data is omitted from generation
messages and its content-free model-input disposition is `omitted`. This guard
only excludes attachment text; it does not guarantee that the rest of a prompt
fits an unknown runtime context. Routes without Ollama candidates retain the
profile-based behavior above.

## Execution model

`file_scan` is emitted through planner application when chat attachments are
present. The workflow engine executes it through the context-step executor
registry.

### Behavior

- Requested + eligible with attachments: executes and returns context messages
  and citation-style sources.
- Requested + eligible with no attachments: skipped with `tool_not_used`.
- Not requested or not eligible: skipped with `tool_not_requested` (or incoming
  reason code).

## Fail-open semantics

If image-description execution fails for an attachment, the integration logs a
warning, emits a degraded attachment message, and continues execution.

Generation is not blocked by file scanning failures.

## Provenance and sources

`file_scan` outputs `sources` entries in context-step results so downstream
metadata can include attachment influence in citations/provenance surfaces.
