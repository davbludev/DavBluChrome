import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Box, page } from './fake-layout.js';
import { createPageScroller } from './page-scroller.js';

const reveal = (box: Box) => createPageScroller().reveal(box as unknown as Element);

beforeEach(() => {
  vi.stubGlobal('getComputedStyle', (box: Box) => box.style);
});
afterEach(() => vi.unstubAllGlobals());

describe('reveal', () => {
  it('leaves the page alone when the target is already visible', () => {
    const { html, body, add } = page('visible', 'visible', 4000);
    const button = add(body, new Box(10, 700, 100, 40));
    expect(reveal(button).reachable).toBe(true);
    expect(html.scrollTop).toBe(0);
  });

  it('centers an off-screen target in a page the user can scroll', () => {
    const { html, body, add } = page('visible', 'visible', 4000);
    const result = reveal(add(body, new Box(10, 2000, 100, 40)));
    expect(html.scrollTop).toBe(1620);
    expect(result).toMatchObject({ reachable: true, rect: { y: 380 } });
  });

  it.each([['hidden', 'visible'], ['visible', 'hidden'], ['clip', 'visible']])(
    'never scrolls a locked page (html %s, body %s)',
    (htmlOverflow, bodyOverflow) => {
      const { html, body, add } = page(htmlOverflow, bodyOverflow, 4000);
      expect(reveal(add(body, new Box(10, 2000, 100, 40))).reachable).toBe(false);
      expect(html.scrollTop).toBe(0);
      expect(body.scrollTop).toBe(0);
    },
  );

  it('scrolls the inner list but not the hidden shell around it', () => {
    const { html, body, add } = page('hidden', 'visible', 900);
    const shell = add(body, new Box(0, 0, 1000, 800, { overflow: 'hidden', contentHeight: 1200 }));
    const list = add(shell, new Box(0, 100, 1000, 600, { overflow: 'auto', contentHeight: 3000 }));
    const result = reveal(add(list, new Box(0, 1500, 100, 40)));
    expect(result.reachable).toBe(true);
    expect(list.scrollTop).toBe(1220);
    expect([html.scrollTop, shell.scrollTop]).toEqual([0, 0]);
  });

  it('does not scroll the page for a fixed element', () => {
    const { html, body, add } = page('visible', 'visible', 4000);
    expect(reveal(add(body, new Box(0, 900, 100, 40, { position: 'fixed' }))).reachable).toBe(false);
    expect(html.scrollTop).toBe(0);
  });

  it('centers a visible target that a sticky header covers', () => {
    const { html, body, doc, add } = page('visible', 'visible', 4000);
    const header = add(body, new Box(0, 0, 1000, 60, { position: 'fixed' }));
    const button = add(body, new Box(10, 1000, 100, 40));
    html.scrollTop = 990;
    doc.covering = header;
    reveal(button);
    expect(html.scrollTop).toBe(620);
  });
});

describe('scroll', () => {
  const scroll = (box: Box | undefined, change: { to?: 'top' | 'bottom'; deltaY?: number }) =>
    createPageScroller().scroll(box as unknown as Element | undefined, change);

  it('scrolls the viewport when the user can', () => {
    const { html } = page('visible', 'visible', 4000);
    expect(scroll(undefined, { to: 'bottom' })).toEqual({ scrollX: 0, scrollY: 3200 });
    expect(html.scrollTop).toBe(3200);
  });

  it('scrolls the largest panel of a locked page', () => {
    const { html, body, add } = page('hidden', 'hidden', 900);
    const side = add(body, new Box(0, 0, 200, 800, { overflow: 'auto', contentHeight: 2000 }));
    const main = add(body, new Box(200, 0, 800, 800, { overflow: 'auto', contentHeight: 2000 }));
    scroll(undefined, { to: 'bottom' });
    expect([html.scrollTop, side.scrollTop, main.scrollTop]).toEqual([0, 0, 1200]);
  });

  it.each([{ to: 'bottom' as const }, { deltaY: 300 }])('leaves a locked page in place (%o)', (change) => {
    const { html } = page('hidden', 'visible', 4000);
    scroll(undefined, change);
    expect(html.scrollTop).toBe(0);
  });

  it('never scrolls a hidden element, only its scrollable ancestor', () => {
    const { html, body, add } = page('visible', 'visible', 4000);
    const hidden = add(body, new Box(0, 0, 500, 500, { overflow: 'hidden', contentHeight: 900 }));
    scroll(hidden, { deltaY: 100 });
    expect([html.scrollTop, hidden.scrollTop]).toEqual([0, 0]);
    scroll(hidden, { to: 'bottom' });
    expect([html.scrollTop, hidden.scrollTop]).toEqual([3200, 0]);
  });
});

it('survives serialization into a frame', () => {
  expect(() => new Function(`return (${createPageScroller.toString()})()`)()).not.toThrow();
});
