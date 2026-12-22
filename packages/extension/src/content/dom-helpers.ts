import { MAX_DROP_FILE_BYTES, stripTabTitleIndicator } from '@davblu/chrome-shared';
import type { ContentMessage, Rect, SnapshotNode } from '@davblu/chrome-shared';
import { OVERLAY_ID } from './cursor.js';

type Options<T extends ContentMessage['type']> = Omit<Extract<ContentMessage, { type: T }>, 'type'>;
type Target = Options<'DOM_RESOLVE_TARGET'>;
type Root = Document | ShadowRoot;
const SKIP = '#' + OVERLAY_ID + ',script,style,noscript,template';
const INTERACTIVE = new Set([
  'button', 'link', 'textbox', 'checkbox', 'radio', 'combobox', 'tab', 'menuitem',
  'option', 'switch', 'slider', 'searchbox', 'spinbutton', 'listbox', 'menuitemcheckbox', 'menuitemradio',
]);
const roles: Record<string, string> = {
  button: 'button', textarea: 'textbox', option: 'option', summary: 'button', nav: 'navigation',
  a: 'link', img: 'img', ul: 'list', ol: 'list', li: 'listitem', table: 'table', tr: 'row', th: 'columnheader',
  td: 'cell', p: 'paragraph', main: 'main', form: 'form', iframe: 'iframe', dialog: 'dialog', article: 'article',
};
const inputRoles: Record<string, string> = {
  file: 'file_input', button: 'button', image: 'button', submit: 'button', reset: 'button',
  range: 'slider', checkbox: 'checkbox', radio: 'radio', number: 'spinbutton', search: 'searchbox',
};
const refs = new Map<string, Element>();
let reverse = new WeakMap<Element, string>();

function clean(value: string | null | undefined) {
  return value?.replace(/\s+/g, ' ').trim() || '';
}

function short(value: string, limit = 160) {
  return value.length <= limit ? value : value.slice(0, limit - 1) + '…';
}

function inputType(el: Element) {
  return el.localName === 'input' ? (el as HTMLInputElement).type : undefined;
}

function roleOf(el: Element) {
  const type = inputType(el);
  if (type === 'file') return 'file_input';
  const role = clean(el.getAttribute('role')).split(' ')[0];
  if (role) return role;
  if (type) return el.hasAttribute('list') ? 'combobox' : inputRoles[type] || 'textbox';
  if (el.localName === 'select') {
    const select = el as HTMLSelectElement;
    return select.multiple || select.size > 1 ? 'listbox' : 'combobox';
  }
  if (el.matches('[contenteditable="true"],[contenteditable=""]')) return 'textbox';
  if (el.matches('h1,h2,h3,h4,h5,h6')) return 'heading';
  if (el.matches('a:not([href])')) return 'generic';
  return roles[el.localName] || 'generic';
}

function interactive(el: Element, role = roleOf(el)) {
  return INTERACTIVE.has(role) || el.matches('a[href],button,input,textarea,select,summary,[onclick],[contenteditable="true"],[contenteditable=""]')
    || (el as HTMLElement).tabIndex >= 0 || typeof (el as HTMLElement).onclick === 'function';
}

function labelOf(el: Element) {
  const ids = clean(el.getAttribute('aria-labelledby'));
  if (ids) {
    const root = el.getRootNode() as Root;
    const label = clean(ids.split(' ').map(id => root.getElementById(id)?.textContent).join(' '));
    if (label) return label;
  }
  const aria = clean(el.getAttribute('aria-label'));
  if (aria) return aria;
  const labels = (el as HTMLInputElement).labels;
  if (labels?.length) {
    const label = clean(Array.from(labels, item => item.textContent).join(' '));
    if (label) return label;
  }
  for (const attr of ['placeholder', 'title', 'alt']) {
    const text = clean(el.getAttribute(attr));
    if (text) return text;
  }
  if (el.matches('input:is([type=button],[type=submit],[type=reset])')) return (el as HTMLInputElement).value;
  if (el.matches('input,textarea,select')) return '';
  return clean(el.textContent) || clean(el.shadowRoot?.textContent);
}

