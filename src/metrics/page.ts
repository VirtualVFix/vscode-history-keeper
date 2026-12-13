// The metrics page as one HTML document: style and script inline under a nonce, so nothing is loaded from outside and the
// content security policy allows no source but that nonce. The script only puts the text of the view's rows into place.

/** The content security policy of the page for `nonce`: nothing is allowed but the page's own style and script. */
export function contentSecurityPolicy(nonce: string): string {
  return `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'`;
}

const STYLE = `
  body { font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); color: var(--vscode-foreground); background: var(--vscode-editor-background); padding: 0 20px 20px; }
  header { display: flex; flex-wrap: wrap; align-items: baseline; gap: 8px 16px; margin: 16px 0 8px; }
  h1 { font-size: 1.5em; font-weight: 600; margin: 0; }
  h2 { font-size: 1.1em; font-weight: 600; margin: 20px 0 6px; padding-bottom: 4px; border-bottom: 1px solid var(--vscode-panel-border, var(--vscode-widget-border, transparent)); }
  #since { color: var(--vscode-descriptionForeground); }
  button { margin-left: auto; padding: 4px 12px; line-height: 18px; border-radius: 2px; font-family: inherit; font-size: inherit; color: var(--vscode-button-foreground); background: var(--vscode-button-background); border: 1px solid var(--vscode-button-border, transparent); cursor: pointer; }
  button:hover { background: var(--vscode-button-hoverBackground); }
  button:disabled { opacity: 0.6; cursor: default; background: var(--vscode-button-background); }
  button:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 2px; }
  /* One label column for every group, so the values line up down the page; it gives way to the value when narrow. */
  dl { display: grid; grid-template-columns: min(22em, 50%) minmax(0, 1fr); gap: 4px 24px; margin: 0; }
  dt { color: var(--vscode-descriptionForeground); overflow-wrap: anywhere; }
  dd { margin: 0; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
  /* A row with no value (counting, a failed count) is a sentence: it takes the whole line. */
  dt.message { grid-column: 1 / -1; }
  /* The per-project rows and the note on percentiles stand apart from the rows above them. */
  [data-row="storage.owner.0"], [data-row="speed.note"] { margin-top: 8px; }
  dd[data-row="speed.note"] { color: var(--vscode-descriptionForeground); }
`;

const SCRIPT = `
  const vscode = acquireVsCodeApi();
  const groupsElement = document.getElementById('groups');
  const sinceElement = document.getElementById('since');
  const refreshButton = document.getElementById('refresh');

  // The button answers at once, on the page: a count that ends between two posts would otherwise show nothing.
  function showCounting(counting) {
    refreshButton.disabled = counting;
    refreshButton.textContent = counting ? 'Counting...' : 'Refresh';
  }

  function element(tag, text) {
    const created = document.createElement(tag);
    created.textContent = text;
    return created;
  }

  function render(view) {
    sinceElement.textContent = view.since;
    showCounting(view.counting === true);
    const sections = view.groups.map((group) => {
      const section = document.createElement('section');
      section.appendChild(element('h2', group.title));
      const list = document.createElement('dl');
      for (const row of group.rows) {
        const term = element('dt', row.label);
        term.dataset.row = row.id;
        list.appendChild(term);
        if (row.value === '') {
          term.className = 'message';
          continue;
        }
        const detail = element('dd', row.value);
        detail.dataset.row = row.id;
        list.appendChild(detail);
      }
      section.appendChild(list);
      return section;
    });
    groupsElement.replaceChildren(...sections);
  }

  window.addEventListener('message', (event) => {
    if (event.data && event.data.type === 'snapshot') {
      render(event.data.view);
    }
  });
  refreshButton.addEventListener('click', () => {
    if (refreshButton.disabled) {
      return;
    }
    showCounting(true);
    vscode.postMessage({ type: 'refresh' });
  });
  vscode.postMessage({ type: 'ready' });
`;

/** The page's HTML, its style and script carrying `nonce`. */
export function renderPage(nonce: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${contentSecurityPolicy(nonce)}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>History Metrics</title>
<style nonce="${nonce}">${STYLE}</style>
</head>
<body>
<header>
<h1>History Metrics</h1>
<span id="since"></span>
<button id="refresh" type="button">Refresh</button>
</header>
<main id="groups"></main>
<script nonce="${nonce}">${SCRIPT}</script>
</body>
</html>`;
}
