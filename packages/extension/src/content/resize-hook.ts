type ResizeScope = typeof globalThis & {
  __davbluResizeHooked?: boolean;
  __davbluOnResize?: (event: Event) => void;
};
const scope = globalThis as ResizeScope;

/**
 * Listeners of window events run in the order they were added, even capturing ones. Only one added
 * at document_start, before any page script, can keep an event from the page.
 */
export function installResizeHook(): void {
  if (scope.__davbluResizeHooked) return;
  scope.__davbluResizeHooked = true;
  window.addEventListener('resize', (event) => scope.__davbluOnResize?.(event), true);
}

export function setResizeInterceptor(interceptor: ((event: Event) => void) | undefined): void {
  scope.__davbluOnResize = interceptor;
}
