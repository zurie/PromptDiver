#!/usr/bin/env python3
"""
PromptDiver — ChatGPT Export Viewer
-----------------------------------
A near-zero-dependency local viewer for a ChatGPT data export.

    python promptdiver.py [path/to/export/folder]

Pure Python standard library — no pip installs, no Node, nothing to build.
Frontend libs (marked, highlight.js) are vendored in web/vendor/, so it works offline.

Edits (delete/trash, rename, message edits, star/pin/archive, project names) are stored in a
sidecar file `.promptdiver.json` inside the export folder. Your original conversations-*.json
files are NEVER modified — every change is an overlay applied at read time and is reversible.

Python 3.8+ required.
"""

import json
import mimetypes
import os
import re
import secrets
import socket
import sys
import threading
import time
import webbrowser
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from urllib.parse import unquote, urlparse

# ── Paths / constants ──────────────────────────────────────────────────────────
BASE_DIR = Path(__file__).parent.resolve()
STATIC_DIR = BASE_DIR / "web"
OVERLAY_FILE = ".promptdiver.json"

IMG_EXTS = {".png", ".jpg", ".jpeg", ".webp", ".gif"}
SND_EXTS = {".wav", ".mp3", ".m4a", ".opus", ".ogg", ".flac", ".aac"}


def locate_data_dir():
    if len(sys.argv) > 1:
        p = Path(sys.argv[1]).expanduser().resolve()
        if p.is_dir():
            return p
        print(f"Error: '{sys.argv[1]}' is not a directory.")
        sys.exit(1)
    if list(BASE_DIR.glob("conversations-*.json")):
        return BASE_DIR
    subdirs = [d for d in BASE_DIR.iterdir()
               if d.is_dir() and list(d.glob("conversations-*.json"))]
    if len(subdirs) == 1:
        return subdirs[0]
    return None


# ── Conversation loading ───────────────────────────────────────────────────────
def peek_user_message(conv: dict) -> str:
    mapping = conv.get("mapping") or {}
    for node in mapping.values():
        msg = node.get("message") or {}
        if msg.get("author", {}).get("role") != "user":
            continue
        for part in (msg.get("content") or {}).get("parts") or []:
            if isinstance(part, str) and part.strip():
                return part.strip()[:120]
            if isinstance(part, dict) and part.get("content_type") == "audio_transcription":
                t = (part.get("text") or "").strip()
                if t:
                    return t[:120]
    return ""


def read_all_conversations(data_dir: Path):
    """Return (order list of ids, dict id->full conv, dict id->preview)."""
    order, lookup, snippets = [], {}, {}
    for f in sorted(data_dir.glob("conversations-*.json")):
        # Skip the aggregate conversations.json if a numbered set exists
        try:
            data = json.loads(f.read_text(encoding="utf-8"))
            if not isinstance(data, list):
                continue
            for c in data:
                cid = c.get("id") or c.get("conversation_id") or ""
                if not cid or cid in lookup:
                    continue
                lookup[cid] = c
                snippets[cid] = peek_user_message(c)
                order.append(cid)
        except Exception as e:
            print(f"  Warning: could not read {f.name}: {e}")
    order.sort(key=lambda cid: lookup[cid].get("create_time") or 0, reverse=True)
    print(f"✅ Loaded {len(order)} conversations")
    return order, lookup, snippets


# ── Media scan ─────────────────────────────────────────────────────────────────
def resolve_image_kind(rel_path: Path) -> str:
    for part in rel_path.parts[:-1]:
        if re.match(r"user-[A-Za-z0-9_-]+", part):
            return "generated"
        if part.lower() in ("dalle-generations", "dalle_generations"):
            return "generated"
    if re.match(r"file_[0-9a-f]+\.", rel_path.name, re.IGNORECASE):
        return "generated"
    return "uploaded"


def walk_media_files(data_dir: Path):
    image_list, audio_list, seen = [], [], set()
    for root, dirs, files in os.walk(data_dir):
        dirs[:] = sorted(d for d in dirs if not d.startswith("."))
        for fname in sorted(files):
            p = Path(root) / fname
            ext = p.suffix.lower()
            rel = p.relative_to(data_dir)
            key = rel.as_posix()
            if key in seen:
                continue
            if ext in IMG_EXTS:
                seen.add(key)
                image_list.append({"id": len(image_list), "name": fname, "path": key,
                               "type": resolve_image_kind(rel)})
            elif ext in SND_EXTS:
                seen.add(key)
                audio_list.append({"id": len(audio_list), "name": fname, "path": key})
    print(f"✅ Found {len(image_list)} images, {len(audio_list)} audio files")
    return image_list, audio_list


