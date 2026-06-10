# AGENTS.md — PromptDiver

Guidance for AI agents (and humans) working in this repository.

## What this is

PromptDiver is a **zero-dependency** local viewer/organizer for a ChatGPT data export.
Run `python promptdiver.py [export-folder]`; it starts a tiny stdlib HTTP server and opens a
browser UI for reading conversations, browsing image & audio galleries, grouping by project/GPT,
tagging and bulk-organizing, searching/filtering, editing, and exporting (Markdown / PDF).

## Non-negotiable principles

1. **No third-party dependencies.** Backend is Python standard library only — no `pip install`,
   no `requirements.txt`, no virtualenv. Frontend libraries (marked, highlight.js) are
   **vendored** in `web/vendor/` so the app works fully offline. Do not add a CDN dependency or
   a build step (no Node, no bundler, no transpiler).
2. **The export is sacred — never modify it.** PromptDiver must NEVER write to, move, or delete
   anything in the user's export (`conversations-*.json`, images, audio, manifest). All
   user edits — trash/delete, rename, message edits, star/pin/archive, tags, project names — are
   stored in a **sidecar file `.promptdiver.json`** inside the export folder and applied as an
   overlay at read time. There is a guard test for this: conversation-*.json checksums must be
   identical before and after any session.
3. **Single command to run.** Must keep working with just `python promptdiver.py`.

## Architecture

```
promptdiver.py   Backend. Loads data at startup (or via browser setup), serves API + static files.
web/index.html   Markup. Links /style.css, /app.js, and /vendor/* (all served by the backend).
web/style.css    All styling + themes + responsive rules + @media print (PDF export).
web/app.js       All frontend logic (no framework).
web/vendor/      Vendored marked.min.js, highlight.min.js, highlight-github-dark.min.css.
```

### Startup & setup mode

At module load `find_export_dir()` looks for a valid export folder. If one is found,
`init_from_dir(path)` runs immediately and sets `APP_READY = True`. If nothing is found the
server starts in **setup mode** (`APP_READY = False`) and serves the browser a themed
drag-and-drop landing screen.

- `POST /api/setup` — browser sends `{"conversations": [...]}` (conversation arrays read from
  dropped `conversations-*.json` files). Calls `init_from_conversations()` which bootstraps state
  in memory (no filesystem path; images/audio unavailable). Sets `APP_READY = True`.
- `GET /api/status` — returns `{"ready": bool, "export_dir": str|null}`. The frontend
  calls this before boot to decide whether to show the landing or the main UI.

### Backend data flow (`promptdiver.py`)

After initialisation the following globals are set and remain read-only until the next
`init_from_dir()` / `init_from_conversations()` call:

- `CONV_ALL` — `id -> full conversation` (raw export data; never mutated).
- `CONV_ORDER` / `CONV_PREVIEW` — sort order and cached sidebar previews.
- `ALL_IMAGES` / `IMAGE_BY_ID`, `ALL_AUDIO` / `AUDIO_BY_ID` — media with numeric ids.
- `FILE_ID_MAP` (image pointer→id), `AUDIO_PTR_MAP` (audio pointer→id) from the manifest.
- `POINTER_META` — audio pointer → `{text, role, cid, title}` (for the audio gallery).
- `SIDECAR` — the mutable overlay; written atomically to disk after every mutation.
- `CONV_INDEX` / `STATS` — derived views; recomputed by `rebuild()` after every mutation.

The sidecar overlay is applied in builder functions, NOT by mutating `CONV_ALL`:
- `build_conv_index()` excludes trashed convs, applies title edits + flags, attaches tags.
- `get_conv_overlayed(cid)` returns a *copy* with title/message-text edits applied and trashed
  message nodes spliced out (children reparented so the `current_node→parent` chain stays intact).
- `build_image_list()` / `build_audio_list()` filter out trashed paths.
- `build_projects()` groups visible convs by `gizmo_id`.
- `build_tags()` returns tag definitions with live conversation counts.
- After any mutation: `mutate()` writes the sidecar (atomic temp→replace) and calls `rebuild()`.

`save_sidecar()` is a no-op when `EXPORT_DIR is None` (in-memory / setup mode).

### Sidecar `.promptdiver.json` shape

```json
{
  "version": 1,
  "trash":    { "conversations": [id], "messages": {cid: [node_id]}, "images": [relpath], "audio": [relpath] },
  "edits":    { "titles": {cid: str}, "messages": {cid: {node_id: str}} },
  "flags":    { "starred": {cid: bool}, "pinned": {cid: bool}, "archived": {cid: bool} },
  "projects": { "names": {gizmo_id: str} },
  "tags":     { "defined": {tag_id: {name, color}}, "conv_tags": {cid: [tag_id]} }
}
```

