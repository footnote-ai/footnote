/**
 * @description: Explains data handling for the hosted Footnote service and links to practical account controls.
 * @footnote-scope: web
 * @footnote-module: PrivacyPage
 * @footnote-risk: medium - Inaccurate disclosures could mislead visitors about records, providers, or deletion.
 * @footnote-ethics: high - The page explains consequential privacy limits and available controls.
 */

import { useEffect } from 'react';
import PublicPageLayout from '@components/PublicPageLayout';
import { Link } from 'react-router-dom';

const PrivacyPage = (): JSX.Element => {
    useEffect(() => {
        const previousTitle = document.title;
        document.title = 'Privacy | Footnote';

        return (): void => {
            document.title = previousTitle;
        };
    }, []);

    return (
        <PublicPageLayout>
            <main id="main-content" className="public-page__main">
                <section
                    className="public-page__intro"
                    aria-labelledby="privacy-title"
                >
                    <h1 id="privacy-title">Privacy</h1>
                    <p>
                        You can use the hosted Footnote service at{' '}
                        <a href="https://ai.jordanmakes.dev">
                            ai.jordanmakes.dev
                        </a>{' '}
                        without signing in. Messages are still processed and
                        some response details are recorded. This page describes
                        that hosted service; other Footnote deployments can use
                        different settings.
                    </p>
                </section>

                <section
                    className="public-page__section"
                    aria-labelledby="privacy-messages-title"
                >
                    <h2 id="privacy-messages-title">Messages and providers</h2>
                    <p>
                        Footnote sends your message and the context needed for a
                        response to the configured model service. Depending on
                        the operator's settings and the feature you use, that
                        can involve OpenRouter, OpenAI, Ollama, or other
                        services for images, voice, search, or document
                        retrieval. The current model routing, search services,
                        and provider account settings for this hosted instance
                        have not been verified.
                    </p>
                    <p>
                        A request-side setting such as asking a provider not to
                        store a response does not prove how that provider or an
                        upstream model handles retention, review, or training.
                        See the{' '}
                        <a href="https://github.com/footnote-ai/footnote/blob/main/docs/architecture/provider-retention.md">
                            provider retention notes
                        </a>{' '}
                        for the limits of those settings.
                    </p>
                </section>

                <section
                    className="public-page__section"
                    aria-labelledby="privacy-accounts-title"
                >
                    <h2 id="privacy-accounts-title">Accounts and memory</h2>
                    <p>
                        If you sign in, Footnote stores the identity-provider
                        identifiers needed to recognize your account. It does
                        not keep your provider's email address or display-name
                        claims. Linking Discord is optional; a linked account
                        stores your Discord ID and username.
                    </p>
                    <p>
                        Footnote saves a memory only when you choose to save it.
                        You can view, edit, or delete saved memories, export
                        account data, or delete your account from the{' '}
                        <Link to="/account">account page</Link>. Memories may be
                        used as context in web chat or in a Discord account you
                        linked.
                    </p>
                </section>

                <section
                    className="public-page__section"
                    aria-labelledby="privacy-traces-title"
                >
                    <h2 id="privacy-traces-title">Traces and shared answers</h2>
                    <p>
                        Footnote keeps response traces with execution details
                        and response information. A limited trace can be
                        retrieved without signing in by someone who has its
                        response ID, so treat that ID like a link when you share
                        it. A trace is not a full conversation transcript.
                    </p>
                    <p>
                        If you publish an answer, its link is public for 7 days.
                        You can remove it sooner only while the original chat
                        stays open; refreshing or closing the chat removes the
                        control. A small record that the link existed can remain
                        for 7 more days after it expires.
                    </p>
                </section>

                <section
                    className="public-page__section"
                    aria-labelledby="privacy-diagnostics-title"
                >
                    <h2 id="privacy-diagnostics-title">
                        Diagnostics, reports, and deletion
                    </h2>
                    <p>
                        If enabled, an operator-only diagnostic setting can save
                        your message and the information Footnote uses to
                        prepare an answer. That can include internal
                        instructions, information looked up for your request,
                        tool exchanges, intermediate text, possible replies, and
                        the final answer. The setting limits how much it saves
                        and redacts common credential patterns. Footnote's
                        documented pre-production policy permits these records
                        to remain until an operator deletes them. Whether
                        capture is enabled or any such records are present on
                        this hosted instance has not been confirmed. Users
                        cannot view or delete these records themselves.
                    </p>
                    <p>
                        Deleting your account removes its saved memories and
                        linked identity and Discord records. It does not remove
                        response traces, diagnostic records, provider-held data,
                        or incident records. Account export does not include
                        provider data or the full operator incident record.
                        Incident records can keep their status and response
                        history after personal account details are cleared.
                    </p>
                    <p>
                        If you report a problem, share only the details needed
                        to investigate it. In Discord, Report Issue asks for
                        your consent before it creates an incident record. If
                        you decline, no incident record is created. Read the{' '}
                        <a href="https://github.com/footnote-ai/footnote/blob/main/docs/architecture/incident-handling.md">
                            incident handling documentation
                        </a>{' '}
                        for details. For a security report, use{' '}
                        <a href="mailto:footnote-security@protonmail.com">
                            footnote-security@protonmail.com
                        </a>
                        .
                    </p>
                </section>

                <section
                    className="public-page__section"
                    aria-labelledby="privacy-retention-title"
                >
                    <h2 id="privacy-retention-title">
                        Retention and more detail
                    </h2>
                    <p>
                        The service can keep response traces and incident
                        records after a chat. This hosted instance's log access
                        and the time logs and backups are kept have not been
                        confirmed. Other Footnote deployments may use different
                        storage, provider, and deletion settings.
                    </p>
                    <p>
                        Read the{' '}
                        <a href="/wiki/security/">security documentation</a>,
                        the{' '}
                        <a href="https://github.com/footnote-ai/footnote/blob/main/docs/decisions/2026-09-pre-production-debug-data-handling.md">
                            diagnostic data decision
                        </a>
                        , or the{' '}
                        <a href="https://www.jordanmakes.dev/privacy">
                            JordanMakes privacy page
                        </a>
                        .
                    </p>
                </section>
            </main>
        </PublicPageLayout>
    );
};

export default PrivacyPage;