def parse_manifest_ptrs(manifest_path: Path, exts: set) -> dict:
    result = {}
    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        for key in manifest.get("logical_files", {}):
            if not any(key.lower().endswith(e) for e in exts):
                continue
            basename = key.split("/")[-1]
            if "#" in basename:
                continue
            m = re.match(r"(file[-_][A-Za-z0-9]+)", basename)
            if m:
                result[m.group(1)] = key
    except Exception as e:
        print(f"  Warning: could not parse manifest: {e}")
    return result


def map_img_pointers(data_dir: Path, image_list: list) -> dict:
    ptr_map = {}
    manifest_path = data_dir / "export_manifest.json"
    if manifest_path.exists():
        ptr_to_relpath = parse_manifest_ptrs(manifest_path, IMG_EXTS)
        path_to_id = {img["path"]: img["id"] for img in image_list}
        for ptr_id, rel in ptr_to_relpath.items():
            if rel in path_to_id:
                ptr_map[ptr_id] = path_to_id[rel]
    else:
        for img in image_list:
            m = re.match(r"(file[-_][A-Za-z0-9]+)", img["name"])
            if m:
                ptr_map[m.group(1)] = img["id"]
    print(f"✅ Indexed {len(ptr_map)} image pointers")
    return ptr_map


def map_aud_pointers(data_dir: Path, audio_list: list) -> dict:
    """pointer_id -> audio numeric id."""
    amap = {}
    path_to_id = {a["path"]: a["id"] for a in audio_list}
    manifest_path = data_dir / "export_manifest.json"
    if manifest_path.exists():
        ptr_to_relpath = parse_manifest_ptrs(manifest_path, SND_EXTS)
        for ptr_id, rel in ptr_to_relpath.items():
            if rel in path_to_id:
                amap[ptr_id] = path_to_id[rel]
    else:
        for a in audio_list:
            m = re.match(r"(file[-_][A-Za-z0-9]+)", a["name"])
            if m:
                amap[m.group(1)] = a["id"]
    print(f"✅ Indexed {len(amap)} audio pointers")
    return amap


def collect_audio_meta(lookup: dict) -> dict:
    """Map audio pointer file_id -> {text, role, cid, title} using transcripts."""
    meta = {}
    for cid, conv in lookup.items():
        title = conv.get("title") or "Untitled"
        for node in (conv.get("mapping") or {}).values():
            msg = node.get("message") or {}
            role = (msg.get("author") or {}).get("role")
            parts = (msg.get("content") or {}).get("parts") or []
            text = ""
            ptrs = []
            for p in parts:
                if not isinstance(p, dict):
                    continue
                ct = p.get("content_type")
                if ct == "audio_transcription":
                    text = (p.get("text") or "").strip()
                elif ct == "audio_asset_pointer":
                    ptrs.append(p.get("asset_pointer") or "")
                elif ct == "real_time_user_audio_video_asset_pointer":
                    ap = (p.get("audio_asset_pointer") or {}).get("asset_pointer") or ""
                    ptrs.append(ap)
            for ptr in ptrs:
                fid = re.sub(r"^(sediment|file-service)://", "", ptr)
                m = re.match(r"(file[-_][A-Za-z0-9]+)", fid)
                if m:
                    meta[m.group(1)] = {"text": text, "role": role, "cid": cid, "title": title}
    return meta


# ── Overlay (the sidecar where all edits live) ─────────────────────────────────
OVERLAY_DEFAULTS = {
    "version": 1,
    "prefs": {"theme": ""},
    "trash": {"conversations": [], "messages": {}, "images": [], "audio": []},
    "edits": {"titles": {}, "messages": {}},
    "flags": {"starred": {}, "pinned": {}, "archived": {}},
    "projects": {"names": {}},
    "tags": {"defined": {}, "conv_tags": {}},
}