Tag IDs are `secrets.token_hex(3)` hex strings. They are stable across export re-downloads
because they live only in the sidecar and are referenced only by those IDs.

### HTTP routes

**GET (read):**
`/api/status`, `/api/conversations`, `/api/images`, `/api/audio`, `/api/projects`, `/api/stats`,
`/api/trash`, `/api/tags`, `/api/conversation/{id}`, `/api/sidecar/export`,
`/img/{id}`, `/img-by-id/{ptr}`, `/audio/{id}`, `/audio-by-id/{ptr}`, and static `web/` assets
(path-traversal guarded).

**POST (write):**
`/api/setup` — one-time bootstrap from browser-uploaded conversation data.
`/api/sidecar/import` — replace the current sidecar wholesale (validates `tags` key present).
`/api/trash`, `/api/restore`, `/api/trash/empty`,
`/api/edit/title`, `/api/edit/message`, `/api/flag`, `/api/project/name`,
`/api/tag/define`, `/api/tag/delete`, `/api/tag/assign`, `/api/tag/assign_many`
— all routed through `mutate(action, body)`.

## ChatGPT export data shapes (what the parsing assumes)

- Conversations live in `conversations-*.json` (a JSON array of conversation objects).
- Each conversation has a `mapping`: `node_id -> { message, parent, children }`, plus a
  `current_node`. The canonical message thread is reconstructed by walking
  `current_node → parent → …` and reversing (see `buildChain` in `app.js`). This is more
  reliable than sorting by `create_time`, which is often `0` on tool/image nodes.
- A message's `content.parts` is a list of either strings (markdown text) or objects. Image
  objects have `content_type: "image_asset_pointer"` and an `asset_pointer` like
  `sediment://file_…` or `file-service://file-…`.
- **Voice conversations** use `content.content_type: "multimodal_text"` whose parts are objects:
  `audio_transcription` (spoken text), `audio_asset_pointer` (assistant audio, `asset_pointer`
  direct, `format: "wav"`), and `real_time_user_audio_video_asset_pointer` (user audio, pointer
  nested at `.audio_asset_pointer.asset_pointer`).
- `export_manifest.json` (if present) maps logical file ids to relative paths — preferred for
  resolving image/audio pointers; otherwise filenames are matched by regex.
- **Projects & GPTs:** `gizmo_id` / `conversation_template_id` starting with `g-p-` is a
  ChatGPT Project; other `g-…` values are custom GPTs. The export never includes names — they
  are user-assigned and stored in the sidecar.

## Conventions for changes

- **New read endpoints:** add a branch in `Handler.do_GET`.
- **New write endpoints:** either add an action key to the `actions` map in `do_POST` and handle
  it in `mutate()`, or add a dedicated branch before `actions` for more complex cases
  (`/api/setup`, `/api/sidecar/import`). Writes go ONLY to the sidecar, never to the export.
- **Frontend:** no framework — plain DOM + `marked`/`hljs`. Match existing helpers
  (`escHtml`, `hl`, `fmtDate`, `debounce`, `api`). Always `escHtml()` any export-derived
  string before injecting into the DOM.
- **Responsive CSS:** sidebar collapses to `width:0` on desktop via `.collapsed`; on mobile
  (`≤768px`) it becomes a fixed overlay using `transform:translateX(-100%)`. Both toggled by
  `toggleSidebar()` in `app.js`.
- **Select mode:** `#conv-list.select-mode` makes checkboxes permanently visible. The
  `selectModeActive` flag in `app.js` tracks this; `clearSelection()` always resets it.
- New static assets go under `web/`; new vendored libs under `web/vendor/` (pin the version).

## Run & test

```bash
python3 promptdiver.py path/to/export       # explicit path (macOS/Linux)
python3 promptdiver.py                      # auto-detect, or opens setup screen if not found
python  promptdiver.py                      # Windows typically uses python
```

For development without a real export, create a fixture folder with a small
`conversations-000.json`, an image, and optionally `export_manifest.json`, then point the
script at it.

**Verify:** sidebar lists conversations, clicking one renders markdown + inline images, Gallery
tab shows images with working lightbox, search/filter/sort/tags behave, Markdown/PDF export
buttons work, **⬇ Backup** downloads valid JSON, **⬆ Restore** re-applies it and refreshes the
UI, and the original export files are byte-identical afterwards (read-only).
