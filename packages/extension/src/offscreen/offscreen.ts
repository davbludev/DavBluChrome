type OffscreenMessage = {
  target: 'offscreen';
  type: 'CLIPBOARD_READ' | 'CLIPBOARD_WRITE' | 'DETECT_BRAVE';
  text?: string;
};

function legacyClipboard(command: 'copy' | 'paste', text = '') {
  const field = document.createElement('textarea');
  field.style.cssText = 'position:fixed;left:-10000px;top:0;opacity:0';
  field.value = text;
  document.body.append(field);
  try {
    field.focus();
    field.select();
    if (!document.execCommand(command)) throw new Error('Clipboard ' + command + ' failed');
    return field.value;
  } finally {
    field.remove();
  }
}

async function handle(message: OffscreenMessage) {
  switch (message.type) {
    case 'DETECT_BRAVE': {
      const { brave } = navigator as Navigator & { brave?: { isBrave?: () => Promise<boolean> } };
      const isBrave = typeof brave?.isBrave === 'function' ? await brave.isBrave() : false;
      return { ok: true, isBrave };
    }
    case 'CLIPBOARD_READ': {
      let text: string;
      try {
        text = await navigator.clipboard.readText();
      } catch {
        text = legacyClipboard('paste');
      }
      return { ok: true, text };
    }
    case 'CLIPBOARD_WRITE': {
      const text = message.text ?? '';
      try {
        await navigator.clipboard.writeText(text);
      } catch {
        legacyClipboard('copy', text);
      }
      return { ok: true };
    }
  }
}

chrome.runtime.onMessage.addListener((message: OffscreenMessage, _sender, respond) => {
  if (message?.target !== 'offscreen') return false;
  handle(message).then(respond, err => respond({
    ok: false, error: err instanceof Error ? err.message : String(err),
  }));
  return true;
});

export {};
