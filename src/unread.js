'use strict';

// Tracks the unread count Facebook puts in the window title ("(3) Messenger"),
// and covers for the case where Facebook doesn't fire a notification itself:
// when the count goes up and no notification arrived, it reads the top chat in
// the chat list and reports it as a new message.

const COUNT_PATTERN = /^\((\d+)\+?\)/;

// Facebook alternates the title with text like "Alice messaged you", which
// carries no count. Only treat a missing count as "all read" after this long.
const RESET_DELAY_MS = 5000;
// Give Facebook's own notification time to arrive before covering for it.
const CHECK_DELAY_MS = 1500;
// Ignore counts while a page is still loading, so existing unread chats don't
// cause a burst of notifications on startup.
const SETTLE_MS = 8000;

function parseTitleCount(title) {
  const match = COUNT_PATTERN.exec(typeof title === 'string' ? title : '');
  return match ? Number(match[1]) : null;
}

// Runs inside the page. Returns the first visible chat in the chat list, or null.
function readTopChat() {
  const noise = /^(unread message:?|active now|mark as read|·)$/i;
  const timeOnly = /^·?\s*(\d{1,3}\s?(s|m|h|d|w|y|min|mins|hr|hrs)|now|just now)$/i;
  const links = document.querySelectorAll('a[href*="/messages/t/"], a[href*="/messages/e2ee/t/"]');
  for (const link of links) {
    const rect = link.getBoundingClientRect();
    if (rect.width < 120 || rect.height < 32) continue; // skip avatars and small links
    const lines = (link.innerText || '')
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line && !noise.test(line) && !timeOnly.test(line));
    if (lines.length === 0) continue;
    const preview = lines.slice(1).join(' ').replace(/\s*·\s*[^·]{1,15}$/, '');
    return { href: link.getAttribute('href'), name: lines[0].slice(0, 100), preview: preview.slice(0, 300) };
  }
  return null;
}

const READ_TOP_CHAT_SCRIPT = `(${readTopChat.toString()})()`;

const keyOf = (chat) => (chat ? `${chat.href}\n${chat.preview}` : '');

class UnreadTracker {
  /**
   * @param {object} options
   * @param {() => Electron.WebContents | null} options.getContents
   * @param {() => boolean} options.isWindowFocused
   * @param {() => number} options.lastNotificationAt  ms timestamp of the last real notification
   * @param {(count: number) => void} options.onCountChange
   * @param {(chat: object | null, count: number) => void} options.onMissedNotification
   */
  constructor(options) {
    this.options = options;
    this.count = 0;
    this.lastKey = '';
    this.settledAt = 0;
    this.resetTimer = null;
    this.checkTimer = null;
    this.increasedAt = 0;
  }

  /** Call when a Messenger page finishes loading. */
  pageLoaded() {
    this.settledAt = Date.now() + SETTLE_MS;
    setTimeout(() => this.refreshBaseline(), SETTLE_MS - 1000);
  }

  handleTitle(title) {
    const count = parseTitleCount(title);
    if (count === null) {
      if (!this.resetTimer && this.count !== 0) {
        this.resetTimer = setTimeout(() => {
          this.resetTimer = null;
          this.setCount(0);
        }, RESET_DELAY_MS);
      }
      return;
    }
    clearTimeout(this.resetTimer);
    this.resetTimer = null;
    this.setCount(count);
  }

  reset() {
    clearTimeout(this.resetTimer);
    clearTimeout(this.checkTimer);
    this.resetTimer = null;
    this.checkTimer = null;
    this.lastKey = '';
    this.setCount(0);
  }

  setCount(count) {
    if (count === this.count) return;
    const previous = this.count;
    this.count = count;
    this.options.onCountChange(count);
    if (count > previous) {
      this.increasedAt = Date.now();
      clearTimeout(this.checkTimer);
      this.checkTimer = setTimeout(() => this.check(), CHECK_DELAY_MS);
    }
  }

  async check() {
    this.checkTimer = null;
    const increasedAt = this.increasedAt;
    const chat = await this.readTopChat();
    const key = keyOf(chat);
    const changed = chat ? key !== this.lastKey : true;
    if (chat) this.lastKey = key;

    if (Date.now() < this.settledAt) return;
    if (this.options.isWindowFocused()) return;
    if (this.options.lastNotificationAt() >= increasedAt - 1000) return; // Facebook already notified
    // Same chat and text at the top: the count went up for some other reason
    // (for example a Facebook notification), not a new message.
    if (!changed) return;
    this.options.onMissedNotification(chat, this.count);
  }

  async refreshBaseline() {
    const chat = await this.readTopChat();
    if (chat) this.lastKey = keyOf(chat);
  }

  async readTopChat() {
    const contents = this.options.getContents();
    if (!contents || contents.isDestroyed()) return null;
    try {
      const chat = await contents.executeJavaScript(READ_TOP_CHAT_SCRIPT);
      return chat && typeof chat.href === 'string' && typeof chat.name === 'string' ? chat : null;
    } catch {
      return null;
    }
  }
}

module.exports = { UnreadTracker, parseTitleCount, readTopChat };
