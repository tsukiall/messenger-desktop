'use strict';

// Runs in every app window before Facebook's own scripts. It is sandboxed and
// lives in an isolated world, so Facebook's page cannot reach Node or IPC
// except through the tiny bridge below.

const { contextBridge, ipcRenderer } = require('electron');

// --- Notifications ----------------------------------------------------------
// Facebook calls the browser Notification API. We replace it in the page with
// a stand-in that forwards to the main process, which shows a native Windows
// notification and reports clicks back so Facebook can open the right chat.

const notificationListeners = [];

contextBridge.exposeInMainWorld('__messengerDesktop', {
  notify(payload) {
    ipcRenderer.send('md:notify', payload);
  },
  close(id) {
    ipcRenderer.send('md:notification-close', String(id));
  },
  onEvent(listener) {
    // Only the shim registers, and it does so once.
    if (typeof listener === 'function' && notificationListeners.length === 0) {
      notificationListeners.push(listener);
    }
  },
});

ipcRenderer.on('md:notification-event', (_event, id, type) => {
  for (const listener of notificationListeners) {
    try {
      listener(id, type);
    } catch {
      // A broken page handler must not break other notifications.
    }
  }
});

// This function is serialized and run inside the page itself (main world),
// so it cannot use anything from this file's scope.
function installNotificationShim() {
  const bridge = window.__messengerDesktop;
  if (!bridge || window.__messengerDesktopShim) return;
  Object.defineProperty(window, '__messengerDesktopShim', { value: true });

  const live = new Map();
  let counter = 0;
  const nextId = () => `n${Date.now().toString(36)}-${(counter++).toString(36)}`;
  const str = (value) => (typeof value === 'string' ? value : value == null ? '' : String(value));

  const payloadFor = (id, title, options, source) => {
    const o = options || {};
    const data = o.data && typeof o.data === 'object' ? o.data : null;
    return {
      id,
      source,
      title: str(title),
      body: str(o.body),
      icon: str(o.icon),
      tag: str(o.tag),
      silent: Boolean(o.silent),
      url: data && typeof data.url === 'string' ? data.url : '',
    };
  };

  class DesktopNotification extends EventTarget {
    constructor(title, options) {
      super();
      if (arguments.length === 0) {
        throw new TypeError("Failed to construct 'Notification': 1 argument required, but only 0 present.");
      }
      const o = options || {};
      this.title = str(title);
      this.body = str(o.body);
      this.icon = str(o.icon);
      this.badge = str(o.badge);
      this.image = str(o.image);
      this.tag = str(o.tag);
      this.lang = str(o.lang);
      this.dir = o.dir || 'auto';
      this.data = o.data === undefined ? null : o.data;
      this.silent = Boolean(o.silent);
      this.renotify = Boolean(o.renotify);
      this.requireInteraction = Boolean(o.requireInteraction);
      this.timestamp = typeof o.timestamp === 'number' ? o.timestamp : Date.now();
      this.actions = [];
      this.vibrate = [];
      this.onclick = null;
      this.onshow = null;
      this.onclose = null;
      this.onerror = null;
      Object.defineProperty(this, '__id', { value: nextId() });
      live.set(this.__id, this);
      bridge.notify(payloadFor(this.__id, title, o, 'page'));
      setTimeout(() => this.__fire('show'), 0);
    }

    static get permission() {
      return 'granted';
    }

    static requestPermission(callback) {
      if (typeof callback === 'function') setTimeout(() => callback('granted'), 0);
      return Promise.resolve('granted');
    }

    static get maxActions() {
      return 0;
    }

    close() {
      if (live.has(this.__id)) bridge.close(this.__id);
    }

    __fire(type) {
      const event = new Event(type, { cancelable: type === 'click' });
      const handler = this[`on${type}`];
      if (typeof handler === 'function') {
        try {
          handler.call(this, event);
        } catch (err) {
          setTimeout(() => { throw err; });
        }
      }
      this.dispatchEvent(event);
      if (type === 'close' || type === 'error') live.delete(this.__id);
    }
  }

  bridge.onEvent((id, type) => {
    const notification = live.get(id);
    if (notification) notification.__fire(type);
  });

  Object.defineProperty(window, 'Notification', {
    value: DesktopNotification,
    writable: true,
    configurable: true,
  });

  if (window.ServiceWorkerRegistration) {
    const proto = window.ServiceWorkerRegistration.prototype;
    proto.showNotification = function showNotification(title, options) {
      bridge.notify(payloadFor(nextId(), title, options, 'worker'));
      return Promise.resolve();
    };
    proto.getNotifications = function getNotifications() {
      return Promise.resolve([]);
    };
    // Electron can't receive Web Push (there is no Google push service), so
    // say push isn't available. Facebook then shows notifications from the
    // open page instead of waiting for pushes that never arrive.
    try {
      Object.defineProperty(proto, 'pushManager', { get: () => undefined, configurable: true });
      delete window.PushManager;
    } catch {
      // Not fatal: notifications from the open page still work.
    }
  }
}

if (typeof contextBridge.executeInMainWorld === 'function') {
  contextBridge.executeInMainWorld({ func: installNotificationShim });
}

// --- Links ------------------------------------------------------------------
// Catch link clicks before Facebook's router sees them, so anything that isn't
// Messenger opens in the default browser instead of inside this window.

function onLinkActivated(event) {
  if (event.type === 'click' && event.button !== 0) return;
  if (event.type === 'auxclick' && event.button !== 1) return;
  const anchor = event.target instanceof Element ? event.target.closest('a[href]') : null;
  if (!anchor || typeof anchor.href !== 'string') return;
  const href = anchor.href;
  if (!href || href.startsWith('javascript:')) return;
  // Same-page anchors ("#") are UI controls, not navigation.
  if (anchor.getAttribute('href') === '#') return;

  let decision;
  try {
    decision = ipcRenderer.sendSync('md:classify-url', href);
  } catch {
    return;
  }
  if (!decision || decision.action === 'app') return;

  event.preventDefault();
  event.stopImmediatePropagation();
  if (decision.action === 'external' || decision.action === 'home') {
    ipcRenderer.send('md:open-external', href);
  }
}

window.addEventListener('click', onLinkActivated, true);
window.addEventListener('auxclick', onLinkActivated, true);

// --- Opening a chat from a notification --------------------------------------
// Prefer clicking the chat in the list (instant, no reload); fall back to
// loading the chat's address.

ipcRenderer.on('md:open-thread', (_event, href) => {
  let target;
  try {
    target = new URL(href, window.location.href);
  } catch {
    return;
  }
  for (const anchor of document.querySelectorAll('a[href]')) {
    if (anchor.getAttribute('href') === href || anchor.href === target.href) {
      anchor.click();
      return;
    }
  }
  window.location.assign(target.href);
});