function valueOf(el: Element) {
  if (inputType(el) === 'password') return '••••';
  if (el.matches('input,textarea,select')) return (el as HTMLInputElement).value;
  return el.getAttribute('aria-valuetext') ?? el.getAttribute('aria-valuenow') ?? undefined;
}

function disabled(el: Element) {
  return el.matches(':disabled') || !!el.closest('[aria-disabled="true"],[inert]');
}

function innerRoot(el: Element): Root | null {
  if (el.id === OVERLAY_ID) return null;
  if (el.localName === 'iframe') return (el as HTMLIFrameElement).contentDocument;
  return el.shadowRoot;
}

// Iterate without recursive calls so deeply nested frameworks cannot overflow the stack.
function* walk(start: Element, maxDepth = Infinity) {
  const pending = [{ el: start, depth: 0 }];
  while (pending.length) {
    const entry = pending.pop()!;
    const { el, depth } = entry;
    if (el.matches(SKIP)) continue;
    yield entry;
    if (depth >= maxDepth) continue;
    const pushChildren = (parent: ParentNode) => {
      for (let child = parent.lastElementChild; child; child = child.previousElementSibling) {
        pending.push({ el: child, depth: depth + 1 });
      }
    };
    pushChildren(el);
    const inner = innerRoot(el);
    if (inner) pushChildren(inner);
  }
}

function query(selector: string) {
  if (!selector.includes('>>>')) {
    const direct = document.querySelector(selector);
    if (direct && !direct.closest('#' + OVERLAY_ID)) return direct;
    for (const { el } of walk(document.documentElement)) {
      const match = innerRoot(el)?.querySelector(selector);
      if (match) return match;
    }
    return null;
  }
  let roots: Root[] = [document];
  const segments = selector.split('>>>').map(part => part.trim());
  for (const [index, part] of segments.entries()) {
    const next: Root[] = [];
    for (const root of roots) {
      for (const host of Array.from(root.querySelectorAll(part))) {
        if (host.id === OVERLAY_ID) continue;
        if (index === segments.length - 1) return host;
        const inner = innerRoot(host);
        if (inner) next.push(inner);
      }
    }
    roots = next;
  }
  return null;
}

function frameOf(el: Element) {
  if (el.ownerDocument === document) return null;
  return el.ownerDocument.defaultView?.frameElement as HTMLIFrameElement | null;
}

function frameTransform(frame: HTMLIFrameElement) {
  const bounds = frame.getBoundingClientRect();
  const sx = bounds.width / (frame.offsetWidth || bounds.width || 1);
  const sy = bounds.height / (frame.offsetHeight || bounds.height || 1);
  return { sx, sy, left: bounds.left + frame.clientLeft * sx, top: bounds.top + frame.clientTop * sy };
}

function rectOf(el: Element): Rect {
  let { x, y, width, height } = el.getBoundingClientRect();
  for (let frame = frameOf(el); frame; frame = frameOf(frame)) {
    const { sx, sy, left, top } = frameTransform(frame);
    x = left + x * sx;
    y = top + y * sy;
    width *= sx;
    height *= sy;
  }
  return { x, y, width, height };
}

function visible(el: Element): boolean {
  const { width, height } = el.getBoundingClientRect();
  if (width <= 0 || height <= 0) return false;
  if (el.checkVisibility) {
    if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
  } else {
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility !== 'visible' || style.opacity === '0') return false;
  }
  const frame = frameOf(el);
  return !frame || visible(frame);
}

function activeElement() {
  let el = document.activeElement;
  while (el) {
    const inner = innerRoot(el)?.activeElement;
    if (!inner || inner === el) break;
    el = inner;
  }
  return el;
}

