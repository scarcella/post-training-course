(function () {
  'use strict';

  const ROOT_SELECTOR = '.doc';
  const PALETTE = ['yellow', 'green', 'pink', 'blue'];
  const CONTEXT_LEN = 32;

  let rangyReady = false;
  let classAppliers = {};

  function init() {
    rangy.init();
    rangyReady = true;
    for (const color of PALETTE) {
      classAppliers[color] = rangy.createClassApplier(`anno-h-${color}`, {
        elementTagName: 'span',
        elementAttributes: { 'data-anno': '' },
        ignoreWhiteSpace: true,
      });
    }
    buildUI();
    loadAnnotations();
    attachSelectionListener();
    connectEvents();
  }

  function getRoot() {
    return document.querySelector(ROOT_SELECTOR) || document.body;
  }

  function rootText() {
    return getRoot().textContent;
  }

  function buildTextQuoteSelector(range) {
    const root = getRoot();
    const text = rootText();
    const exact = range.toString();
    const pre = rangy.createRange();
    pre.setStart(root, 0);
    pre.setEnd(range.startContainer, range.startOffset);
    const startOffset = pre.toString().length;
    const endOffset = startOffset + exact.length;
    return {
      quote: {
        type: 'TextQuoteSelector',
        exact,
        prefix: text.slice(Math.max(0, startOffset - CONTEXT_LEN), startOffset),
        suffix: text.slice(endOffset, endOffset + CONTEXT_LEN),
      },
      position: { type: 'TextPositionSelector', start: startOffset, end: endOffset },
    };
  }

  function locateRange(selectors) {
    const quote = selectors.find((s) => s.type === 'TextQuoteSelector');
    const position = selectors.find((s) => s.type === 'TextPositionSelector');
    if (!quote) return null;
    const root = getRoot();
    const text = rootText();
    let hitStart = -1;
    if (position) {
      const probe = text.slice(position.start, position.end);
      if (probe === quote.exact) hitStart = position.start;
    }
    if (hitStart < 0) {
      const needle = quote.prefix + quote.exact + quote.suffix;
      const idx = text.indexOf(needle);
      if (idx >= 0) hitStart = idx + quote.prefix.length;
    }
    if (hitStart < 0) hitStart = text.indexOf(quote.exact);
    if (hitStart < 0) return null;
    return charRangeToRange(root, hitStart, hitStart + quote.exact.length);
  }

  function charRangeToRange(root, start, end) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
    let offset = 0;
    let startNode = null, startOff = 0, endNode = null, endOff = 0;
    let node;
    while ((node = walker.nextNode())) {
      const len = node.nodeValue.length;
      if (!startNode && offset + len >= start) {
        startNode = node;
        startOff = start - offset;
      }
      if (offset + len >= end) {
        endNode = node;
        endOff = end - offset;
        break;
      }
      offset += len;
    }
    if (!startNode || !endNode) return null;
    const r = rangy.createRange();
    r.setStart(startNode, startOff);
    r.setEnd(endNode, endOff);
    return r;
  }

  async function loadAnnotations() {
    const doc = await fetch('/annotations').then((r) => r.json());
    for (const a of doc.items) applyAnnotation(a);
  }

  function applyAnnotation(anno) {
    const range = locateRange(anno.target.selector);
    if (!range) {
      console.warn('Failed to anchor', anno.id);
      return;
    }
    const color = anno.body?.find((b) => b.purpose === 'highlighting')?.value || 'yellow';
    const applier = classAppliers[color] || classAppliers.yellow;
    applier.applyToRange(range);
    const root = getRoot();
    for (const span of root.querySelectorAll(`.anno-h-${color}[data-anno=""]`)) {
      span.dataset.anno = anno.id;
    }
  }

  async function saveAnnotation(anno) {
    return fetch('/annotations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(anno),
    }).then((r) => r.json());
  }

  // ---- UI ----

  let toolbar, panel;

  function buildUI() {
    toolbar = document.createElement('div');
    toolbar.className = 'anno-toolbar';
    toolbar.style.display = 'none';
    toolbar.innerHTML = `
      <div class="anno-colors">
        ${PALETTE.map((c) => `<button class="anno-color anno-color-${c}" data-color="${c}" title="Highlight ${c}"></button>`).join('')}
      </div>
      <button class="anno-btn" data-action="comment">Comment</button>
      <button class="anno-btn" data-action="chat">Chat</button>
    `;
    document.body.appendChild(toolbar);

    toolbar.addEventListener('mousedown', (e) => e.preventDefault());
    toolbar.addEventListener('click', onToolbarClick);

    panel = document.createElement('aside');
    panel.className = 'anno-panel';
    panel.innerHTML = `
      <header>
        <h3>Conversation</h3>
        <button class="anno-close" title="Close">×</button>
      </header>
      <section class="anno-context"></section>
      <section class="anno-comment-edit"></section>
      <section class="anno-thread"></section>
      <form class="anno-compose">
        <textarea placeholder="Ask Claude about this passage… (⌘/Ctrl+Enter to send)" rows="3"></textarea>
        <button type="submit">Send</button>
      </form>
    `;
    document.body.appendChild(panel);
    panel.querySelector('.anno-close').addEventListener('click', closePanel);
    panel.querySelector('.anno-compose').addEventListener('submit', onSend);
    panel.querySelector('textarea').addEventListener('keydown', (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
        e.preventDefault();
        panel.querySelector('.anno-compose').requestSubmit();
      }
    });

    document.body.addEventListener('click', (e) => {
      const span = e.target.closest('[data-anno]:not([data-anno=""])');
      if (span) openPanelForAnnotation(span.dataset.anno);
    });
  }

  function attachSelectionListener() {
    document.addEventListener('selectionchange', () => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || !sel.toString().trim()) {
        toolbar.style.display = 'none';
        return;
      }
      const range = sel.getRangeAt(0);
      if (!getRoot().contains(range.commonAncestorContainer)) {
        toolbar.style.display = 'none';
        return;
      }
      const rect = range.getBoundingClientRect();
      toolbar.style.display = 'flex';
      toolbar.style.top = `${window.scrollY + rect.bottom + 8}px`;
      toolbar.style.left = `${window.scrollX + rect.left}px`;
    });
  }

  async function onToolbarClick(e) {
    const btn = e.target.closest('button');
    if (!btn) return;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed) return;
    const range = sel.getRangeAt(0);
    const selectors = buildTextQuoteSelector(range);
    const anno = {
      target: {
        source: location.pathname.replace(/^\//, ''),
        selector: [selectors.quote, selectors.position],
      },
      body: [],
    };

    if (btn.dataset.color) {
      anno.body.push({ type: 'TextualBody', purpose: 'highlighting', value: btn.dataset.color });
      const saved = await saveAnnotation(anno);
      applyAnnotation(saved);
      sel.removeAllRanges();
      toolbar.style.display = 'none';
    } else if (btn.dataset.action === 'comment') {
      anno.body.push({ type: 'TextualBody', purpose: 'highlighting', value: 'yellow' });
      anno.body.push({ type: 'TextualBody', purpose: 'commenting', value: '' });
      const saved = await saveAnnotation(anno);
      applyAnnotation(saved);
      sel.removeAllRanges();
      toolbar.style.display = 'none';
      openPanelForAnnotation(saved.id, { focusComment: true });
    } else if (btn.dataset.action === 'chat') {
      anno.body.push({ type: 'TextualBody', purpose: 'highlighting', value: 'blue' });
      const saved = await saveAnnotation(anno);
      applyAnnotation(saved);
      sel.removeAllRanges();
      toolbar.style.display = 'none';
      openPanelForAnnotation(saved.id, { focusChat: true });
    }
  }

  let activeAnnotationId = null;

  async function openPanelForAnnotation(id, opts = {}) {
    activeAnnotationId = id;
    const doc = await fetch('/annotations').then((r) => r.json());
    const anno = doc.items.find((a) => a.id === id);
    if (!anno) return;
    const quoted = anno.target.selector.find((s) => s.type === 'TextQuoteSelector')?.exact ?? '';
    const comment = anno.body?.find((b) => b.purpose === 'commenting')?.value ?? '';

    panel.querySelector('.anno-context').innerHTML = `<blockquote>${escapeHtml(quoted)}</blockquote>`;
    panel.querySelector('.anno-comment-edit').innerHTML = `
      <label>Note</label>
      <textarea class="anno-comment-input" rows="2">${escapeHtml(comment)}</textarea>
    `;
    const noteInput = panel.querySelector('.anno-comment-input');
    let noteTimer;
    noteInput.addEventListener('input', () => {
      clearTimeout(noteTimer);
      noteTimer = setTimeout(async () => {
        const fresh = (await fetch('/annotations').then((r) => r.json())).items.find((a) => a.id === id);
        const body = (fresh.body || []).filter((b) => b.purpose !== 'commenting');
        if (noteInput.value.trim()) body.push({ type: 'TextualBody', purpose: 'commenting', value: noteInput.value });
        await saveAnnotation({ ...fresh, body });
      }, 400);
    });

    const thread = panel.querySelector('.anno-thread');
    thread.innerHTML = '';
    const history = await fetch(`/chats/${id}`).then((r) => r.json());
    for (const msg of history.messages) renderMessage(msg);

    panel.classList.add('open');
    document.body.classList.add('anno-panel-open');

    if (opts.focusComment) noteInput.focus();
    if (opts.focusChat) panel.querySelector('textarea').focus();
  }

  function renderMessage(msg) {
    const thread = panel.querySelector('.anno-thread');
    const el = document.createElement('div');
    el.className = `anno-msg anno-msg-${msg.role}`;
    el.innerHTML = `<div class="anno-msg-role">${msg.role}</div><div class="anno-msg-body"></div>`;
    el.querySelector('.anno-msg-body').textContent = msg.content;
    thread.appendChild(el);
    thread.scrollTop = thread.scrollHeight;
    return el;
  }

  function closePanel() {
    activeAnnotationId = null;
    panel.classList.remove('open');
    document.body.classList.remove('anno-panel-open');
  }

  async function onSend(e) {
    e.preventDefault();
    if (!activeAnnotationId) return;
    const ta = panel.querySelector('.anno-compose textarea');
    const message = ta.value.trim();
    if (!message) return;
    ta.value = '';
    renderMessage({ role: 'user', content: message });
    const assistantEl = renderMessage({ role: 'assistant', content: '' });
    const body = assistantEl.querySelector('.anno-msg-body');

    const resp = await fetch(`/chats/${activeAnnotationId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message }),
    });
    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const eventMatch = block.match(/^event: (\S+)/m);
        const dataMatch = block.match(/^data: (.*)$/m);
        if (!eventMatch || !dataMatch) continue;
        const evt = eventMatch[1];
        let data;
        try { data = JSON.parse(dataMatch[1]); } catch { continue; }
        if (evt === 'token') body.textContent += data.text;
        else if (evt === 'tool') {
          const tool = document.createElement('div');
          tool.className = 'anno-msg-tool';
          tool.textContent = `→ ${data.name}`;
          assistantEl.appendChild(tool);
        } else if (evt === 'stderr') {
          console.warn('claude stderr:', data.text);
        }
        const thread = panel.querySelector('.anno-thread');
        thread.scrollTop = thread.scrollHeight;
      }
    }
  }

  function connectEvents() {
    const es = new EventSource('/events');
    es.addEventListener('course-changed', () => {
      const t = document.createElement('div');
      t.className = 'anno-reload-toast';
      t.textContent = 'Course updated — reloading…';
      document.body.appendChild(t);
      setTimeout(() => location.reload(), 350);
    });
  }

  function escapeHtml(s) {
    return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  if (window.rangy) init();
  else window.addEventListener('rangy-load', init);
})();
