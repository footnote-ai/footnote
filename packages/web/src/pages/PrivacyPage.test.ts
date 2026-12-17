/**
 * @description: Keeps the hosted privacy page route and consequential data disclosures explicit.
 * @footnote-scope: test
 * @footnote-module: PrivacyPageTests
 * @footnote-risk: low - Assertions cover public route and disclosure copy only.
 * @footnote-ethics: high - Tests protect people from misleading claims about records, sharing, and deletion.
 */

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

const webDirectory = path.join(process.cwd(), 'packages', 'web');
const sourceDirectory = path.join(webDirectory, 'src');
const pagesDirectory = path.join(sourceDirectory, 'pages');

const readSource = async (filePath: string): Promise<string> =>
    (await readFile(filePath, 'utf8')).replace(/\s+/g, ' ');

test('privacy route uses the public shell and remains separate from security documentation', async () => {
    const [appSource, pageSource, footerSource] = await Promise.all([
        readSource(path.join(sourceDirectory, 'App.tsx')),
        readSource(path.join(pagesDirectory, 'PrivacyPage.tsx')),
        readSource(
            path.join(sourceDirectory, 'components', 'PublicFooter.tsx')
        ),
    ]);

    assert.match(
        appSource,
        /<Route path="\/privacy" element=\{<PrivacyPage \/>\} \/>/
    );
    assert.match(pageSource, /<PublicPageLayout>/);
    assert.match(footerSource, /href="\/privacy">Privacy<\/a>/);
    assert.match(footerSource, /href="\/wiki\/security\/">/);
});

test('privacy page states hosted service scope and limits on provider assurances', async () => {
    const source = await readSource(
        path.join(pagesDirectory, 'PrivacyPage.tsx')
    );

    assert.match(source, /ai\.jordanmakes\.dev/);
    assert.match(source, /document\.title = 'Privacy \| Footnote'/);
    assert.match(source, /without signing in/);
    assert.match(source, /current[\s\S]*model routing[\s\S]*not been verified/);
    assert.match(source, /request-side setting[\s\S]*does not prove/);
    assert.match(
        source,
        /other Footnote deployments can use[\s\S]*different[\s\S]*settings/
    );
});

test('privacy page explains traces, shared answers, and diagnostic capture limits', async () => {
    const source = await readSource(
        path.join(pagesDirectory, 'PrivacyPage.tsx')
    );

    assert.match(source, /without signing in[\s\S]*response ID/);
    assert.match(source, /public for 7 days/);
    assert.match(
        source,
        /refreshing or closing[\s\S]*removes the[\s\S]*control/
    );
    assert.match(source, /operator-only diagnostic setting/);
    assert.match(
        source,
        /save your message[\s\S]*information Footnote uses to prepare an answer/
    );
    assert.match(
        source,
        /documented pre-production policy[\s\S]*remain until an operator deletes them/
    );
    assert.match(
        source,
        /whether[\s\S]*capture is enabled[\s\S]*any such records are[\s\S]*not been confirmed/i
    );
    assert.match(
        source,
        /Users[\s\S]*cannot view or delete these records themselves/
    );
    assert.match(source, /Report Issue asks for[\s\S]*your[\s\S]*consent/);
    assert.match(
        source,
        /if[\s\S]*you decline, no incident record is created/i
    );
    assert.match(
        source,
        /It does not remove response[\s\S]*diagnostic records/
    );
    assert.match(
        source,
        /incident records can keep[\s\S]*status and response history/i
    );
});

test('privacy page links to account controls and supporting privacy details', async () => {
    const source = await readSource(
        path.join(pagesDirectory, 'PrivacyPage.tsx')
    );

    assert.match(source, /to="\/account"/);
    assert.match(source, /href="\/wiki\/security\/"/);
    assert.match(source, /mailto:footnote-security@protonmail\.com/);
    assert.match(source, /jordanmakes\.dev\/privacy/);
    assert.match(source, /docs\/architecture\/provider-retention\.md/);
    assert.match(source, /2026-09-pre-production-debug-data-handling\.md/);
    assert.match(source, /docs\/architecture\/incident-handling\.md/);
    assert.match(
        source,
        /hosted instance's log access[\s\S]*time logs and backups are kept/
    );
});