export function isPasswordFocused() {
  const el = activeElement();
  return { isPassword: !!el && inputType(el) === 'password' };
}

function states(el: Element, focused: boolean) {
  const control = el as HTMLInputElement;
  const aria = (key: string) => el.getAttribute('aria-' + key);
  const checked = aria('checked');
  return {
    checked: checked === 'mixed' || control.indeterminate ? 'mixed' as const :
      checked !== null ? checked === 'true' : ['checkbox', 'radio'].includes(inputType(el) || '') ? control.checked : undefined,
    disabled: disabled(el),
    expanded: aria('expanded') === null ? undefined : aria('expanded') === 'true',
    selected: aria('selected') === null ? (el as HTMLOptionElement).selected : aria('selected') === 'true',
    required: !!control.required || aria('required') === 'true',
    readonly: !!control.readOnly || aria('readonly') === 'true',
    focused,
  };
}

function describe(node: SnapshotNode, depth: number, hidden: boolean) {
  let line = '  '.repeat(Math.min(depth, 14)) + '- ' + node.role;
  if (node.name) line += ' ' + JSON.stringify(node.name);
  if (node.value && node.value !== node.name) line += ' value=' + JSON.stringify(node.value);
  if (node.ref) line += ' [' + node.ref + ']';
  if (hidden) line += ' (hidden)';
  const flags: string[] = [];
  for (const state of ['checked', 'expanded', 'selected', 'disabled', 'focused', 'required', 'readonly'] as const) {
    const value = node[state];
    if (value === true) flags.push(state);
    else if (value !== undefined && ['checked', 'expanded', 'selected'].includes(state)) flags.push(state + '=' + value);
  }
  return flags.length ? line + ' [' + flags.join(', ') + ']' : line;
}

export function inspectSnapshot(opts: Options<'DOM_INSPECT_SNAPSHOT'> = {}) {
  const root = opts.selector ? query(opts.selector) : document.documentElement;
  if (!root) throw new Error('Snapshot selector did not match');
  refs.clear();
  reverse = new WeakMap();
  const lines: string[] = [];
  const nodes: SnapshotNode[] = [];
  const refRects: Array<{ ref: string; rect: Rect }> = [];
  const active = activeElement();
  const levels: number[] = [];
  let clipped = false;
  for (const { el, depth } of walk(root, opts.maxDepth)) {
    const role = roleOf(el);
    const actionable = interactive(el, role);
    if (opts.interactiveOnly && !actionable) continue;
    const generic = !actionable && ['generic', 'none', 'presentation'].includes(role);
    if (generic && !el.firstChild) continue;
    const shown = visible(el);
    if (!shown && inputType(el) !== 'file') continue;

    // Avoid repeating the entire subtree as the name of every container.
    const directText = () => clean(Array.from(el.childNodes, child => child.nodeType === 3 ? child.nodeValue : '').join(' '));
    const structural = ['list', 'table', 'row', 'main', 'form', 'article', 'navigation', 'dialog'].includes(role);
    const name = generic ? directText() : structural && !el.matches('[aria-label],[aria-labelledby],[title]') ? '' : labelOf(el);
    if (generic && !name) continue;
    if (lines.length >= 1500 || refs.size >= 600) { clipped = true; break; }
    const rect = rectOf(el);
    const node: SnapshotNode = {
      role: generic ? 'text' : short(role, 48), name: short(name), interactive: actionable, rect,
      tagName: el.localName, inputType: inputType(el),
      href: el.matches('a[href]') ? short(String((el as HTMLAnchorElement).href), 1024) : undefined,
      placeholder: short(el.getAttribute('placeholder') || '') || undefined,
    };
    if (actionable) {
      const ref = '@e' + (refs.size + 1);
      refs.set(ref, el);
      reverse.set(el, ref);
      node.ref = ref;
      refRects.push({ ref, rect });
      Object.assign(node, states(el, el === active));
      const value = valueOf(el);
      if (value !== undefined) node.value = short(value);
    }
    while (levels.length && levels[levels.length - 1]! >= depth) levels.pop();
    lines.push(describe(node, levels.length, !shown));
    levels.push(depth);
    nodes.push(node);
  }
  if (clipped) lines.push('… [snapshot truncated]');
  return {
    url: location.href, title: stripTabTitleIndicator(document.title),
    viewport: { width: innerWidth, height: innerHeight, scrollX, scrollY },
    totalRefs: refs.size, treeText: lines.join('\n'), nodes, refRects,
  };
}

