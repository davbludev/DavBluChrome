import type { ContentMessage } from '@davblu/chrome-shared';
import { VirtualCursorController } from './cursor.js';
import * as dom from './dom-helpers.js';
import { PageGuard } from './page-guard.js';
import { installResizeHook } from './resize-hook.js';

const pageGuard = new PageGuard();
const scope = window as Window & { __davbluChromeContentLoaded?: boolean };

async function route(msg: ContentMessage, cursor?: VirtualCursorController) {
  switch (msg.type) {
    case 'PING': return { ok: true };
    case 'CURSOR_MOVE':
      await cursor?.move(msg.fromX, msg.fromY, msg.toX, msg.toY, msg.durationMs, msg.agent, msg.actionLabel, msg.targetRect);
      break;
    case 'CURSOR_CLICK':
      cursor?.click(msg.x, msg.y, msg.button, msg.clickCount, msg.agent, msg.actionLabel, msg.targetRect);
      break;
    case 'CURSOR_TYPE':
      cursor?.type(msg.x, msg.y, msg.previewText, msg.masked, msg.agent, msg.targetRect);
      break;
    case 'CURSOR_SCROLL':
      cursor?.scroll(msg.x, msg.y, msg.deltaX, msg.deltaY, msg.agent);
      break;
    case 'CURSOR_DRAG':
      await cursor?.drag(msg.fromX, msg.fromY, msg.toX, msg.toY, msg.durationMs, msg.agent, msg.badgeText);
      break;
    case 'CURSOR_STATUS':
      cursor?.status(msg.actionLabel, msg.agent, msg.paused, msg.settings, msg.busy);
      break;
    case 'CURSOR_HIDE':
      cursor?.hide();
      break;
    case 'CURSOR_SET_VISIBILITY_TEMP':
      cursor?.setTempHidden(msg.hidden);
      break;
    case 'SCROLL_HOLD':
      pageGuard.holdScroll(msg.id);
      break;
    case 'SCROLL_RELEASE':
      pageGuard.releaseScroll(msg.id);
      break;
    case 'CAPTURE_SHIELD':
      pageGuard.shieldCapture(msg.active);
      break;
    case 'SHOW_ANNOTATIONS':
      cursor?.showAnnotations(msg.items);
      break;
    case 'CLEAR_ANNOTATIONS':
      cursor?.clearAnnotations();
      break;
    case 'DOM_INSPECT_SNAPSHOT': return dom.inspectSnapshot(msg);
    case 'DOM_RESOLVE_TARGET': return dom.resolveTarget(msg);
    case 'DOM_GET_CONTENT': return dom.getPageContent(msg);
    case 'DOM_FORM_ACTION': return dom.formAction(msg);
    case 'DOM_DROP_FILES': return dom.dropFiles(msg);
    case 'DOM_WEB_STORAGE': return dom.webStorage(msg);
    case 'DOM_CHECK_WAIT': return dom.checkWait(msg);
    case 'DOM_IS_PASSWORD_FOCUSED': return dom.isPasswordFocused();
    case 'DOM_SCROLL_CONTAINER': return dom.scrollContainer(msg);
    default: {
      const unknown: never = msg;
      throw new Error('Unsupported content message: ' + String(unknown));
    }
  }
  return { ok: true };
}

if (!scope.__davbluChromeContentLoaded) {
  installResizeHook(); // For tabs that were open before the extension was.
  const cursor = window === window.top ? new VirtualCursorController() : undefined;
  chrome.runtime.onMessage.addListener((msg: ContentMessage, _sender, respond) => {
    if (window !== window.top && !msg.type?.startsWith('DOM_')) return false;
    route(msg, cursor).then(respond, error => respond({
      ok: false, error: error instanceof Error ? error.message : String(error),
    }));
    return true;
  });
  scope.__davbluChromeContentLoaded = true;
}
