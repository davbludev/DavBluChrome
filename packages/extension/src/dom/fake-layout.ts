import { vi } from 'vitest';

/** Minimal layout: boxes at fixed content offsets inside scrolling parents. */
export class Box {
  parentElement: Box | null = null;
  assignedSlot = null;
  shadowRoot = null;
  children: Box[] = [];
  scrollLeft = 0;
  scrollTop = 0;
  clientLeft = 0;
  clientTop = 0;
  scrollWidth: number;
  scrollHeight: number;
  style = { position: 'static', overflowX: 'visible', overflowY: 'visible', transform: 'none' };
  ownerDocument!: any;

  constructor(
    readonly left: number,
    readonly top: number,
    readonly clientWidth: number,
    readonly clientHeight: number,
    options: { overflow?: string; position?: string; contentHeight?: number } = {},
  ) {
    this.scrollWidth = clientWidth;
    this.scrollHeight = options.contentHeight ?? clientHeight;
    if (options.overflow) this.style.overflowX = this.style.overflowY = options.overflow;
    if (options.position) this.style.position = options.position;
  }
  get offsetWidth() { return this.clientWidth; }
  get offsetHeight() { return this.clientHeight; }
  add(child: Box) {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }
  getRootNode() { return this.ownerDocument; }
  contains(other: Box | null) {
    for (let node = other; node; node = node.parentElement) if (node === this) return true;
    return false;
  }
  getBoundingClientRect() {
    let x = this.left;
    let y = this.top;
    if (this.style.position !== 'fixed') {
      for (let node = this.parentElement; node; node = node.parentElement) {
        x += node.left - node.scrollLeft;
        y += node.top - node.scrollTop;
      }
    }
    return { x, y, left: x, top: y, width: this.clientWidth, height: this.clientHeight };
  }
  getClientRects() { return [this.getBoundingClientRect()]; }
  scrollBy({ left, top }: { left: number; top: number }) {
    this.scrollLeft = Math.max(0, Math.min(this.scrollWidth - this.clientWidth, this.scrollLeft + left));
    this.scrollTop = Math.max(0, Math.min(this.scrollHeight - this.clientHeight, this.scrollTop + top));
  }
}

const VIEW = { innerWidth: 1000, innerHeight: 800, frameElement: null };

export function page(htmlOverflow: string, bodyOverflow: string, contentHeight: number) {
  const html = new Box(0, 0, 1000, 800, { overflow: htmlOverflow, contentHeight });
  const body = html.add(new Box(0, 0, 1000, 800, { overflow: bodyOverflow }));
  const doc = {
    documentElement: html,
    body,
    scrollingElement: html,
    defaultView: VIEW,
    covering: null as Box | null,
    elementFromPoint: (_x: number, y: number) =>
      doc.covering && y < doc.covering.clientHeight ? doc.covering : null,
  };
  for (const proto of [html, body]) proto.ownerDocument = doc;
  const add = (parent: Box, child: Box) => {
    child.ownerDocument = doc;
    return parent.add(child);
  };
  vi.stubGlobal('document', doc);
  return { html, body, doc, add };
}