function byText(text: string) {
  const needle = clean(text).toLowerCase();
  if (!needle) return null;
  const matches: Array<Element | undefined> = [];
  for (const { el } of walk(document.documentElement)) {
    const action = interactive(el);
    if (!action && el.matches('html,body')) continue;
    const label = action ? labelOf(el).toLowerCase() : '';
    if (!label.includes(needle) && !el.textContent?.toLowerCase().replace(/\s+/g, ' ').includes(needle)) continue;
    if (!visible(el)) continue;
    const value = clean((el as HTMLElement).innerText ?? el.textContent).toLowerCase();
    if (!label.includes(needle) && !value.includes(needle)) continue;
    const rank = (label === needle || value === needle ? 0 : 2) + (action ? 0 : 1);
    if (rank === 0) return el;
    if (!matches[rank] || matches[rank]?.contains(el)) matches[rank] = el;
  }
  return matches.find(Boolean) || null;
}

function lookup(opts: Target) {
  if (opts.ref) {
    const key = opts.ref.startsWith('@') ? opts.ref : '@' + opts.ref;
    const el = refs.get(key);
    if (!el?.isConnected || reverse.get(el) !== key) return null;
    let doc = el.ownerDocument;
    while (doc !== document) {
      const frame: Element | null | undefined = doc.defaultView?.frameElement;
      if (!frame?.isConnected || (frame as HTMLIFrameElement).contentDocument !== doc) return null;
      doc = frame.ownerDocument;
    }
    return el;
  }
  if (opts.selector) return query(opts.selector);
  return opts.text ? byText(opts.text) : null;
}

function requireTarget(opts: Target) {
  const el = lookup(opts);
  if (!el) throw new Error('Target not found. Refresh the snapshot if using a ref.');
  return el;
}

// Each segment is ordinary CSS, suitable for DOM.querySelector in its own CDP root.
function localSelector(el: Element) {
  const root = el.getRootNode() as Root;
  const parts: string[] = [];
  for (let current: Element | null = el; current; current = current.parentElement) {
    if (current.id) {
      const selector = '#' + CSS.escape(current.id);
      if (root.querySelectorAll(selector).length === 1) {
        parts.unshift(selector);
        break;
      }
    }
    let index = 1;
    for (let prev = current.previousElementSibling; prev; prev = prev.previousElementSibling) index++;
    // A shadow root has no CSS :root. Anchor its direct children by excluding descendants.
    const anchor = !current.parentElement && 'host' in root ? ':not(* *)' : '';
    parts.unshift(CSS.escape(current.localName) + ':nth-child(' + index + ')' + anchor);
  }
  return parts.join(' > ');
}

function selectorPath(el: Element) {
  const parts = [localSelector(el)];
  while (true) {
    const root = el.getRootNode() as Root;
    const parent = 'host' in root ? root.host : frameOf(el);
    if (!parent) return parts;
    parts.unshift(localSelector(parent));
    el = parent;
  }
}

function center(el: Element) {
  el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
}

