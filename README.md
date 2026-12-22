# Messenger Desktop

A dedicated Windows app for Facebook Messenger: its own window, taskbar icon,
tray icon and native notifications. It isn't tied to Chrome or Edge. It runs
Facebook's official Messenger web client (`facebook.com/messages`) in its own
built-in engine (Electron), so it works exactly like Messenger in a browser,
including encrypted chats and calls. It doesn't break any rules for your account.

Not affiliated with or endorsed by Meta.

## What it does differently from the Facebook app or a browser PWA

| | |
|---|---|
| **Notifications** | Native Windows notifications under the app's own name, with the sender's photo. They have their own switch in Windows Settings › Notifications and don't depend on Chrome's or Edge's settings. |
| **Just Messenger** | Only Messenger pages load in the window. Profiles, posts, groups and the rest of Facebook open in your browser, and Facebook's top bar is hidden. |
| **Links** | Every outside link opens in your default browser, with Facebook's `l.facebook.com` redirect removed. |
| **Tray** | Closing the window keeps the app in the tray so messages keep arriving. Right-click the tray icon to quit. |
| **Unread badge** | Shows a count on the taskbar icon and a dot on the tray icon. |

Also included: start at Windows sign-in (starts in the tray), remembered window size and zoom,
spell check, a right-click menu (open/copy link, copy/save image), screen sharing in calls,
and an offline page that reconnects by itself.

## Install

Run `dist/MessengerDesktop-Setup-<version>.exe`. From Windows Explorer the repo is at
`\\wsl.localhost\Ubuntu-22.04\home\tsukiall\repos\messenger-desktop\dist`.

The installer isn't code-signed, so Windows SmartScreen may say *"Windows protected your PC"*.
Choose **More info › Run anyway**. It installs for your user only, with Start menu and
desktop shortcuts. Uninstall it from Settings › Apps.

## Settings

These are in the **File** menu (press `Alt` to show the menu bar), and most are also in the tray menu:

- **Show message text in notifications**: turn off to show only the sender's name.
- **Close to tray**: turn off to quit when you close the window.
- **Start when I sign in to Windows**: starts in the tray.
- **Hide Facebook top bar**
- **Go to Messenger** (`Ctrl+Shift+M`), **Open Facebook in browser**, **Log out…**

Zoom: `Ctrl+=`, `Ctrl+-`, `Ctrl+0`, or `Ctrl` + mouse wheel.

App data (login session, settings) lives in `%APPDATA%\Messenger Desktop`.

## Known limits

- **The app has to be running to get notifications.** Facebook can't push to it while it's
  closed, which is why closing it sends it to the tray.
- **Notifications:** the app shows Facebook's own notifications natively. If Facebook doesn't send
  one, the app notices the unread count going up and builds one from the top chat in the list.
- **Unread count** comes from the Facebook page title. That count may also include regular Facebook
  notifications, not only messages.
- **Hiding the top bar** depends on Facebook's page layout. If Facebook changes it and something
  looks off, untick *File › Hide Facebook top bar*.
- **Screen sharing** in calls uses a simple list of screens and windows to choose from.
- **Logging out** clears the app's saved data. You'll need your Messenger PIN to restore encrypted
  chats when you sign in again.

## Development

Requires Node.js 22. Built and tested from WSL (Ubuntu 22.04) targeting Windows 11.

```sh
npm install
npm start           # run the app (on Linux under WSLg, or on Windows)
npm test            # unit tests for the link/navigation rules
npm run smoke       # launches the app against the live site with a throwaway profile, checks
                    # the link rules and notification hook, saves a screenshot. No sign-in needed.
npm run icons       # re-render icons and badges from the SVG in scripts/make-icons.mjs
npm run dist:win    # build dist/MessengerDesktop-Setup-<version>.exe
```

`dist:win` from WSL: electron-builder needs Wine to finish a Windows installer on Linux.
To avoid that, the script copies the source to `%LOCALAPPDATA%\Temp\messenger-desktop-build`
and builds it with the Windows Node.js (`node`/`npm` must be on the Windows PATH). Then it
copies the installer back into `dist/`. You can delete that folder at any time; the next
build recreates it.

### Layout

| File | Role |
|---|---|
| `src/main.js` | App lifecycle, window, tray, menus, navigation rules, permissions |
| `src/url-policy.js` | Decides whether a URL stays in the app, goes to the browser, or is blocked |
| `src/preload.js` | Runs in the page: replaces the browser Notification API, catches link clicks |
| `src/notifications.js` | Native notifications, with sender photos and click-to-open |
| `src/unread.js` | Unread count from the page title, and notifications Facebook didn't send |
| `src/settings.js` | JSON settings file |
| `assets/` | Icons, unread badges, offline page |
| `test/` | Unit tests and the smoke test |

The page runs sandboxed with context isolation and no Node access. It can only reach the
app through a small bridge for notifications and link handling. Permissions (notifications,
microphone, camera, screen sharing) are granted only to `facebook.com`.
