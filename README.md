# 🤿 PromptDiver

![PromptDiver](web/README.png)

[![Donate via PayPal](https://img.shields.io/badge/Donate-PayPal-blue.svg)](https://www.paypal.com/ncp/payment/N3ACHK948TNW4)

A fast, **zero-dependency** viewer & organizer for your ChatGPT data export.
Read conversations with proper markdown + syntax highlighting, browse every image and voice clip,
group chats by Project/GPT, tag and bulk-organize everything, search/sort, and export to Markdown
or PDF.

No `pip install`. No Node. No build step. Works fully offline. Just Python.

**Your export is never modified.** All edits (delete, rename, message edits, stars/pins/archives,
tags, project names) are saved to a sidecar file `.promptdiver.json` and are fully reversible.

## Requirements

- Python 3.8+ (pre-installed on macOS and most Linux — run with `python3`).
- Your ChatGPT data export — unzip the archive you receive by email.

## Use

1. Request your data in ChatGPT: **Settings → Data controls → Export data**, then unzip it.
2. Run PromptDiver, pointing it at that folder:

   ```bash
   python3 promptdiver.py /path/to/your/chatgpt-export
   ```

   Or drop `promptdiver.py` (with its `web/` folder) **inside** the export folder and run:

   ```bash
   python3 promptdiver.py
   ```

   > On macOS use `python3`; on Windows/Linux `python` typically works.

   If no export folder is detected, the browser opens a **drag-and-drop landing screen** — just
   drop your unzipped export folder onto it. Conversations load immediately; images and audio
   require the folder path argument above.

Your browser opens automatically. Press `Ctrl+C` in the terminal to stop.

## Features

- **Conversations** — markdown rendering, code highlighting + copy buttons, inline images,
  and **voice messages** (transcript + a themed audio player).
- **Search** titles/previews (`⌘K`); **filter** by model, year, project/GPT, or tag;
  **sort** by newest, oldest, title, model, or starred (pinned chats always float to the top).
- **Tags** — create color-coded tags and apply them to individual conversations, a multi-selection,
  or every conversation in a project at once. A "Select" toggle in the sidebar reveals checkboxes
  for bulk operations.
- **Projects** — groups chats by ChatGPT Project vs custom GPT; assign friendly names, jump to
  all conversations in a project, or bulk-tag the whole project.
- **Image gallery** — paginated grid, uploaded vs generated, keyboard lightbox (`←`/`→`/`Esc`).
- **Audio gallery** — every voice clip with its transcript, role, and a link back to its chat.
- **Organize** — move conversations/messages/images/audio to **Trash** (with Restore), rename
  titles, edit message text, star/pin/archive — all reversible, all in the sidecar.
- **Export** — any conversation to **Markdown** or **PDF** (browser print dialog).
- **Sidecar backup & restore** — the **⬇ Backup** button in the topbar downloads your
  `.promptdiver.json` sidecar as a portable file. The **⬆ Restore** button imports it onto any
  export. Because ChatGPT conversation IDs are stable across re-downloads, all your tags and
  settings transfer instantly when you receive a fresh export from ChatGPT.
- **Responsive** — collapsible sidebar with a hamburger toggle. On mobile the sidebar slides in
  as an overlay.
- **Themes** — Dark, Midnight, Light, Paper, Cyberpunk, Retrowave, Forest, Ocean, Ume, Copper,
  Terminal, Organs, Lavender, GPT, Claude, Cute.

## Migrating to a new ChatGPT export

ChatGPT conversation IDs are permanent — the same conversation always gets the same ID across
re-downloads. To carry your work forward:

1. Download and unzip your new export.
2. Click **⬇ Backup** in the current session to save your `.promptdiver.json`.
3. Run `python promptdiver.py /path/to/new-export`.
4. Click **⬆ Restore** and select the saved backup.

Alternatively, just copy `.promptdiver.json` from the old export folder into the new one before
starting.

## Private & non-destructive

Everything runs on `localhost`; nothing is uploaded. Your original export files are never
touched — edits live only in `.promptdiver.json`. Delete that file to reset everything.

## Project layout

```
promptdiver.py    Backend server (Python stdlib only)
web/              Frontend (index.html, style.css, app.js) + vendored libs in web/vendor/
AGENTS.md         Guide for AI agents / contributors
```