export function resolveTarget(opts: Target) {
  try {
    const el = requireTarget(opts);
    if (opts.scrollIntoView !== false) center(el);
    const rect = rectOf(el);
    const type = inputType(el);
    const path = selectorPath(el);
    return {
      found: true, rect, centerX: rect.x + rect.width / 2, centerY: rect.y + rect.height / 2,
      tagName: el.localName, inputType: type, isFileInput: type === 'file', isPassword: type === 'password',
      label: short(labelOf(el)), disabled: disabled(el), uniqueSelector: path[path.length - 1], selectorPath: path,
    };
  } catch (err) {
    return { found: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function markdown(root: Element, limit: number) {
  let remaining = limit + 1;
  function render(node: Node, indent = 0): string {
    if (remaining <= 0) return '';
    if (node.nodeType === 3) {
      const text = (node.nodeValue || '').replace(/\s+/g, ' ');
      remaining -= text.length;
      return text;
    }
    if (node.nodeType !== 1) return '';
    const el = node as HTMLElement;
    if (el.matches(SKIP + ',nav,head,[role=navigation],[hidden],[aria-hidden=true]')) return '';
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') return '';
    const tag = el.localName;
    if (tag === 'br') return '\n';
    if (tag === 'hr') return '\n\n---\n\n';
    if (tag === 'pre' || tag === 'code') {
      const raw = el.textContent || '';
      remaining -= raw.length;
      const ticks = '`'.repeat(Math.max(tag === 'pre' ? 3 : 1, (raw.match(/`+/g) || []).reduce((n, run) => Math.max(n, run.length + 1), 0)));
      return tag === 'pre' ? '\n\n' + ticks + '\n' + raw + '\n' + ticks + '\n\n' : ticks + raw + ticks;
    }
    if (tag === 'table') {
      const rows: string[][] = [];
      for (const row of Array.from((el as HTMLTableElement).rows)) {
        if (remaining <= 0) break;
        rows.push(Array.from(row.cells, cell => clean(render(cell)).replace(/\|/g, '\\|')));
      }
      if (!rows.length) return '';
      const width = rows.reduce((n, row) => Math.max(n, row.length), 0);
      rows.splice(1, 0, Array(width).fill('---'));
      return '\n\n' + rows.map(row => '| ' + row.concat(Array(width - row.length).fill('')).join(' | ') + ' |').join('\n') + '\n\n';
    }
    if (tag === 'ol' || tag === 'ul') {
      let number = Number(el.getAttribute('start') || 1);
      let list = '\n';
      for (const item of Array.from(el.children)) {
        if (remaining <= 0) break;
        const text = render(item, indent + 1).trim();
        if (text) list += '  '.repeat(indent) + (tag === 'ol' ? number++ + '. ' : '- ') + text + '\n';
      }
      return list + '\n';
    }
    let text = '';
    for (let child = el.firstChild; child && remaining > 0; child = child.nextSibling) {
      text += render(child, indent);
    }
    const content = text.trim();
    if (tag === 'a' && el.hasAttribute('href')) {
      const href = (el as HTMLAnchorElement).href;
      return '[' + (content || labelOf(el) || href) + '](' + href + ')';
    }
    if (!content) return '';
    if (/^h[1-6]$/.test(tag)) return '\n\n' + '#'.repeat(Number(tag[1])) + ' ' + content + '\n\n';
    if (tag === 'strong' || tag === 'b') return '**' + content + '**';
    if (tag === 'em' || tag === 'i') return '*' + content + '*';
    if (tag === 'p' || tag === 'blockquote') return '\n\n' + (tag === 'blockquote' ? '> ' : '') + content + '\n\n';
    if (['div', 'article', 'section', 'main', 'header', 'footer'].includes(tag)) return '\n' + content + '\n';
    return text;
  }
  const content = render(root).replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return { content, incomplete: remaining <= 0 };
}

export function getPageContent(opts: Options<'DOM_GET_CONTENT'>) {
  const el = opts.ref || opts.selector ? requireTarget(opts) :
    opts.mode === 'html' ? document.documentElement : document.body || document.documentElement;
  const limit = Math.max(0, Math.floor(opts.maxLength ?? 50000));
  const clip = (text: string, incomplete = false) => {
    const note = '\n… [truncated]';
    if (!incomplete && text.length <= limit) return text;
    return text.slice(0, Math.max(0, limit - note.length)).trimEnd() + note.slice(0, limit);
  };
  const text = () => ((el as HTMLElement).innerText ?? el.textContent ?? '').trim();
  if (opts.mode === 'element') {
    const style = getComputedStyle(el);
    const value = valueOf(el);
    const attributes = Object.fromEntries(Array.from(el.attributes, a =>
      [a.name, a.name === 'value' && inputType(el) === 'password' ? '••••' : clip(a.value)]));
    const { display, visibility, opacity, color, backgroundColor, fontSize, position, zIndex, cursor } = style;
    return {
      tagName: el.localName, id: el.id, className: el.getAttribute('class') || '', attributes,
      text: clip(text()), value: value === undefined ? undefined : clip(value), rect: rectOf(el), visible: visible(el),
      computedStyles: { display, visibility, opacity, color, backgroundColor, fontSize, position, zIndex, cursor },
    };
  }
  if (opts.mode === 'markdown') {
    const { content, incomplete } = markdown(el, limit);
    return { content: clip(content, incomplete), truncated: incomplete || content.length > limit };
  }
  const raw = opts.mode === 'html' ? el.outerHTML : text();
  return { content: clip(raw), truncated: raw.length > limit };
}

function viewOf(el: Element) {
  return el.ownerDocument.defaultView || window;
}

export function formAction(opts: Options<'DOM_FORM_ACTION'>) {
  const el = requireTarget(opts);
  if (disabled(el)) throw new Error('Control is disabled');
  const view = viewOf(el);
  if (opts.action === 'select_option') {
    if (el.localName !== 'select') throw new Error('Expected a select element');
    const select = el as HTMLSelectElement;
    const option = Array.from(select.options).find((item, index) => {
      if (opts.value !== undefined) return item.value === opts.value;
      if (opts.label !== undefined) return clean(item.label) === clean(opts.label);
      return index === opts.index;
    });
    if (!option || option.matches(':disabled')) throw new Error('Option missing or disabled');
    select.selectedIndex = option.index;
  } else if (opts.action === 'set_value') {
    if (opts.value === undefined || !el.matches('input,textarea,select') || inputType(el) === 'file') {
      throw new Error('Expected a value and a non-file form control');
    }
    const proto = el.localName === 'textarea' ? view.HTMLTextAreaElement.prototype :
      el.localName === 'select' ? view.HTMLSelectElement.prototype : view.HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    if (!setter) throw new Error('No native value setter');
    setter.call(el, opts.value);
  } else {
    if (!el.matches('input[type=checkbox],input[type=radio]')) throw new Error('Expected checkbox or radio');
    const setter = Object.getOwnPropertyDescriptor(view.HTMLInputElement.prototype, 'checked')!.set!;
    setter.call(el, opts.action === 'check');
    (el as HTMLInputElement).indeterminate = false;
  }
  for (const type of ['input', 'change']) {
    el.dispatchEvent(new view.Event(type, { bubbles: true, composed: true }));
  }
  return {
    ok: true, value: valueOf(el),
    checked: el.matches('input[type=checkbox],input[type=radio]') ? (el as HTMLInputElement).checked : undefined,
  };
}

function atPoint(x: number, y: number) {
  let el = document.elementFromPoint(x, y);
  while (el) {
    const root = innerRoot(el);
    if (!root) break;
    if (el.localName === 'iframe') {
      const t = frameTransform(el as HTMLIFrameElement);
      x = (x - t.left) / t.sx;
      y = (y - t.top) / t.sy;
    }
    const child: Element | null = root.elementFromPoint(x, y);
    if (!child || child === el || child.contains(el)) break;
    el = child;
  }
  return el;
}

export function dropFiles(opts: Options<'DOM_DROP_FILES'>) {
  const el = opts.ref || opts.selector ? requireTarget(opts) :
    opts.x !== undefined && opts.y !== undefined ? atPoint(opts.x, opts.y) : null;
  if (!el || el.id === OVERLAY_ID) throw new Error('Drop target not found');
  const view = viewOf(el);
  const transfer = new view.DataTransfer();
  for (const { name, mimeType, base64 } of opts.files) {
    if (base64.length > 4 * Math.ceil(MAX_DROP_FILE_BYTES / 3)) throw new Error('File exceeds drop size limit');
    const binary = atob(base64);
    if (binary.length > MAX_DROP_FILE_BYTES) throw new Error('File exceeds drop size limit');
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    transfer.items.add(new view.File([bytes], name, { type: mimeType }));
  }
  const rect = rectOf(el);
  let clientX = opts.x ?? rect.x + rect.width / 2;
  let clientY = opts.y ?? rect.height / 2 + rect.y;
  const frames: HTMLIFrameElement[] = [];
  for (let frame = frameOf(el); frame; frame = frameOf(frame)) frames.unshift(frame);
  for (const frame of frames) {
    const t = frameTransform(frame);
    clientX = (clientX - t.left) / t.sx;
    clientY = (clientY - t.top) / t.sy;
  }
  for (const type of ['dragenter', 'dragover', 'drop']) {
    el.dispatchEvent(new view.DragEvent(type, {
      bubbles: true, cancelable: true, composed: true, dataTransfer: transfer, clientX, clientY,
    }));
  }
  return { ok: true, fileCount: opts.files.length };
}

export function webStorage(opts: Options<'DOM_WEB_STORAGE'>) {
  const storage = opts.storageType === 'local' ? window.localStorage : window.sessionStorage;
  if (opts.action === 'get_all') {
    const items: Record<string, string | null> = Object.create(null);
    for (let index = 0; index < storage.length; index++) {
      const key = storage.key(index);
      if (key !== null) items[key] = storage.getItem(key);
    }
    return { items };
  }
  if (opts.action === 'clear') {
    storage.clear();
    return { ok: true };
  }
  if (opts.key === undefined) throw new Error('Storage key required');
  if (opts.action === 'get') return { value: storage.getItem(opts.key) };
  if (opts.action === 'remove') storage.removeItem(opts.key);
  if (opts.action === 'set') {
    if (opts.value === undefined) throw new Error('Storage value required');
    storage.setItem(opts.key, opts.value);
  }
  return { ok: true };
}

export function checkWait(opts: Options<'DOM_CHECK_WAIT'>) {
  let matched = true;
  if (opts.selector) {
    const el = query(opts.selector);
    switch (opts.state) {
      case 'attached': matched = !!el; break;
      case 'detached': matched = !el; break;
      case 'hidden': matched = !el || !visible(el); break;
      default: matched = !!el && visible(el);
    }
  }
  if (matched && (opts.text !== undefined || opts.textGone !== undefined)) {
    const page = document.body?.innerText || '';
    matched = (opts.text === undefined || page.includes(opts.text)) &&
      (opts.textGone === undefined || !page.includes(opts.textGone));
  }
  return { matched };
}

export function scrollContainer(opts: Options<'DOM_SCROLL_CONTAINER'>) {
  const el = opts.ref || opts.selector ? requireTarget(opts) : null;
  const target = el || window;
  if (opts.to === 'into_view') {
    if (!el) throw new Error('A target is required for into_view');
    center(el);
  } else if (opts.to === 'top' || opts.to === 'bottom') {
    const scroller = el || document.scrollingElement || document.documentElement;
    target.scrollTo({ top: opts.to === 'top' ? 0 : scroller.scrollHeight, behavior: 'instant' });
  } else {
    target.scrollBy({ left: opts.deltaX ?? 0, top: opts.deltaY ?? 0, behavior: 'instant' });
  }
  return { ok: true, scrollX: el?.scrollLeft ?? window.scrollX, scrollY: el?.scrollTop ?? window.scrollY };
}