def _fill_defaults(d, defaults):
    for k, v in defaults.items():
        if k not in d:
            d[k] = json.loads(json.dumps(v))
        elif isinstance(v, dict) and isinstance(d[k], dict):
            _fill_defaults(d[k], v)
    return d


def read_overlay(data_dir: Path) -> dict:
    path = data_dir / OVERLAY_FILE
    data = {}
    if path.exists():
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except Exception as e:
            print(f"  Warning: could not read overlay: {e}")
    return _fill_defaults(data, OVERLAY_DEFAULTS)


def write_overlay(data_dir, overlay: dict):
    if data_dir is None:
        return
    path = data_dir / OVERLAY_FILE
    tmp = path.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(overlay, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp.replace(path)


# ── Overlay application ────────────────────────────────────────────────────────
def chat_flags(cid: str, conv: dict) -> dict:
    f = OVERLAY["flags"]
    starred = f["starred"].get(cid, bool(conv.get("is_starred")))
    pinned = f["pinned"].get(cid, bool(conv.get("pinned_time")))
    archived = f["archived"].get(cid, bool(conv.get("is_archived")))
    return {"starred": starred, "pinned": pinned, "archived": archived}


def classify_gizmo(gid: str) -> str:
    if not gid:
        return ""
    return "project" if gid.startswith("g-p-") else "gpt"


def assemble_chat_index():
    trashed = set(OVERLAY["trash"]["conversations"])
    titles = OVERLAY["edits"]["titles"]
    conv_tags = OVERLAY["tags"]["conv_tags"]
    index = []
    for cid in CHAT_SEQUENCE:
        if cid in trashed:
            continue
        conv = CHAT_DATA[cid]
        gid = conv.get("gizmo_id") or conv.get("conversation_template_id") or ""
        flags = chat_flags(cid, conv)
        index.append({
            "id": cid,
            "title": titles.get(cid) or conv.get("title") or "Untitled",
            "create_time": conv.get("create_time"),
            "update_time": conv.get("update_time"),
            "model": conv.get("default_model_slug") or "",
            "preview": CHAT_SNIPPETS.get(cid, ""),
            "gizmo": gid,
            "gizmo_kind": classify_gizmo(gid),
            "starred": flags["starred"],
            "pinned": flags["pinned"],
            "archived": flags["archived"],
            "tags": conv_tags.get(cid, []),
        })
    return index


def _detach_node(mapping: dict, node_id: str):
    """Remove a node from a (copied) mapping, reconnecting children to its parent."""
    node = mapping.get(node_id)
    if not node:
        return
    parent_id = node.get("parent")
    children = node.get("children") or []
    if parent_id and parent_id in mapping:
        pch = [c for c in (mapping[parent_id].get("children") or []) if c != node_id]
        pch.extend(children)
        mapping[parent_id] = {**mapping[parent_id], "children": pch}
    for ch in children:
        if ch in mapping:
            mapping[ch] = {**mapping[ch], "parent": parent_id}
    del mapping[node_id]


def merged_chat(cid: str):
    """Return a copy of the conversation with overlay edits/trash applied."""
    conv = CHAT_DATA.get(cid)
    if not conv:
        return None
    out = dict(conv)
    out["title"] = OVERLAY["edits"]["titles"].get(cid) or conv.get("title") or "Untitled"
    mapping = dict(conv.get("mapping") or {})

    # Apply message-text edits (replace node with an edited copy)
    msg_edits = OVERLAY["edits"]["messages"].get(cid, {})
    for node_id, text in msg_edits.items():
        node = mapping.get(node_id)
        if node and node.get("message"):
            new_msg = {**node["message"], "content": {"content_type": "text", "parts": [text]}}
            mapping[node_id] = {**node, "message": new_msg, "_edited": True}

    # Splice out trashed message nodes (reparenting so the chain stays intact)
    trashed_nodes = OVERLAY["trash"]["messages"].get(cid, [])
    current = conv.get("current_node")
    for node_id in trashed_nodes:
        if current == node_id:
            n = mapping.get(node_id)
            current = n.get("parent") if n else current
        _detach_node(mapping, node_id)

    out["mapping"] = mapping
    out["current_node"] = current
    out["flags"] = chat_flags(cid, conv)
    return out


def gather_projects():
    trashed = set(OVERLAY["trash"]["conversations"])
    names = OVERLAY["projects"]["names"]
    titles_edit = OVERLAY["edits"]["titles"]
    groups = {}
    for cid in CHAT_SEQUENCE:
        if cid in trashed:
            continue
        conv = CHAT_DATA[cid]
        gid = conv.get("gizmo_id") or conv.get("conversation_template_id") or ""
        if not gid:
            continue
        g = groups.setdefault(gid, {"id": gid, "kind": classify_gizmo(gid), "count": 0,
                                    "last": 0, "_titles": []})
        g["count"] += 1
        ct = conv.get("create_time") or 0
        if ct > g["last"]:
            g["last"] = ct
        title = titles_edit.get(cid) or conv.get("title") or ""
        if title:
            g["_titles"].append((ct, title))
    out = []
    for gid, g in groups.items():
        g["name"] = names.get(gid, "")
        # Derive a display hint from the most-recent conversation title when no manual name set
        raw_titles = g.pop("_titles", [])
        if not g["name"] and raw_titles:
            raw_titles.sort(key=lambda x: x[0], reverse=True)
            g["hint"] = raw_titles[0][1]
        else:
            g["hint"] = ""
        out.append(g)
    out.sort(key=lambda x: (x["kind"] != "project", -x["count"]))
    return out


def gather_tags():
    defined = OVERLAY["tags"]["defined"]
    conv_tags = OVERLAY["tags"]["conv_tags"]
    trashed = set(OVERLAY["trash"]["conversations"])
    counts = {}
    for cid, tids in conv_tags.items():
        if cid in trashed:
            continue
        for tid in tids:
            counts[tid] = counts.get(tid, 0) + 1
    out = []
    for tid, t in defined.items():
        out.append({"id": tid, "name": t["name"], "color": t.get("color", "#888888"),
                    "count": counts.get(tid, 0)})
    out.sort(key=lambda x: x["name"].lower())
    return out


def visible_audio():
    trashed = set(OVERLAY["trash"]["audio"])
    titles = OVERLAY["edits"]["titles"]
    out = []
    for a in AUDIO_LIST:
        if a["path"] in trashed:
            continue
        m = re.match(r"(file[-_][A-Za-z0-9]+)", a["name"])
        fid = m.group(1) if m else ""
        meta = AUD_META.get(fid, {})
        cid = meta.get("cid") or a["path"].split("/")[0]
        title = titles.get(cid) or meta.get("title") or ""
        out.append({
            "id": a["id"], "name": a["name"], "path": a["path"],
            "conv_id": cid if cid in CHAT_DATA else "",
            "conv_title": title,
            "role": meta.get("role") or "",
            "text": (meta.get("text") or "")[:200],
        })
    return out


def visible_images():
    trashed = set(OVERLAY["trash"]["images"])
    return [img for img in IMAGE_LIST if img["path"] not in trashed]


def trash_contents():
    titles = OVERLAY["edits"]["titles"]
    convs = []
    for cid in OVERLAY["trash"]["conversations"]:
        conv = CHAT_DATA.get(cid)
        if conv:
            convs.append({"id": cid, "title": titles.get(cid) or conv.get("title") or "Untitled",
                          "create_time": conv.get("create_time")})
    msgs = []
    for cid, nodes in OVERLAY["trash"]["messages"].items():
        conv = CHAT_DATA.get(cid)
        ctitle = (titles.get(cid) or (conv.get("title") if conv else "") or "Untitled")
        for nid in nodes:
            msgs.append({"conv_id": cid, "node_id": nid, "conv_title": ctitle})
    img_by_path = {i["path"]: i for i in IMAGE_LIST}
    imgs = [{"path": p, "id": img_by_path.get(p, {}).get("id"),
             "name": p.split("/")[-1]} for p in OVERLAY["trash"]["images"]]
    aud_by_path = {a["path"]: a for a in AUDIO_LIST}
    auds = [{"path": p, "id": aud_by_path.get(p, {}).get("id"),
             "name": p.split("/")[-1]} for p in OVERLAY["trash"]["audio"]]
    total = len(convs) + len(msgs) + len(imgs) + len(auds)
    return {"conversations": convs, "messages": msgs, "images": imgs,
            "audio": auds, "total": total}


def compute_metrics():
    total_msgs = 0
    models, years = {}, {}
    for item in CHAT_INDEX:
        m = item.get("model") or "unknown"
        models[m] = models.get(m, 0) + 1
        if item.get("create_time"):
            y = str(time.gmtime(item["create_time"]).tm_year)
            years[y] = years.get(y, 0) + 1
    visible = {it["id"] for it in CHAT_INDEX}
    for cid in visible:
        for node in (CHAT_DATA[cid].get("mapping") or {}).values():
            msg = node.get("message")
            if msg and msg.get("author", {}).get("role") not in (None, "system"):
                total_msgs += 1
    return {
        "conversations": len(CHAT_INDEX),
        "messages": total_msgs,
        "images": len(visible_images()),
        "audio": len(visible_audio()),
        "projects": len(gather_projects()),
        "models": dict(sorted(models.items())),
        "years": dict(sorted(years.items(), reverse=True)),
        "prefs": OVERLAY.get("prefs", {}),
    }


def refresh_views():
    """Recompute cached views after an overlay change."""
    global CHAT_INDEX, METRICS
    CHAT_INDEX = assemble_chat_index()
    METRICS = compute_metrics()


def boot_from_folder(data_dir: Path):
    global DATA_DIR, CHAT_SEQUENCE, CHAT_DATA, CHAT_SNIPPETS, IMAGE_LIST, AUDIO_LIST
    global IMG_PATH_MAP, AUD_PATH_MAP, IMG_PTR_MAP, AUD_PTR_MAP, AUD_META
    global OVERLAY, CHAT_INDEX, METRICS, READY
    DATA_DIR = data_dir
    CHAT_SEQUENCE, CHAT_DATA, CHAT_SNIPPETS = read_all_conversations(DATA_DIR)
    IMAGE_LIST, AUDIO_LIST = walk_media_files(DATA_DIR)
    IMG_PATH_MAP = {img["id"]: DATA_DIR / img["path"] for img in IMAGE_LIST}
    AUD_PATH_MAP = {a["id"]: DATA_DIR / a["path"] for a in AUDIO_LIST}
    IMG_PTR_MAP = map_img_pointers(DATA_DIR, IMAGE_LIST)
    AUD_PTR_MAP = map_aud_pointers(DATA_DIR, AUDIO_LIST)
    AUD_META = collect_audio_meta(CHAT_DATA)
    OVERLAY = read_overlay(DATA_DIR)
    CHAT_INDEX = assemble_chat_index()
    METRICS = compute_metrics()
    READY = True
    print(f"✅ Overlay: {DATA_DIR / OVERLAY_FILE}")


def boot_from_upload(all_convs: list):
    """Bootstrap from conversation JSON sent by the browser (no filesystem path — images/audio unavailable)."""
    global DATA_DIR, CHAT_SEQUENCE, CHAT_DATA, CHAT_SNIPPETS, IMAGE_LIST, AUDIO_LIST
    global IMG_PATH_MAP, AUD_PATH_MAP, IMG_PTR_MAP, AUD_PTR_MAP, AUD_META
    global OVERLAY, CHAT_INDEX, METRICS, READY
    order, lookup, snippets = [], {}, {}
    for c in all_convs:
        cid = c.get("id") or c.get("conversation_id") or ""
        if not cid or cid in lookup:
            continue
        lookup[cid] = c
        snippets[cid] = peek_user_message(c)
        order.append(cid)
    order.sort(key=lambda cid: lookup[cid].get("create_time") or 0, reverse=True)
    DATA_DIR = None
    CHAT_SEQUENCE, CHAT_DATA, CHAT_SNIPPETS = order, lookup, snippets
    IMAGE_LIST, AUDIO_LIST = [], []
    IMG_PATH_MAP, AUD_PATH_MAP = {}, {}
    IMG_PTR_MAP, AUD_PTR_MAP, AUD_META = {}, {}, {}
    OVERLAY = _fill_defaults({}, OVERLAY_DEFAULTS)
    CHAT_INDEX = assemble_chat_index()
    METRICS = compute_metrics()
    READY = True
    print(f"✅ Loaded {len(CHAT_SEQUENCE)} conversations from browser upload (no media)")


# ── Mutations (all write to the overlay; export stays pristine) ─────────────────
def _img_path(img_id):
    img = next((i for i in IMAGE_LIST if i["id"] == img_id), None)
    return img["path"] if img else None


def _aud_path(aud_id):
    a = next((x for x in AUDIO_LIST if x["id"] == aud_id), None)
    return a["path"] if a else None


def apply_change(action: str, body: dict) -> dict:
    t, e, fl = OVERLAY["trash"], OVERLAY["edits"], OVERLAY["flags"]

    if action == "trash":
        kind, _id = body.get("kind"), body.get("id")
        if kind == "conversation":
            if _id not in t["conversations"]:
                t["conversations"].append(_id)
        elif kind == "message":
            cid, node = body.get("cid"), body.get("node")
            t["messages"].setdefault(cid, [])
            if node not in t["messages"][cid]:
                t["messages"][cid].append(node)
        elif kind == "image":
            p = _img_path(_id)
            if p and p not in t["images"]:
                t["images"].append(p)
        elif kind == "audio":
            p = _aud_path(_id)
            if p and p not in t["audio"]:
                t["audio"].append(p)
        else:
            return {"ok": False, "error": "bad kind"}

    elif action == "restore":
        kind = body.get("kind")
        if kind == "conversation":
            _list_remove(t["conversations"], body.get("id"))
        elif kind == "message":
            cid, node = body.get("cid"), body.get("node")
            if cid in t["messages"]:
                _list_remove(t["messages"][cid], node)
                if not t["messages"][cid]:
                    del t["messages"][cid]
        elif kind == "image":
            _list_remove(t["images"], body.get("path"))
        elif kind == "audio":
            _list_remove(t["audio"], body.get("path"))
        else:
            return {"ok": False, "error": "bad kind"}

    elif action == "empty_trash":
        t["conversations"], t["messages"], t["images"], t["audio"] = [], {}, [], []

    elif action == "edit_title":
        cid, title = body.get("id"), (body.get("title") or "").strip()
        if title:
            e["titles"][cid] = title
        else:
            e["titles"].pop(cid, None)

    elif action == "edit_message":
        cid, node, text = body.get("cid"), body.get("node"), body.get("text")
        e["messages"].setdefault(cid, {})
        if text is None or text == "":
            e["messages"][cid].pop(node, None)
            if not e["messages"][cid]:
                del e["messages"][cid]
        else:
            e["messages"][cid][node] = text

    elif action == "flag":
        cid, flag, value = body.get("id"), body.get("flag"), bool(body.get("value"))
        if flag not in ("starred", "pinned", "archived"):
            return {"ok": False, "error": "bad flag"}
        fl[flag][cid] = value

    elif action == "project_name":
        gid, name = body.get("id"), (body.get("name") or "").strip()
        if name:
            OVERLAY["projects"]["names"][gid] = name
        else:
            OVERLAY["projects"]["names"].pop(gid, None)

    elif action == "tag_define":
        tid = body.get("id") or secrets.token_hex(3)
        name = (body.get("name") or "").strip()
        color = (body.get("color") or "#888888").strip()
        if not name:
            return {"ok": False, "error": "name required"}
        OVERLAY["tags"]["defined"][tid] = {"name": name, "color": color}

    elif action == "tag_update":
        tid = body.get("id") or ""
        if tid not in OVERLAY["tags"]["defined"]:
            return {"ok": False, "error": "tag not found"}
        name = (body.get("name") or "").strip()
        color = (body.get("color") or "").strip()
        if name:
            OVERLAY["tags"]["defined"][tid]["name"] = name
        if color:
            OVERLAY["tags"]["defined"][tid]["color"] = color

    elif action == "tag_delete":
        tid = body.get("id") or ""
        OVERLAY["tags"]["defined"].pop(tid, None)
        for cid in list(OVERLAY["tags"]["conv_tags"]):
            lst = [t for t in OVERLAY["tags"]["conv_tags"][cid] if t != tid]
            if lst:
                OVERLAY["tags"]["conv_tags"][cid] = lst
            else:
                del OVERLAY["tags"]["conv_tags"][cid]

    elif action == "tag_assign":
        cid = body.get("cid") or ""
        tid = body.get("tag_id") or ""
        value = bool(body.get("value"))
        ct = OVERLAY["tags"]["conv_tags"]
        if value:
            ct.setdefault(cid, [])
            if tid not in ct[cid]:
                ct[cid].append(tid)
        else:
            if cid in ct:
                ct[cid] = [t for t in ct[cid] if t != tid]
                if not ct[cid]:
                    del ct[cid]

    elif action == "tag_assign_many":
        tid = body.get("tag_id") or ""
        cids = body.get("cids") or []
        value = bool(body.get("value"))
        ct = OVERLAY["tags"]["conv_tags"]
        for cid in cids:
            if not cid:
                continue
            if value:
                ct.setdefault(cid, [])
                if tid not in ct[cid]:
                    ct[cid].append(tid)
            else:
                if cid in ct:
                    ct[cid] = [t for t in ct[cid] if t != tid]
                    if not ct[cid]:
                        del ct[cid]

    else:
        return {"ok": False, "error": "unknown action"}

    write_overlay(DATA_DIR, OVERLAY)
    refresh_views()
    return {"ok": True}


def _list_remove(lst, val):
    if val in lst:
        lst.remove(val)


# ── Load everything once ───────────────────────────────────────────────────────
READY = False
DATA_DIR = None
CHAT_SEQUENCE, CHAT_DATA, CHAT_SNIPPETS = [], {}, {}
IMAGE_LIST, AUDIO_LIST = [], []
IMG_PATH_MAP, AUD_PATH_MAP = {}, {}
IMG_PTR_MAP, AUD_PTR_MAP, AUD_META = {}, {}, {}
OVERLAY = _fill_defaults({}, OVERLAY_DEFAULTS)
CHAT_INDEX, METRICS = [], {}

_startup_dir = locate_data_dir()
if _startup_dir:
    print(f"📂 Export folder: {_startup_dir}")
    boot_from_folder(_startup_dir)
else:
    print("ℹ️  No export folder found — open the browser and drop your ChatGPT export folder.")


# ── HTTP server ────────────────────────────────────────────────────────────────
class RequestHandler(BaseHTTPRequestHandler):

    def log_message(self, fmt, *args):
        pass

    def emit_json(self, data, code=200):
        body = json.dumps(data, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        self.wfile.write(body)

    def parse_body(self):
        length = int(self.headers.get("Content-Length", 0))
        return json.loads(self.rfile.read(length)) if length else {}

    def serve_file(self, path, base, cache="max-age=3600"):
        try:
            resolved = Path(path).resolve()
            resolved.relative_to(Path(base).resolve())
        except (ValueError, OSError, TypeError):
            return self.send_error(403)
        if not resolved.exists() or not resolved.is_file():
            return self.send_error(404)
        mime, _ = mimetypes.guess_type(str(resolved))
        data = resolved.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", mime or "application/octet-stream")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Cache-Control", cache)
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        p = urlparse(self.path).path
        if p == "/api/status":
            return self.emit_json({"ready": READY,
                                   "export_dir": str(DATA_DIR) if DATA_DIR else None})
        if p == "/api/sidecar/export":
            return self.emit_json(OVERLAY)
        if p == "/api/conversations":
            return self.emit_json(CHAT_INDEX)
        if p == "/api/images":
            return self.emit_json(visible_images())
        if p == "/api/audio":
            return self.emit_json(visible_audio())
        if p == "/api/projects":
            return self.emit_json(gather_projects())
        if p == "/api/tags":
            return self.emit_json(gather_tags())
        if p == "/api/stats":
            return self.emit_json(METRICS)
        if p == "/api/trash":
            return self.emit_json(trash_contents())
        if p.startswith("/api/conversation/"):
            cid = unquote(p[len("/api/conversation/"):])
            conv = merged_chat(cid)
            return self.emit_json(conv) if conv else self.send_error(404)
        if p.startswith("/img/"):
            try:
                path = IMG_PATH_MAP.get(int(p[len("/img/"):]))
            except ValueError:
                return self.send_error(400)
            return self.serve_file(path, DATA_DIR) if path else self.send_error(404)
        if p.startswith("/img-by-id/"):
            fid = re.sub(r"^(sediment|file-service)://", "", unquote(p[len("/img-by-id/"):]))
            path = IMG_PATH_MAP.get(IMG_PTR_MAP.get(fid))
            return self.serve_file(path, DATA_DIR) if path else self.send_error(404)
        if p.startswith("/audio/"):
            try:
                path = AUD_PATH_MAP.get(int(p[len("/audio/"):]))
            except ValueError:
                return self.send_error(400)
            return self.serve_file(path, DATA_DIR) if path else self.send_error(404)
        if p.startswith("/audio-by-id/"):
            fid = re.sub(r"^(sediment|file-service)://", "", unquote(p[len("/audio-by-id/"):]))
            path = AUD_PATH_MAP.get(AUD_PTR_MAP.get(fid))
            return self.serve_file(path, DATA_DIR) if path else self.send_error(404)
        # Static web assets
        if p in ("/", "/index.html"):
            return self.serve_file(STATIC_DIR / "index.html", STATIC_DIR, cache="no-cache")
        return self.serve_file(STATIC_DIR / p.lstrip("/"), STATIC_DIR, cache="no-cache")

    def do_POST(self):
        p = urlparse(self.path).path

        if p == "/api/setup":
            try:
                body = self.parse_body()
                convs = body.get("conversations") or []
                if not isinstance(convs, list):
                    return self.emit_json({"ok": False, "error": "conversations must be a list"})
                boot_from_upload(convs)
                return self.emit_json({"ok": True, "count": len(CHAT_SEQUENCE)})
            except Exception as e:
                return self.emit_json({"ok": False, "error": str(e)}, code=500)

        if p == "/api/sidecar/import":
            try:
                data = self.parse_body()
                if not isinstance(data, dict) or "tags" not in data:
                    return self.emit_json({"ok": False, "error": "not a valid sidecar file"})
                global OVERLAY
                OVERLAY = _fill_defaults(data, OVERLAY_DEFAULTS)
                write_overlay(DATA_DIR, OVERLAY)
                refresh_views()
                return self.emit_json({"ok": True})
            except Exception as e:
                return self.emit_json({"ok": False, "error": str(e)}, code=500)

        if p == "/api/prefs":
            try:
                data = self.parse_body()
                if not isinstance(data, dict):
                    return self.emit_json({"ok": False, "error": "expected object"})
                OVERLAY.setdefault("prefs", {}).update(
                    {k: v for k, v in data.items() if isinstance(k, str)}
                )
                write_overlay(DATA_DIR, OVERLAY)
                return self.emit_json({"ok": True})
            except Exception as e:
                return self.emit_json({"ok": False, "error": str(e)}, code=500)

        actions = {
            "/api/trash": "trash",
            "/api/restore": "restore",
            "/api/trash/empty": "empty_trash",
            "/api/edit/title": "edit_title",
            "/api/edit/message": "edit_message",
            "/api/flag": "flag",
            "/api/project/name": "project_name",
            "/api/tag/define": "tag_define",
            "/api/tag/update": "tag_update",
            "/api/tag/delete": "tag_delete",
            "/api/tag/assign": "tag_assign",
            "/api/tag/assign_many": "tag_assign_many",
        }
        if p not in actions:
            return self.send_error(404)
        try:
            return self.emit_json(apply_change(actions[p], self.parse_body()))
        except Exception as e:
            return self.emit_json({"ok": False, "error": str(e)}, code=500)


def next_free_port(start=8765) -> int:
    for port in range(start, start + 20):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            if s.connect_ex(("localhost", port)) != 0:
                return port
    return start


def main():
    if not (STATIC_DIR / "index.html").exists():
        print(f"Error: web/ assets not found next to {Path(__file__).name}.")
        sys.exit(1)
    port = next_free_port()
    url = f"http://localhost:{port}"
    server = HTTPServer(("localhost", port), RequestHandler)
    print(f"\n🤿 PromptDiver → {url}")
    if READY:
        print(f"   {METRICS['conversations']:,} conversations · {METRICS['images']:,} images · "
              f"{METRICS['audio']:,} audio · {METRICS['projects']} projects")
        print("   Edits saved to .promptdiver.json (your export is never modified).")
    else:
        print("   No export loaded — drop your ChatGPT export folder in the browser to begin.")
    print("   Press Ctrl+C to stop.\n")
    threading.Thread(target=lambda: (time.sleep(0.6), webbrowser.open(url)),
                     daemon=True).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n👋 Stopped.")
        server.server_close()


if __name__ == "__main__":
    main()
