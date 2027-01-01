# Aether

**A minimalist, performance-minded desktop browser built with Electron and `WebContentsView`.**

## Overview

Aether is a dark, distraction-free Windows browser with tab memory management, ad blocking, private browsing and an optional AI sidebar. It is written in plain HTML, CSS and JavaScript, with no UI framework and no runtime npm dependencies.

## Features

- **Inline tabs:** Chrome-style tabs share the title bar with the native window controls.
- **Tab hibernation:** inactive tabs are unloaded to free memory and restored when clicked.
- **Ad blocking:** network filtering plus a YouTube ad skipper (off by default, enabled in Settings).
- **Incognito windows:** a separate in-memory session whose history is never saved.
- **Split View:** two tabs side by side.
- **Tab tools:** pin, duplicate, mute, hibernate and close others from the context menu.
- **Find in Page and zoom:** `Ctrl+F`, `Ctrl++`, `Ctrl+-`, `Ctrl+0`.
- **Dashboard:** history, downloads, bookmarks, saved sessions and settings at `aether://settings`.
- **AI sidebar:** summarize or ask about pages using your own OpenAI, Gemini or Anthropic key, or a local model through Ollama.

## Screenshots

_Coming soon: new tab page, Split View, settings dashboard and AI sidebar._

## Architecture

- **Process model:** the main process manages windows, tabs, sessions and storage. The toolbar and each page run in separate renderers.
- **Views:** each window is a `BrowserWindow` hosting the toolbar, with one `WebContentsView` per awake tab.
- **Security:** context isolation, sandboxed renderers and narrow preload bridges. Web pages get no access to Node.js or API keys.
- **Storage:** local JSON files in Electron's `userData` folder. AI keys are encrypted with `safeStorage` when available.

**Tech stack:** Electron, Chromium, Node.js, JavaScript, HTML, CSS, electron-builder (NSIS).

## Getting started

Requires the current Node.js LTS release.

```bash
npm install
npm start
```

For auto-restart during development, run `npm run dev`.

## Build a Windows installer

```bash
npm run dist
```

The installer is written to `dist/`.

## Privacy note

When you use the AI sidebar, the text you send, including page content, goes to the provider you chose. Use Ollama to keep it on your computer.