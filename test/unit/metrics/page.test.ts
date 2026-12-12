// The metrics page's HTML: one document with its style and script inline under a nonce, a content security policy that
// allows nothing else, and nothing loaded from anywhere.
import * as assert from 'node:assert/strict';
import { contentSecurityPolicy, renderPage } from '../../../src/metrics/page';

const NONCE = '0123456789abcdef0123456789abcdef';

/** Every opening tag of `tag` in `html`, as written. */
function tagsOf(html: string, tag: string): string[] {
  return html.match(new RegExp(`<${tag}\\b[^>]*>`, 'gi')) ?? [];
}

describe('contentSecurityPolicy', () => {
  it("allows nothing but the page's own style and script, by nonce", () => {
    assert.equal(contentSecurityPolicy('n'), "default-src 'none'; style-src 'nonce-n'; script-src 'nonce-n'");
  });
});

describe('renderPage', () => {
  it('puts the content security policy for its nonce in a meta tag', () => {
    const metas = tagsOf(renderPage(NONCE), 'meta').filter((tag) => /http-equiv="Content-Security-Policy"/i.test(tag));
    assert.equal(metas.length, 1, metas.join('\n'));
    assert.ok(metas[0]?.includes(`content="${contentSecurityPolicy(NONCE)}"`), metas[0]);
  });

  it('puts the nonce on the style', () => {
    const styles = tagsOf(renderPage(NONCE), 'style');
    assert.ok(styles.length > 0, 'the page has no style');
    for (const tag of styles) {
      assert.ok(tag.includes(`nonce="${NONCE}"`), tag);
    }
  });

  it('puts the nonce on the script', () => {
    const scripts = tagsOf(renderPage(NONCE), 'script');
    assert.ok(scripts.length > 0, 'the page has no script');
    for (const tag of scripts) {
      assert.ok(tag.includes(`nonce="${NONCE}"`), tag);
    }
  });

  it('uses the nonce it is given, not a fixed one', () => {
    const other = 'fedcba9876543210fedcba9876543210';
    const html = renderPage(other);
    assert.ok(html.includes(`nonce="${other}"`));
    assert.ok(!html.includes(NONCE));
  });

  it('loads nothing: no src or href attribute', () => {
    const html = renderPage(NONCE);
    assert.doesNotMatch(html, /\bsrc\s*=/i);
    assert.doesNotMatch(html, /\bhref\s*=/i);
  });

  it('names no web address', () => {
    // `http-equiv` of the policy's meta tag is an attribute name, not an address.
    assert.doesNotMatch(renderPage(NONCE), /https?:|\/\/[a-z0-9]/i);
  });

  it('never sets innerHTML', () => {
    assert.doesNotMatch(renderPage(NONCE), /innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
  });

  it('is titled History Metrics, as its tab, and never History metrics', () => {
    const html = renderPage(NONCE);
    assert.match(html, /<title>History Metrics<\/title>/);
    assert.ok(!html.includes('History metrics'), 'the page still says History metrics');
  });
});
