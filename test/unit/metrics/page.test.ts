// The metrics page's HTML: one document with its style and script inline under a nonce, a content security policy that
// allows nothing else, and nothing loaded from anywhere.
import * as assert from 'node:assert/strict';
import * as vm from 'node:vm';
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

// HK-71: the page's own script, run against a small stand-in DOM. A click on Refresh answers at once, on the page,
// before the extension posts anything: the button is disabled and says Counting... until a snapshot that is no longer
// counting comes back.

/** A stand-in for the few DOM element features the page's script uses. */
class StubElement {
  textContent = '';
  disabled = false;
  className = '';
  readonly dataset: Record<string, string> = {};
  readonly attributes = new Map<string, string>();
  children: StubElement[] = [];
  readonly classList = {
    add: (...names: string[]): void => this.setClasses([...this.classes(), ...names]),
    remove: (...names: string[]): void => this.setClasses(this.classes().filter((name) => !names.includes(name))),
    toggle: (name: string, force?: boolean): boolean => {
      const on = force ?? !this.classes().includes(name);
      this.setClasses(on ? [...this.classes(), name] : this.classes().filter((other) => other !== name));
      return on;
    },
    contains: (name: string): boolean => this.classes().includes(name),
  };
  private readonly listeners = new Map<string, ((event: unknown) => void)[]>();

  constructor(readonly tagName: string) {}

  appendChild(child: StubElement): StubElement {
    this.children.push(child);
    return child;
  }

  replaceChildren(...children: StubElement[]): void {
    this.children = children;
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  /** What a click by the user does: runs the click listeners, unless the button is disabled. */
  click(): void {
    if (this.disabled) {
      return;
    }
    for (const listener of this.listeners.get('click') ?? []) {
      listener({ type: 'click', target: this });
    }
  }

  private classes(): string[] {
    return this.className.split(/\s+/).filter((name) => name !== '');
  }

  private setClasses(names: string[]): void {
    this.className = [...new Set(names)].join(' ');
  }
}

/** The page's script running in a sandbox: its elements by id, what it posted, and a way to send it a message. */
interface RunningPage {
  readonly elements: ReadonlyMap<string, StubElement>;
  readonly posted: unknown[];
  /** Sends the page a message, as the extension's `postMessage` does. */
  send(data: unknown): void;
}

/** The text of the page's one inline script. */
function scriptOf(html: string): string {
  const match = /<script\b[^>]*>([\s\S]*?)<\/script>/i.exec(html);
  assert.ok(match?.[1] !== undefined, 'the page has no inline script');
  return match[1];
}

/** Runs the script of `renderPage` with a stand-in DOM holding the page's elements, as the HTML gives them. */
function runPage(): RunningPage {
  const elements = new Map<string, StubElement>();
  for (const [id, tag, text] of [
    ['since', 'span', ''],
    ['refresh', 'button', 'Refresh'],
    ['groups', 'main', ''],
  ] as const) {
    const created = new StubElement(tag);
    created.textContent = text;
    elements.set(id, created);
  }
  const posted: unknown[] = [];
  const windowListeners: ((event: { data: unknown }) => void)[] = [];
  const document = {
    getElementById: (id: string): StubElement | null => elements.get(id) ?? null,
    createElement: (tag: string): StubElement => new StubElement(tag),
  };
  const windowStub = {
    addEventListener: (type: string, listener: (event: { data: unknown }) => void): void => {
      if (type === 'message') {
        windowListeners.push(listener);
      }
    },
  };
  let state: unknown;
  const sandbox = {
    document,
    window: windowStub,
    acquireVsCodeApi: () => ({
      postMessage: (message: unknown): void => {
        // A copy made in this realm, as the webview's message passing makes one: objects of the sandbox have another
        // `Object.prototype`, which a strict deep comparison tells apart.
        posted.push(JSON.parse(JSON.stringify(message)) as unknown);
      },
      getState: (): unknown => state,
      setState: (next: unknown): void => {
        state = next;
      },
    }),
    console,
    setTimeout,
    clearTimeout,
  };
  vm.runInNewContext(scriptOf(renderPage(NONCE)), sandbox);
  return {
    elements,
    posted,
    send: (data) => windowListeners.forEach((listener) => listener({ data })),
  };
}

/** The page's Refresh button. */
function refreshButton(page: RunningPage): StubElement {
  const button = page.elements.get('refresh');
  assert.ok(button, 'no refresh button');
  return button;
}

/** A snapshot message as the extension posts it, with no rows. */
function snapshot(counting: boolean): unknown {
  return { type: 'snapshot', view: { since: 'Since 09:05', counting, groups: [] } };
}

describe('the page script: Refresh (HK-71)', () => {
  it('HK-71: shows Refresh, enabled, before any click', () => {
    const button = refreshButton(runPage());
    assert.equal(button.textContent, 'Refresh');
    assert.equal(button.disabled, false);
  });

  it('HK-71: posts refresh to the extension when Refresh is clicked', () => {
    const page = runPage();
    refreshButton(page).click();
    assert.deepEqual(
      page.posted.filter((message) => JSON.stringify(message) !== JSON.stringify({ type: 'ready' })),
      [{ type: 'refresh' }],
    );
  });

  it('HK-71: disables Refresh at once when it is clicked', () => {
    const page = runPage();
    refreshButton(page).click();
    assert.equal(refreshButton(page).disabled, true);
  });

  it('HK-71: shows Counting... on the button at once when Refresh is clicked', () => {
    const page = runPage();
    refreshButton(page).click();
    assert.equal(refreshButton(page).textContent, 'Counting...');
  });

  it('HK-71: keeps Refresh disabled while snapshots still say counting', () => {
    const page = runPage();
    refreshButton(page).click();
    page.send(snapshot(true));
    assert.equal(refreshButton(page).disabled, true);
    assert.equal(refreshButton(page).textContent, 'Counting...');
  });

  it('HK-71: enables Refresh again, with its text back, once a snapshot is no longer counting', () => {
    const page = runPage();
    refreshButton(page).click();
    assert.equal(refreshButton(page).disabled, true, 'setup: the click disabled the button');
    page.send(snapshot(false));
    assert.equal(refreshButton(page).disabled, false);
    assert.equal(refreshButton(page).textContent, 'Refresh');
  });

  it('HK-71: posts one refresh for a second click while the count runs', () => {
    const page = runPage();
    refreshButton(page).click();
    refreshButton(page).click();
    assert.equal(page.posted.filter((message) => JSON.stringify(message) === JSON.stringify({ type: 'refresh' })).length, 1);
  });
});
