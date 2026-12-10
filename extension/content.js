'use strict';

// Injected on demand (never automatically) into tabs that Claude may use.
// It reads the page and acts on it. It does not run any code it receives.

(() => {
  if (globalThis.claudeBridgeLoaded) return;
  globalThis.claudeBridgeLoaded = true;

  // -------------------------------------------------------------------------
  // Element refs: e1, e2, ... kept only inside this content script.
  // -------------------------------------------------------------------------

  const refToEl = new Map();
  const elToRef = new WeakMap();
  let nextRef = 1;

  function refFor(el) {
    let ref = elToRef.get(el);
    if (!ref) {
      ref = `e${nextRef++}`;
      elToRef.set(el, ref);
      refToEl.set(ref, el);
    }
    return ref;
  }

  function resolve({ ref, selector, x, y }, { optional = false } = {}) {
    if (ref) {
      const el = refToEl.get(String(ref).replace(/^\[|\]$/g, ''));
      if (!el) throw new Error(`Unknown ref ${ref}. Call read_page to get current refs.`);
      if (!el.isConnected) throw new Error(`Ref ${ref} is stale (the element is gone). Call read_page again.`);
      return el;
    }
    if (selector) {
      const el = document.querySelector(selector);
      if (!el) throw new Error(`No element matches the selector ${selector}`);
      return el;
    }
    if (typeof x === 'number' && typeof y === 'number') {
      const el = document.elementFromPoint(x, y);
      if (!el) throw new Error(`No element at ${x}, ${y}`);
      return el;
    }
    if (optional) return null;
    throw new Error('Give a ref, a selector, or x and y.');
  }

  // -------------------------------------------------------------------------
  // Describing elements
  // -------------------------------------------------------------------------

  const SKIP = new Set(['script', 'style', 'noscript', 'template', 'head', 'meta', 'link', 'title', 'path']);
  const BLOCK = new Set([
    'address', 'article', 'aside', 'blockquote', 'br', 'dd', 'details', 'dialog', 'div', 'dl', 'dt',
    'fieldset', 'figcaption', 'figure', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header',
    'hr', 'li', 'main', 'nav', 'ol', 'p', 'pre', 'section', 'summary', 'table', 'td', 'th', 'tr', 'ul',
  ]);
  const TEXT_INPUTS = new Set(['', 'text', 'search', 'email', 'url', 'tel', 'password', 'number', 'date',
    'datetime-local', 'month', 'week', 'time']);

  const clean = (s, max = 100) => {
    const t = String(s || '').replace(/\s+/g, ' ').trim();
    return t.length > max ? t.slice(0, max - 1) + '…' : t;
  };

  function roleOf(el) {
    const explicit = el.getAttribute('role');
    if (explicit) return explicit.split(' ')[0];
    const tag = el.localName;
    switch (tag) {
      case 'a': return el.hasAttribute('href') ? 'link' : null;
      case 'button': return 'button';
      case 'summary': return 'button';
      case 'select': return el.multiple ? 'listbox' : 'combobox';
      case 'textarea': return 'textbox';
      case 'input': {
        const type = (el.getAttribute('type') || '').toLowerCase();
        if (type === 'hidden') return null;
        if (['button', 'submit', 'reset', 'image'].includes(type)) return 'button';
        if (type === 'checkbox') return 'checkbox';
        if (type === 'radio') return 'radio';
        if (type === 'range') return 'slider';
        if (type === 'file') return 'file';
        if (type === 'color') return 'color';
        return 'textbox';
      }
    }
    if (el.isContentEditable && !(el.parentElement && el.parentElement.isContentEditable)) return 'textbox';
    return null;
  }

  const INTERACTIVE_ROLES = new Set(['link', 'button', 'checkbox', 'radio', 'textbox', 'combobox', 'listbox',
    'slider', 'file', 'color', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'switch', 'tab',
    'searchbox', 'spinbutton', 'treeitem']);

  function isInteractive(el) {
    const role = roleOf(el);
    if (role && INTERACTIVE_ROLES.has(role)) return role;
    const tabindex = el.getAttribute('tabindex');
    if (el.hasAttribute('onclick') || (tabindex !== null && Number(tabindex) >= 0)) return role || 'clickable';
    // Divs styled as buttons: pointer cursor that is not inherited from the parent.
    const cursor = getComputedStyle(el).cursor;
    if (cursor === 'pointer' && el.parentElement && getComputedStyle(el.parentElement).cursor !== 'pointer') {
      return role || 'clickable';
    }
    return null;
  }

  function nameOf(el) {
    const aria = el.getAttribute('aria-label');
    if (aria) return clean(aria);
    const labelledBy = el.getAttribute('aria-labelledby');
    if (labelledBy) {
      const text = labelledBy.split(/\s+/).map((id) => document.getElementById(id)?.textContent || '').join(' ');
      if (text.trim()) return clean(text);
    }
    if (el.labels && el.labels.length) return clean([...el.labels].map((l) => l.textContent).join(' '));
    if (el.localName === 'input' && ['button', 'submit', 'reset'].includes(el.type)) return clean(el.value);
    if (el.localName === 'img') return clean(el.alt);
    if (['input', 'select', 'textarea'].includes(el.localName)) {
      return clean(el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('name') || '');
    }
    const text = clean(el.innerText || el.textContent);
    if (text) return text;
    const img = el.querySelector && el.querySelector('img[alt]');
    if (img && img.alt) return clean(img.alt);
    return clean(el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('name') || '');
  }

  function shortUrl(href) {
    try {
      const u = new URL(href, location.href);
      if (u.origin === location.origin) return u.pathname + u.search + u.hash;
      return u.href;
    } catch {
      return href;
    }
  }

  // Fields whose value stays hidden like a password's: card details, one-time codes, and a password
  // shown with "show password" (autocomplete says what a field is for).
  function isSecret(el) {
    const ac = (el.getAttribute('autocomplete') || '').toLowerCase().split(/\s+/);
    return ac.some((t) => t.startsWith('cc-') || t === 'one-time-code' || t.endsWith('password'));
  }

  function describe(el, role) {
    role = role || roleOf(el) || el.localName;
    let line = `[${refFor(el)}] ${role}`;
    const name = nameOf(el);
    if (name) line += ` "${name}"`;
    if (role === 'link' && el.getAttribute('href')) line += ` -> ${clean(shortUrl(el.getAttribute('href')), 120)}`;
    if (el.localName === 'input' || el.localName === 'textarea') {
      const type = (el.getAttribute('type') || '').toLowerCase();
      if (type === 'checkbox' || type === 'radio') {
        if (el.checked) line += ' checked';
      } else if (type === 'file') {
        if (el.files && el.files.length) line += ` files="${clean([...el.files].map((f) => f.name).join(', '), 80)}"`;
      } else if (type === 'password' || isSecret(el)) {
        if (el.value) line += ' value=(hidden)';
      } else if (el.value) {
        line += ` value="${clean(el.value, 80)}"`;
      }
      if (el.placeholder && el.placeholder !== name) line += ` placeholder="${clean(el.placeholder, 60)}"`;
    } else if (el.localName === 'select') {
      const opts = [...el.options];
      const sel = opts.filter((o) => o.selected).map((o) => clean(o.label, 40));
      line += ` selected="${sel.join(', ')}"`;
      line += ` options=[${opts.slice(0, 15).map((o) => `"${clean(o.label, 30)}"`).join(', ')}${opts.length > 15 ? `, …${opts.length - 15} more` : ''}]`;
    } else if (el.isContentEditable) {
      // name already includes the text
    }
    const ariaChecked = el.getAttribute('aria-checked');
    if (ariaChecked === 'true') line += ' checked';
    const expanded = el.getAttribute('aria-expanded');
    if (expanded) line += ` expanded=${expanded}`;
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') line += ' disabled';
    return line;
  }

  function visible(el) {
    if (el.checkVisibility && !el.checkVisibility({ checkOpacity: false, checkVisibilityCSS: true })) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 || r.height > 0 || el.localName === 'option';
  }

  function childNodesOf(node) {
    const shadow = node.openOrClosedShadowRoot || node.shadowRoot;
    if (shadow) return shadow.childNodes;
    if (node.localName === 'slot') {
      const assigned = node.assignedNodes({ flatten: true });
      if (assigned.length) return assigned;
    }
    return node.childNodes;
  }

  // -------------------------------------------------------------------------
  // read_page
  // -------------------------------------------------------------------------

  function outline(root, query) {
    const lines = [];
    let text = '';
    const q = query ? query.toLowerCase() : null;
    const flush = () => {
      const t = text.replace(/\s+/g, ' ').trim();
      if (t && !q) lines.push(t);
      text = '';
    };

    // skipText: inside a <label> of a control. The control line already shows the label.
    function walk(node, skipText = false) {
      if (node.nodeType === Node.TEXT_NODE) {
        if (!skipText) text += node.data;
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE && node.nodeType !== Node.DOCUMENT_FRAGMENT_NODE) return;
      if (node.nodeType === Node.ELEMENT_NODE) {
        const el = node;
        if (SKIP.has(el.localName)) return;
        if (!visible(el)) return;
        if (el.localName === 'iframe' || el.localName === 'frame') {
          flush();
          if (!q) lines.push(`[frame ${clean(shortUrl(el.src || ''), 100)}] (contents not readable)`);
          return;
        }
        const heading = /^h([1-6])$/.exec(el.localName);
        if (heading) {
          flush();
          const line = `${'#'.repeat(Number(heading[1]))} ${clean(el.innerText, 200)}`;
          if (!q || line.toLowerCase().includes(q)) lines.push(line);
          return;
        }
        const role = isInteractive(el);
        const CONTROLS = 'a[href], button, input, select, textarea, [role], [tabindex], [onclick]';
        const hasControls = role && el.localName !== 'select' && !!el.querySelector(CONTROLS);
        // A clickable card that wraps a real link or button: list only the inner controls.
        if (role && !(role === 'clickable' && hasControls)) {
          flush();
          const line = describe(el, role);
          if (!q || line.toLowerCase().includes(q)) lines.push(line);
          // The description already holds the element's text. Only look inside
          // when there are more controls in it.
          if (el.localName === 'select' || role === 'textbox' || role === 'link' || role === 'button') return;
          if (!hasControls) return;
        }
        if (el.localName === 'img' && el.alt && !q) {
          flush();
          lines.push(`image "${clean(el.alt)}"`);
          return;
        }
        const block = BLOCK.has(el.localName);
        if (block) flush();
        const inLabel = skipText || (el.localName === 'label' && !!el.control);
        for (const child of childNodesOf(el)) walk(child, inLabel);
        if (block) flush();
        return;
      }
      for (const child of node.childNodes) walk(child);
    }

    walk(root);
    flush();
    return lines;
  }

  function read({ mode = 'outline', selector, query, maxChars = 20000 }) {
    const root = selector ? document.querySelector(selector) : document.body || document.documentElement;
    if (!root) throw new Error(`No element matches the selector ${selector}`);
    const header = [
      `Title: ${document.title}`,
      `URL: ${location.href}`,
      `Scroll: ${Math.round(scrollY)} of ${Math.max(0, document.documentElement.scrollHeight - innerHeight)}px, viewport ${innerWidth}x${innerHeight}`,
      '',
    ].join('\n');
    let body = mode === 'text' ? (root.innerText || '').replace(/\n{3,}/g, '\n\n').trim() : outline(root, query).join('\n');
    if (query && !body) body = `Nothing on the page matches "${query}".`;
    const limit = Math.max(1000, Number(maxChars) || 20000);
    if (body.length > limit) {
      body = body.slice(0, limit) +
        `\n… (cut off, ${body.length - limit} more characters. Use selector or query, or scroll and read again.)`;
    }
    return header + body;
  }

  // -------------------------------------------------------------------------
  // Actions
  // -------------------------------------------------------------------------

  const flashes = new Set();

  function clearFlashes() {
    for (const box of flashes) box.remove();
    flashes.clear();
    return true;
  }

  function flash(el) {
    try {
      const r = el.getBoundingClientRect();
      const box = document.createElement('div');
      box.style.cssText =
        'position:fixed;pointer-events:none;z-index:2147483647;border:2px solid #c96442;border-radius:4px;' +
        `box-shadow:0 0 0 3px rgba(201,100,66,.25);left:${r.left - 3}px;top:${r.top - 3}px;` +
        `width:${r.width + 2}px;height:${r.height + 2}px;transition:opacity .4s;`;
      document.documentElement.appendChild(box);
      flashes.add(box);
      setTimeout(() => { box.style.opacity = '0'; }, 500);
      setTimeout(() => { box.remove(); flashes.delete(box); }, 1000);
    } catch { /* cosmetic only */ }
  }

  function centerOf(el) {
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  }

  function mouse(el, type, x, y, extra = {}) {
    const Ctor = type.startsWith('pointer') ? PointerEvent : MouseEvent;
    el.dispatchEvent(new Ctor(type, {
      bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, button: 0,
      buttons: type.endsWith('down') ? 1 : 0, pointerType: 'mouse', isPrimary: true, ...extra,
    }));
  }

  function click(args) {
    const el = resolve(args);
    const { x, y } = typeof args.x === 'number' && !args.ref && !args.selector ? args : centerOf(el);
    const top = document.elementFromPoint(x, y);
    const covered = top && top !== el && !el.contains(top) && !top.contains(el);
    flash(el);
    mouse(el, 'pointerover', x, y);
    mouse(el, 'mouseover', x, y);
    mouse(el, 'pointerdown', x, y);
    mouse(el, 'mousedown', x, y);
    if (el.focus) el.focus({ preventScroll: true });
    mouse(el, 'pointerup', x, y);
    mouse(el, 'mouseup', x, y);
    el.click();
    if (args.double) {
      el.click();
      mouse(el, 'dblclick', x, y, { detail: 2 });
    }
    const result = { clicked: describe(el) };
    if (covered) result.warning = `Another element covers this point: ${describe(top)}. A real click would hit that element.`;
    return result;
  }

  function setNativeValue(el, value) {
    // Content scripts see the native DOM property, so frameworks such as
    // React that wrap "value" still notice the change from the input event.
    el.value = value;
    el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: value }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function key(el, keyName, init = {}) {
    const opts = { key: keyName, code: codeFor(keyName), bubbles: true, cancelable: true, composed: true, ...init };
    const down = el.dispatchEvent(new KeyboardEvent('keydown', opts));
    if (down && (keyName.length === 1 || keyName === 'Enter')) el.dispatchEvent(new KeyboardEvent('keypress', opts));
    el.dispatchEvent(new KeyboardEvent('keyup', opts));
    return down; // false if the page cancelled it
  }

  function codeFor(k) {
    if (/^[a-z]$/i.test(k)) return `Key${k.toUpperCase()}`;
    if (/^[0-9]$/.test(k)) return `Digit${k}`;
    if (k === ' ') return 'Space';
    return k;
  }

  function submitFrom(el) {
    const notCancelled = key(el, 'Enter');
    if (notCancelled && el.form && el.localName === 'input') {
      el.form.requestSubmit();
      return 'submitted the form';
    }
    return 'pressed Enter';
  }

  function type(args) {
    const el = resolve(args);
    const clear = args.clear !== false;
    const text = String(args.text ?? '');
    centerOf(el);
    flash(el);
    el.focus();
    let done;
    if (el.localName === 'input' || el.localName === 'textarea') {
      if (el.disabled || el.readOnly) throw new Error('This field is disabled or read-only.');
      setNativeValue(el, clear ? text : el.value + text);
      try { el.setSelectionRange(el.value.length, el.value.length); } catch { /* some types do not support it */ }
      done = `typed into ${describe(el)}`;
    } else if (el.isContentEditable) {
      if (clear) document.execCommand('selectAll', false);
      document.execCommand('insertText', false, text);
      done = `typed into ${describe(el)}`;
    } else {
      throw new Error(`Cannot type into ${describe(el)}. Pick an input, textarea or editable element.`);
    }
    const result = { result: done };
    if (args.submit) result.submit = submitFrom(el);
    return result;
  }

  function focusNext(from, backwards) {
    const focusable = [...document.querySelectorAll(
      'a[href], button, input:not([type=hidden]), select, textarea, [tabindex], [contenteditable=""], [contenteditable="true"]'
    )].filter((el) => !el.disabled && el.tabIndex >= 0 && visible(el));
    if (!focusable.length) return;
    const i = focusable.indexOf(from);
    const next = focusable[(i + (backwards ? -1 : 1) + focusable.length) % focusable.length];
    next.focus();
  }

  function pressKey(args) {
    const el = resolve(args, { optional: true }) || document.activeElement || document.body;
    if (el !== document.activeElement && el.focus) el.focus();
    const name = String(args.key);
    if (name === 'Enter') {
      if (el.localName === 'input') return { result: submitFrom(el) };
      const notCancelled = key(el, 'Enter');
      if (notCancelled && (el.localName === 'a' || el.localName === 'button')) el.click();
      return { result: 'pressed Enter' };
    }
    const notCancelled = key(el, name);
    if (name === 'Tab' && notCancelled) focusNext(el, false);
    const active = document.activeElement;
    return { result: `pressed ${name}`, focused: active && active !== document.body ? describe(active) : null };
  }

  function selectOption(args) {
    const el = resolve(args);
    if (el.localName !== 'select') throw new Error(`${describe(el)} is not a <select>. Click it and pick the option instead.`);
    const want = (args.value ?? args.label ?? '').toString();
    const opts = [...el.options];
    const opt = opts.find((o) => o.value === want) ||
      opts.find((o) => o.label.trim().toLowerCase() === want.trim().toLowerCase()) ||
      opts.find((o) => o.label.toLowerCase().includes(want.trim().toLowerCase()));
    if (!opt) throw new Error(`No option "${want}". Options: ${opts.map((o) => o.label).join(', ')}`);
    flash(el);
    el.value = opt.value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return { selected: clean(opt.label), value: opt.value };
  }

  function setFile(args) {
    const el = resolve(args);
    if (el.localName !== 'input' || (el.getAttribute('type') || '').toLowerCase() !== 'file') {
      throw new Error(`${describe(el)} is not a file upload field (<input type="file">).`);
    }
    if (el.disabled) throw new Error('This field is disabled.');
    const { name, mimeType, lastModified, data } = args.file;
    const bin = atob(data);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const list = new DataTransfer();
    list.items.add(new File([bytes], name, { type: mimeType || '', lastModified: lastModified || Date.now() }));
    centerOf(el);
    flash(el);
    el.files = list.files;
    el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return { result: `attached ${name} (${bytes.length} bytes) to ${describe(el)}` };
  }

  function scroll(args) {
    const el = resolve(args, { optional: true });
    if (el && !args.direction) {
      el.scrollIntoView({ block: 'center', behavior: 'instant' });
      flash(el);
      return { result: `scrolled ${describe(el)} into view` };
    }
    const dir = args.direction || 'down';
    const vertical = dir === 'up' || dir === 'down';
    const amount = Number(args.amount) || Math.round((vertical ? innerHeight : innerWidth) * 0.8);
    const sign = dir === 'up' || dir === 'left' ? -1 : 1;
    const delta = vertical ? { top: sign * amount } : { left: sign * amount };
    (el || window).scrollBy({ ...delta, behavior: 'instant' });
    return {
      scrollY: Math.round(scrollY),
      scrollX: Math.round(scrollX),
      maxScrollY: Math.max(0, document.documentElement.scrollHeight - innerHeight),
    };
  }

  async function waitFor({ text, selector, gone = false, timeoutMs = 10000 }) {
    if (!text && !selector) throw new Error('Give text or selector.');
    const start = Date.now();
    const present = () => {
      if (selector) {
        const el = document.querySelector(selector);
        if (!el || !visible(el)) return false;
      }
      if (text && !(document.body && document.body.innerText.includes(text))) return false;
      return true;
    };
    while (Date.now() - start <= timeoutMs) {
      if (present() !== gone) return { done: true, waitedMs: Date.now() - start };
      await new Promise((r) => setTimeout(r, 200));
    }
    throw new Error(`Timed out after ${timeoutMs} ms waiting for ${selector || JSON.stringify(text)} to ${gone ? 'disappear' : 'appear'}.`);
  }

  const commands = { clearFlashes, read, click, type, key: pressKey, select: selectOption, setFile, scroll, waitFor };

  browser.runtime.onMessage.addListener((msg, sender) => {
    if (!msg || !msg.claudeBridge || sender.id !== browser.runtime.id) return undefined;
    const fn = commands[msg.cmd];
    if (!fn) return Promise.resolve({ ok: false, error: `Unknown page command ${msg.cmd}` });
    return Promise.resolve()
      .then(() => fn(msg.args || {}))
      .then((result) => ({ ok: true, result }), (e) => ({ ok: false, error: e.message || String(e) }));
  });
})();
