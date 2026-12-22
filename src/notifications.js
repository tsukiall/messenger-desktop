'use strict';

const { Notification, nativeImage } = require('electron');
const policy = require('./url-policy');

const MAX_KEPT = 50;

function clip(value, max) {
  return typeof value === 'string' ? value.slice(0, max) : '';
}

/** Validates a notification request coming from a page. */
function sanitizePayload(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = clip(raw.id, 64);
  if (!id) return null;
  return {
    id,
    source: raw.source === 'worker' ? 'worker' : 'page',
    title: clip(raw.title, 200),
    body: clip(raw.body, 1000),
    icon: clip(raw.icon, 4096),
    tag: clip(raw.tag, 200),
    silent: Boolean(raw.silent),
    url: clip(raw.url, 4096),
  };
}

/**
 * Shows native notifications and keeps them referenced so their click
 * handlers survive (Windows lets people click old ones in the Action Center).
 */
class NotificationCenter {
  /**
   * @param {object} options
   * @param {Electron.Session} options.session   used to download profile pictures
   * @param {string} options.appName
   * @param {Electron.NativeImage} options.appIcon
   * @param {() => boolean} options.showPreview  whether to include message text
   * @param {(n: object) => void} options.onClick
   */
  constructor({ session, appName, appIcon, showPreview, onClick }) {
    this.session = session;
    this.appName = appName;
    this.appIcon = appIcon;
    this.showPreview = showPreview;
    this.onClick = onClick;
    this.kept = new Map(); // id -> { notification, contents, tag }
    this.lastShownAt = 0;
  }

  /**
   * @param {object} n  sanitized payload plus { contents } (the page that asked)
   *                    or { contents: null } for notifications the app makes itself
   */
  async show(n) {
    if (!Notification.isSupported()) return;
    this.lastShownAt = Date.now();

    const icon = await this.loadIcon(n.icon);
    const notification = new Notification({
      title: n.title || this.appName,
      body: this.showPreview() ? n.body : 'New message',
      icon,
      silent: n.silent,
    });

    // A repeated tag replaces the earlier notification, as in browsers.
    if (n.tag) {
      for (const [id, entry] of this.kept) {
        if (entry.tag === n.tag && entry.contents === n.contents) {
          entry.notification.close();
          this.kept.delete(id);
        }
      }
    }

    notification.on('click', () => this.onClick(n));
    notification.on('close', () => this.tellPage(n, 'close'));
    notification.on('failed', () => this.tellPage(n, 'error'));

    this.kept.set(n.id, { notification, contents: n.contents, tag: n.tag });
    while (this.kept.size > MAX_KEPT) {
      this.kept.delete(this.kept.keys().next().value);
    }
    notification.show();
  }

  close(contents, id) {
    const entry = this.kept.get(id);
    if (entry && entry.contents === contents) {
      entry.notification.close();
      this.kept.delete(id);
    }
  }

  tellPage(n, type) {
    if (n.source === 'page' && n.contents && !n.contents.isDestroyed()) {
      n.contents.send('md:notification-event', n.id, type);
    }
  }

  async loadIcon(url) {
    try {
      if (url.startsWith('data:image/')) {
        const image = nativeImage.createFromDataURL(url);
        return image.isEmpty() ? this.appIcon : image;
      }
      if (!policy.isFacebookImageUrl(url)) return this.appIcon;
      const response = await this.session.fetch(url, { signal: AbortSignal.timeout(3000) });
      if (!response.ok) return this.appIcon;
      const image = nativeImage.createFromBuffer(Buffer.from(await response.arrayBuffer()));
      return image.isEmpty() ? this.appIcon : image;
    } catch {
      return this.appIcon;
    }
  }
}

module.exports = { NotificationCenter, sanitizePayload };
