#!/usr/bin/env python3
"""Browse the current Pi session JSONL (read-only).

A self-contained, stdlib-only companion to pi-blackhole's checkpointed
compaction. It gives an agent a concise linear outline of its own session and
a recall-compatible surface for opening refs, checkpoint records, and searching
history without reading raw JSONL lines into context.

Session targeting:
  - defaults to $PI_SESSION_FILE (the current session)
  - --session PATH is for explicit user requests only; do not browse other
    sessions on your own

Commands:
  session_recall.py outline [options]
  session_recall.py [#N] [#N-M] [#N:text] [#N:path] [mN] [12hex] [query] [source:file] [page:N]
  session_recall.py recall [same recall grammar]

The recall grammar is the same leading-ref grammar used by the pi-blackhole
recall tool:
  #10                  open message entry #10
  #10-15               open a range of message entries
  #10:text             open the full/preview text body of #10
  #10:src/foo.ts       drill into tool-call file content from #10
  #10:src/foo.ts:full  full drill-down body
  m12                  open a sticky observational-memory alias
  5e3b43028172         open a checkpoint record id (or legacy OM record id)
  #10 settlement       search inside entries #10 (and open #10)
  settlement           search session history
  settlement source:file page:2

`#N` is the session-global index of type:"message" entries only (same namespace
as compaction summaries and checkpoint anchors).
"""

from __future__ import annotations

import fnmatch
import glob
import json
import math
import os
import re
import sys
from collections import Counter
from dataclasses import dataclass, field
from typing import Any, Dict, Iterable, List, Optional, Sequence, Set, Tuple

# ── Constants ──────────────────────────────────────────────────────────────

SEARCH_PAGE_SIZE = 5
REF_PAGE_SIZE = 10
DEFAULT_RECENT = 25
DEFAULT_MAX_CHARS = 48000
REF_SINGLE_ENTRY_BUDGET = 10_000
REF_MULTI_ENTRY_BUDGET = 25_000
TOOL_ARGS_BUDGET = 10_240
DRILLDOWN_PAGE_LINES = 30
MAX_FULL_BYTES = 50 * 1024
SNIPPET_LINE_MAX = 1000
REGEX_TERM_HINT = re.compile(r"[|*+?{}()\[\]\\^$]")
RECALL_TOOL_NAME = "recall"

STOPWORDS = {
    "the", "a", "an", "is", "are", "was", "were", "be", "been", "being",
    "have", "has", "had", "do", "does", "did", "will", "would", "could",
    "should", "may", "might", "can", "shall", "of", "in", "to", "for",
    "with", "on", "at", "from", "by", "as", "into", "through", "during",
    "before", "after", "above", "below", "between", "out", "off", "over",
    "under", "again", "further", "then", "once", "here", "there", "when",
    "where", "why", "how", "all", "both", "each", "few", "more", "most",
    "other", "some", "such", "no", "nor", "not", "only", "own", "same",
    "so", "than", "too", "very", "just", "about", "it", "its", "that",
    "this", "what", "which", "who", "whom", "these", "those",
}

BLOCK_PRIORITY = {"user": 4, "assistant": 3, "thinking": 2, "tool_result": 1}


# ── Small text helpers ─────────────────────────────────────────────────────

def clip(text: str, limit: int) -> str:
    text = text or ""
    if limit <= 0 or len(text) <= limit:
        return text
    if limit <= 1:
        return "…"
    return text[: limit - 1].rstrip() + "…"


def plural(count: int, singular: str, plural_form: Optional[str] = None) -> str:
    if plural_form is None:
        plural_form = singular + "s"
    return f"{count} {singular if count == 1 else plural_form}"


def format_anchor_indices(indices: Iterable[int]) -> str:
    values = sorted(set(indices))
    if not values:
        return ""
    runs: List[Tuple[int, int]] = []
    for value in values:
        if runs and value == runs[-1][1] + 1:
            runs[-1] = (runs[-1][0], value)
        else:
            runs.append((value, value))
    parts: List[str] = []
    for start, end in runs:
        if start == end:
            parts.append(f"#{start}")
        elif end == start + 1:
            parts.append(f"#{start},#{end}")
        else:
            parts.append(f"#{start}-{end}")
    return ",".join(parts)


def path_matches(path: str, pattern: str) -> bool:
    norm_path = path.replace("\\", "/")
    norm_pattern = pattern.replace("\\", "/")
    if norm_path == norm_pattern:
        return True
    if norm_pattern in norm_path:
        return True
    return fnmatch.fnmatch(norm_path, f"*{norm_pattern}*")


def text_of_content(content: Any) -> str:
    if content is None:
        return ""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts: List[str] = []
        for block in content:
            if isinstance(block, str):
                parts.append(block)
            elif isinstance(block, dict):
                if block.get("type") == "text" and isinstance(block.get("text"), str):
                    parts.append(block["text"])
        return "\n".join(parts)
    return str(content)


def content_full_text(content: Any) -> str:
    """Full human-visible message body, including thinking and tool-call args."""
    if content is None:
        return ""
    if isinstance(content, str):
        return content
    if not isinstance(content, list):
        return str(content)
    parts: List[str] = []
    for block in content:
        if isinstance(block, str):
            parts.append(block)
        elif isinstance(block, dict):
            kind = block.get("type")
            if kind == "text" and isinstance(block.get("text"), str):
                parts.append(block["text"])
            elif kind == "thinking":
                if block.get("redacted") is True:
                    continue
                val = block.get("thinking")
                if isinstance(val, str) and val.strip():
                    parts.append(f"[thinking]\n{val}")
            elif kind == "toolCall":
                name = str(block.get("name", ""))
                args = block.get("arguments")
                if isinstance(args, str):
                    try:
                        args = json.loads(args)
                    except Exception:
                        pass
                parts.append(f"[toolCall] {name}({json.dumps(args, ensure_ascii=False) if not isinstance(args, str) else args})")
            elif kind == "toolResult":
                parts.append(text_of_content(block.get("content")))
    return "\n".join(parts)


def clip_lines(text: str, max_chars: int = SNIPPET_LINE_MAX, match_re: Optional[re.Pattern] = None) -> str:
    if len(text) <= max_chars:
        return text
    if match_re is not None:
        m = match_re.search(text)
        if m:
            radius = max(0, (max_chars - len(m.group(0))) // 2)
            start = max(0, m.start() - radius)
            end = min(len(text), m.end() + radius)
            prefix = "… " if start > 0 else ""
            return f"{prefix}{text[start:end]} … [truncated]"
    return text[:max_chars] + " … [truncated]"


# ── Session model ──────────────────────────────────────────────────────────

@dataclass
class Entry:
    raw: Dict[str, Any]
    line_no: int
    message_index: Optional[int] = None  # global #N for message entries

    @property
    def type(self) -> str:
        return str(self.raw.get("type", ""))

    @property
    def id(self) -> str:
        val = self.raw.get("id")
        return val if isinstance(val, str) else ""

    @property
    def parent_id(self) -> Optional[str]:
        val = self.raw.get("parentId")
        return val if isinstance(val, str) else None

    @property
    def timestamp(self) -> str:
        val = self.raw.get("timestamp")
        return val if isinstance(val, str) else ""

    @property
    def custom_type(self) -> str:
        val = self.raw.get("customType")
        return val if isinstance(val, str) else ""

    @property
    def message(self) -> Optional[Dict[str, Any]]:
        msg = self.raw.get("message")
        return msg if isinstance(msg, dict) else None


class Session:
    def __init__(self, path: str):
        self.path = os.path.abspath(path)
        self.entries: List[Entry] = []
        self._load()

    def _load(self) -> None:
        message_index = 0
        with open(self.path, "r", encoding="utf-8", errors="ignore") as fh:
            for line_no, line in enumerate(fh, 1):
                line = line.strip()
                if not line:
                    continue
                try:
                    raw = json.loads(line)
                except Exception:
                    continue
                if not isinstance(raw, dict):
                    continue
                entry = Entry(raw=raw, line_no=line_no)
                if entry.type == "message" and raw.get("message") is not None:
                    entry.message_index = message_index
                    message_index += 1
                self.entries.append(entry)

        self.by_id: Dict[str, Entry] = {}
        self.ambiguous_ids: Set[str] = set()
        for entry in self.entries:
            if not entry.id:
                continue
            if entry.id in self.by_id or entry.id in self.ambiguous_ids:
                self.by_id.pop(entry.id, None)
                self.ambiguous_ids.add(entry.id)
            else:
                self.by_id[entry.id] = entry

        self.lineage_ids: Set[str] = set()
        self.lineage_entries_all: List[Entry] = []
        self._build_lineage()

        self.message_by_index: Dict[int, Entry] = {}
        self.index_by_entry_id: Dict[str, int] = {}
        self.index_by_id_ambiguous: Set[str] = set()
        for entry in self.entries:
            if entry.message_index is None:
                continue
            if entry.id:
                if entry.id in self.index_by_entry_id or entry.id in self.index_by_id_ambiguous:
                    self.index_by_entry_id.pop(entry.id, None)
                    self.index_by_id_ambiguous.add(entry.id)
                else:
                    self.index_by_entry_id[entry.id] = entry.message_index

        # Active-lineage message entries, in file order (same as #N order).
        self.lineage_message_entries: List[Entry] = []
        for entry in self.entries:
            if entry.message_index is None:
                continue
            if not self.lineage_ids or entry.id in self.lineage_ids or not entry.id:
                self.message_by_index[entry.message_index] = entry
                self.lineage_message_entries.append(entry)

    def _build_lineage(self) -> None:
        # Follow parentId from the last identifiable entry back to the root.
        last: Optional[Entry] = None
        for entry in reversed(self.entries):
            if entry.id:
                last = entry
                break
        if last is None:
            return
        chain: List[Entry] = []
        seen: Set[str] = set()
        cur: Optional[Entry] = last
        while cur is not None and cur.id and cur.id not in seen:
            seen.add(cur.id)
            chain.append(cur)
            pid = cur.parent_id
            if not pid:
                break
            cur = self.by_id.get(pid)
        if chain:
            self.lineage_entries_all = list(reversed(chain))
            self.lineage_ids = {e.id for e in chain if e.id}

    def branch_entries(self) -> List[Entry]:
        if self.lineage_entries_all:
            return self.lineage_entries_all
        return self.entries

    def session_header(self) -> Dict[str, Any]:
        info: Dict[str, Any] = {}
        for entry in self.entries:
            if entry.type == "session":
                info = entry.raw
                break
        return info

    def live_message_indices(self) -> Optional[Set[int]]:
        """Approximate Pi's live context projection.

        Uses the newest compaction on the active lineage: entries from its
        firstKeptEntryId to the current leaf are live, older entries are
        summarized away and recallable. Without a compaction every active
        message is live.
        """
        branch = self.branch_entries()
        last_comp_idx: Optional[int] = None
        for i, entry in enumerate(branch):
            if entry.type == "compaction":
                last_comp_idx = i
        if last_comp_idx is not None:
            comp = branch[last_comp_idx]
            first_kept = comp.raw.get("firstKeptEntryId")
            pos: Optional[int] = None
            if isinstance(first_kept, str):
                for i in range(last_comp_idx, -1, -1):
                    if branch[i].id == first_kept:
                        pos = i
                        break
            if pos is None:
                return set()
            live_ids = {e.id for e in branch[pos:] if e.id}
            return {
                e.message_index
                for e in self.lineage_message_entries
                if e.id in live_ids and e.message_index is not None
            }
        return {e.message_index for e in self.lineage_message_entries if e.message_index is not None}


# ── Message rendering ──────────────────────────────────────────────────────

def tool_args_dict(args: Any) -> Dict[str, Any]:
    if isinstance(args, dict):
        return args
    if isinstance(args, str):
        try:
            parsed = json.loads(args)
            if isinstance(parsed, dict):
                return parsed
        except Exception:
            pass
    return {}


def extract_path(args: Dict[str, Any]) -> Optional[str]:
    for key in ("path", "filePath", "file_path", "file"):
        val = args.get(key)
        if isinstance(val, str) and val:
            return val
    return None


def is_content_bearing(args: Dict[str, Any]) -> bool:
    if isinstance(args.get("content"), str):
        return True
    if isinstance(args.get("edits"), list):
        return True
    if isinstance(args.get("oldText"), str) or isinstance(args.get("newText"), str):
        return True
    return False


def extract_tool_call_text(args: Dict[str, Any]) -> str:
    text_parts: List[str] = []
    if isinstance(args.get("content"), str):
        text_parts.append(args["content"])
    if isinstance(args.get("edits"), list):
        for edit in args["edits"]:
            if isinstance(edit, dict):
                if isinstance(edit.get("oldText"), str):
                    text_parts.append(edit["oldText"])
                if isinstance(edit.get("newText"), str):
                    text_parts.append(edit["newText"])
    if not isinstance(args.get("edits"), list):
        if isinstance(args.get("oldText"), str):
            text_parts.append(args["oldText"])
        if isinstance(args.get("newText"), str):
            text_parts.append(args["newText"])
    return "\n".join(text_parts)


def summarize_tool_args(args: Any) -> str:
    d = tool_args_dict(args)
    if not d:
        if isinstance(args, str):
            return clip(args.replace("\n", " "), 120)
        return ""
    bits: List[str] = []
    for key in ("command", "path", "query", "pattern", "file", "url", "agent_id", "id"):
        if key in d and isinstance(d[key], str):
            bits.append(f"{key}={clip(d[key].replace(chr(10), ' '), 100)}")
    if not bits:
        for key, value in list(d.items())[:4]:
            if isinstance(value, (str, int, float, bool)):
                bits.append(f"{key}={clip(str(value).replace(chr(10), ' '), 60)}")
    return ", ".join(bits)


def tool_call_label(name: str, args: Any) -> str:
    summary = summarize_tool_args(args)
    return f"{name}({summary})" if summary else f"{name}()"


def tool_calls_of_msg(msg: Dict[str, Any]) -> List[Dict[str, Any]]:
    content = msg.get("content")
    if not isinstance(content, list):
        return []
    calls: List[Dict[str, Any]] = []
    for block in content:
        if isinstance(block, dict) and block.get("type") == "toolCall":
            calls.append(block)
    return calls


def render_message(msg: Dict[str, Any], index: int, full: bool = False) -> Tuple[str, str, List[str]]:
    role_raw = str(msg.get("role", ""))
    if role_raw == "user":
        body = content_full_text(msg.get("content")) if full else clip(text_of_content(msg.get("content")), 300)
        summary = clip(text_of_content(msg.get("content")), 300)
        return "user", (body if full else summary), []
    if role_raw == "toolResult":
        prefix = "ERROR " if msg.get("isError") else ""
        tool_name = str(msg.get("toolName", "tool"))
        text = text_of_content(msg.get("content"))
        body = text if full else clip(text, 200)
        return "tool_result", f"{prefix}[{tool_name}] {body}", []
    if role_raw == "bashExecution":
        cmd = str(msg.get("command", ""))
        out = str(msg.get("output", ""))
        body = f"$ {cmd}\n{out}"
        return "bash", body if full else clip(body, 300), []
    if role_raw == "system":
        text = text_of_content(msg.get("content"))
        return "system", text if full else clip(text, 300), []
    # assistant or other
    text = content_full_text(msg.get("content")) if full else ""
    if not full:
        content = msg.get("content")
        if isinstance(content, str):
            text = content
        elif isinstance(content, list):
            call_parts = [tool_call_label(str(b.get("name", "")), b.get("arguments")) for b in content if isinstance(b, dict) and b.get("type") == "toolCall"]
            text_parts: List[str] = []
            for b in content:
                if isinstance(b, dict) and b.get("type") == "text" and isinstance(b.get("text"), str):
                    text_parts.append(b["text"])
                elif isinstance(b, dict) and b.get("type") == "thinking":
                    if b.get("redacted") is not True and isinstance(b.get("thinking"), str):
                        text_parts.append(b["thinking"])
            joined_text = "\n".join(text_parts)
            tools_text = ", ".join(call_parts)
            text = f"{tools_text}\n{joined_text}" if tools_text else joined_text
        text = clip(text, 300)
    files = []
    for call in tool_calls_of_msg(msg):
        args = tool_args_dict(call.get("arguments"))
        if is_content_bearing(args):
            path = extract_path(args)
            if path:
                files.append(path)
    return "assistant", text, files


def message_blocks(msg: Dict[str, Any], source: Optional[str] = None) -> List[Dict[str, Any]]:
    """Searchable blocks mirroring the recall service's block extraction."""
    role = str(msg.get("role", ""))
    if role == "bashExecution":
        if source == "file":
            return []
        text = "\n".join(
            str(x) for x in (msg.get("command"), msg.get("output")) if isinstance(x, str) and x
        )
        return [{"kind": "tool_result", "text": text}] if text else []
    if source == "file":
        content = msg.get("content")
        if not isinstance(content, list):
            return []
        blocks: List[Dict[str, Any]] = []
        for part in content:
            if not isinstance(part, dict) or part.get("type") != "toolCall":
                continue
            name = str(part.get("name", ""))
            if name.lower() == RECALL_TOOL_NAME:
                continue
            args = tool_args_dict(part.get("arguments"))
            if not is_content_bearing(args):
                continue
            text = clip(extract_tool_call_text(args), TOOL_ARGS_BUDGET)
            path = extract_path(args)
            if text:
                block: Dict[str, Any] = {"kind": "assistant", "text": text, "toolCall": True}
                if path:
                    block["path"] = path
                blocks.append(block)
        return blocks
    if role == "toolResult":
        tool_name = str(msg.get("toolName", ""))
        if tool_name.lower() == RECALL_TOOL_NAME:
            return []
        text = text_of_content(msg.get("content"))
        return [{"kind": "tool_result", "text": text}] if text else []
    if role == "user":
        text = text_of_content(msg.get("content"))
        return [{"kind": "user", "text": text}] if text else []
    if role == "assistant":
        content = msg.get("content")
        if isinstance(content, str):
            return [{"kind": "assistant", "text": content}] if content else []
        if not isinstance(content, list):
            return []
        blocks = []
        for part in content:
            if not isinstance(part, dict):
                continue
            kind = part.get("type")
            if kind == "text":
                text = part.get("text")
                if isinstance(text, str) and text:
                    blocks.append({"kind": "assistant", "text": text})
            elif kind == "thinking":
                if part.get("redacted") is True:
                    continue
                text = part.get("thinking")
                if isinstance(text, str) and text:
                    blocks.append({"kind": "thinking", "text": text})
            elif kind == "toolCall":
                name = str(part.get("name", ""))
                if name.lower() == RECALL_TOOL_NAME:
                    continue
                args = tool_args_dict(part.get("arguments"))
                text = clip(extract_tool_call_text(args), TOOL_ARGS_BUDGET)
                if text:
                    block = {"kind": "assistant", "text": text, "toolCall": True}
                    if is_content_bearing(args):
                        path = extract_path(args)
                        if path:
                            block["path"] = path
                    blocks.append(block)
        return blocks
    return []


# ── Checkpoint / memory records ────────────────────────────────────────────

def anchor_for_entries(source_ids: Sequence[str], session: Session) -> str:
    indices: List[int] = []
    for sid in source_ids:
        if not isinstance(sid, str):
            continue
        idx = session.index_by_entry_id.get(sid)
        if idx is None:
            continue
        if session.lineage_ids and sid not in session.lineage_ids:
            continue
        indices.append(idx)
    return format_anchor_indices(indices)


def _list_lines(label: str, values: Any) -> List[str]:
    if not isinstance(values, list) or not values:
        return []
    return [f"{label}:"] + [f"- {v}" for v in values]


def _bullet_lines(label: str, values: Any) -> List[str]:
    if not isinstance(values, list) or not values:
        return []
    return [f"- {label}:"] + [f"  - {v}" for v in values]


def render_checkpoint_record(record: Dict[str, Any], session: Session) -> str:
    record_id = str(record.get("id", ""))
    source_ids = record.get("sourceEntryIds") or []
    anchor = anchor_for_entries(source_ids if isinstance(source_ids, list) else [], session)
    lines = [
        f"[Checkpoint Record {record_id}]",
        f"Checkpoint {record.get('sequence', '?')} ({record.get('source', '?')}), cycle {record.get('cycle', '?')}, created {record.get('createdAt', '?')}",
        f"Covers: {record.get('coversFromId', '?')}..{record.get('coversUpToId', '?')}" + (f" @ {anchor}" if anchor else ""),
        f"Source entries: {len(source_ids) if isinstance(source_ids, list) else 0}" + (f" @ {anchor}" if anchor else ""),
        "",
    ]

    state = record.get("state") if isinstance(record.get("state"), dict) else {}
    lines.append("[Session State]")
    lines.append(f"Checkpoint record: {record_id}")
    lines.append(
        "Handoff: Continue from Next actions; use the session-recall skill with the checkpoint record id for full persisted state/delta, or inspect code/git for details not repeated here."
    )
    lines.extend(_list_lines("Next actions", state.get("nextActions")))
    lines.extend(_list_lines("Blocked", state.get("blocked")))
    lines.extend(_list_lines("Constraints", state.get("constraints")))
    if isinstance(state.get("objective"), str) and state["objective"].strip():
        lines.append(f"Objective: {state['objective']}")
    if isinstance(state.get("currentState"), str) and state["currentState"].strip():
        lines.append(f"Current state: {state['currentState']}")
    lines.extend(_list_lines("In progress", state.get("inProgress")))
    lines.extend(_list_lines("Completed", state.get("completed")))
    if len(lines) == 6:
        lines.append("No state recorded yet.")

    delta = record.get("delta") if isinstance(record.get("delta"), dict) else {}
    lines.extend(["", "[Checkpoint Delta]"])
    body: List[str] = []
    narrative = record.get("narrative")
    if isinstance(narrative, str) and narrative.strip():
        body.append(f"- Narrative: {narrative.strip()}")
    body.extend(_bullet_lines("Decisions", delta.get("decisions")))
    body.extend(_bullet_lines("Rejected approaches", delta.get("rejectedApproaches")))
    body.extend(_bullet_lines("Failures and fixes", delta.get("failuresAndFixes")))
    events = delta.get("importantEvents") if isinstance(delta.get("importantEvents"), list) else []
    if isinstance(narrative, str) and narrative.strip():
        events = [e for e in events if str(e).strip() != narrative.strip()]
    body.extend(_bullet_lines("Important events", events))
    verification = delta.get("verification") if isinstance(delta.get("verification"), dict) else {}
    for key, label in (("testsPassed", "Tests passed"), ("testsFailed", "Tests failed"), ("testsNotRun", "Tests not run")):
        vals = verification.get(key)
        if isinstance(vals, list) and vals:
            body.append(f"- {label}: " + "; ".join(str(v) for v in vals))
    body.extend(_bullet_lines("Open questions", delta.get("openQuestions")))
    lines.extend(body if body else ["- (no delta recorded)"])
    return "\n".join(lines)


class MemoryIndex:
    """Read-only index for legacy observational-memory records and aliases."""

    def __init__(self, session: Session):
        self.session = session
        self.observations: Dict[str, Dict[str, Any]] = {}
        self.reflections: Dict[str, Dict[str, Any]] = {}
        self.dropped: Set[str] = set()
        self.aliases: Dict[str, str] = {}  # id -> mN
        self.alias_to_id: Dict[str, str] = {}
        self._build()

    @staticmethod
    def _memory_details(entry: Entry) -> Optional[Dict[str, Any]]:
        if entry.type != "compaction":
            return None
        details = entry.raw.get("details")
        if not isinstance(details, dict):
            return None
        if "observations" in details and "reflections" in details:
            return details
        nested = details.get("om.folded")
        if isinstance(nested, dict) and "observations" in nested and "reflections" in nested:
            return nested
        return None

    def _build(self) -> None:
        next_number = 1
        for entry in self.session.branch_entries():
            if entry.type == "custom":
                ct = entry.custom_type
                data = entry.raw.get("data")
                if not isinstance(data, dict):
                    data = {}
                if ct in ("om.observations.recorded", "om.observation", "om.observations.unanchored"):
                    for rec in data.get("observations", []) or data.get("records", []) or []:
                        if isinstance(rec, dict) and isinstance(rec.get("id"), str):
                            self.observations.setdefault(rec["id"].lower(), rec)
                elif ct == "om.reflections.recorded":
                    for rec in data.get("reflections", []) or []:
                        if isinstance(rec, dict) and isinstance(rec.get("id"), str):
                            self.reflections.setdefault(rec["id"].lower(), rec)
                elif ct == "om.observations.dropped":
                    for oid in data.get("observationIds", []) or []:
                        if isinstance(oid, str):
                            self.dropped.add(oid.lower())
            # Sticky aliases derive from immutable om.folded compaction details.
            details = self._memory_details(entry)
            if details:
                for rec in details.get("reflections", []) or []:
                    rid = rec.get("id") if isinstance(rec, dict) else None
                    if isinstance(rid, str) and rid.lower() not in self.aliases:
                        alias = f"m{next_number}"
                        next_number += 1
                        self.aliases[rid.lower()] = alias
                        self.alias_to_id[alias] = rid.lower()
                for rec in details.get("observations", []) or []:
                    oid = rec.get("id") if isinstance(rec, dict) else None
                    if isinstance(oid, str) and oid.lower() not in self.aliases:
                        alias = f"m{next_number}"
                        next_number += 1
                        self.aliases[oid.lower()] = alias
                        self.alias_to_id[alias] = oid.lower()

    def lookup(self, record_id: str) -> Optional[str]:
        rid = record_id.lower()
        if rid in self.reflections:
            rec = self.reflections[rid]
            alias = self.aliases.get(rid, rid)
            body = rec.get("content", "")
            return f"[{alias}] {body}"
        if rid in self.observations:
            rec = self.observations[rid]
            alias = self.aliases.get(rid, rid)
            marks = " [dropped]" if rid in self.dropped else ""
            content = rec.get("content", "")
            ts = rec.get("timestamp", "")
            rel = rec.get("relevance", "")
            return f"[{alias}]{marks} {ts} [{rel}] {content}"
        return None


# ── Ref grammar ────────────────────────────────────────────────────────────

def parse_drilldown(token: str) -> Optional[Dict[str, Any]]:
    m = re.match(r"^#(\d+):(.+)$", token, re.S)
    if not m:
        return None
    index = int(m.group(1))
    rest = m.group(2)
    full = False
    offset: Optional[int] = None
    limit: Optional[int] = None
    if rest.endswith(":full"):
        rest = rest[:-5]
        full = True
    else:
        # optional trailing :offset or :offset:limit
        m2 = re.match(r"^(.*):(\d+):(\d+)$", rest, re.S)
        if m2:
            rest, offset, limit = m2.group(1), int(m2.group(2)), int(m2.group(3))
        else:
            m3 = re.match(r"^(.*):(\d+)$", rest, re.S)
            if m3 and not m3.group(1).endswith("\\"):
                rest, offset = m3.group(1), int(m3.group(2))
    if not rest:
        return None
    return {
        "kind": "drilldown",
        "index": index,
        "pathPattern": rest,
        "full": full,
        "offset": offset,
        "limit": limit,
        "raw": token,
    }


def _is_sep(ch: str) -> bool:
    return ch in ",;" or ch.isspace()


def _is_end_or_sep(text: str, idx: int) -> bool:
    return idx >= len(text) or _is_sep(text[idx])


def _starts_complete_ref(text: str, start: int, end: int) -> bool:
    rest = text[start:end]
    if rest.startswith("#"):
        m = re.match(r"^#(\d+)(?:-#?(\d+))?", rest)
        if not m:
            return False
        return _is_end_or_sep(text, start + len(m.group(0))) or parse_drilldown(rest) is not None
    if rest.startswith("m"):
        m = re.match(r"^m[1-9]\d*", rest)
        return bool(m) and _is_end_or_sep(text, start + len(m.group(0)))
    m = re.match(r"^[a-fA-F0-9]{12}", rest)
    return bool(m) and _is_end_or_sep(text, start + len(m.group(0)))


def _drilldown_token_end(text: str, start: int) -> int:
    end = start
    while end < len(text) and not text[end].isspace():
        end += 1
    ch_idx = start
    while ch_idx < end:
        ch = text[ch_idx]
        if ch in ",;" and _starts_complete_ref(text, ch_idx + 1, end):
            if parse_drilldown(text[start:ch_idx]) is not None:
                return ch_idx
        ch_idx += 1
    return end


def _read_until_separator(text: str, start: int) -> int:
    end = start
    while end < len(text) and not _is_sep(text[end]):
        end += 1
    return end


def _read_token(text: str, start: int) -> Tuple[str, Any, int]:
    rest = text[start:]
    if rest.startswith("#"):
        end_drill = _drilldown_token_end(text, start)
        drill = parse_drilldown(text[start:end_drill])
        if drill:
            return "ref", drill, end_drill
        m = re.match(r"^#(\d+)(?:-#?(\d+))?", rest)
        if m:
            end = start + len(m.group(0))
            if not _is_end_or_sep(text, end):
                return "text", None, start
            first = int(m.group(1))
            second = int(m.group(2)) if m.group(2) is not None else None
            if second is None:
                return "ref", {"kind": "entry", "index": first, "raw": m.group(0)}, end
            return "ref", {
                "kind": "range",
                "start": min(first, second),
                "end": max(first, second),
                "raw": m.group(0),
            }, end
        raw = text[start:_read_until_separator(text, start)]
        return "invalid", raw, start + len(raw)
    if rest.startswith("m"):
        m = re.match(r"^m([1-9]\d*)", rest)
        if m:
            end = start + len(m.group(0))
            if not _is_end_or_sep(text, end):
                return "text", None, start
            return "ref", {"kind": "memory-alias", "alias": m.group(0), "number": int(m.group(1)), "raw": m.group(0)}, end
        if re.match(r"^m\d", rest):
            raw = text[start:_read_until_separator(text, start)]
            return "invalid", raw, start + len(raw)
        return "text", None, start
    m = re.match(r"^[a-fA-F0-9]{12}", rest)
    if m:
        end = start + 12
        if end < len(text) and re.match(r"[a-fA-F0-9]", text[end]):
            raw = text[start:_read_until_separator(text, start)]
            return "invalid", raw, start + len(raw)
        if not _is_end_or_sep(text, end):
            return "text", None, start
        return "ref", {"kind": "memory-hex", "id": m.group(0).lower(), "raw": m.group(0)}, end
    return "text", None, start


def _skip_separators(text: str, idx: int) -> int:
    while idx < len(text) and _is_sep(text[idx]):
        idx += 1
    return idx


def parse_leading_refs(text: str) -> Dict[str, Any]:
    refs: List[Dict[str, Any]] = []
    invalid: List[str] = []
    idx = 0
    while idx < len(text) and text[idx].isspace():
        idx += 1
    while idx < len(text):
        kind, val, end = _read_token(text, idx)
        if kind == "text":
            break
        if kind == "invalid":
            invalid.append(val)
        else:
            refs.append(val)
        idx = _skip_separators(text, end)
    return {"refs": refs, "query": text[idx:].strip(), "invalid": invalid}


def looks_like_ref_token(raw: str) -> bool:
    return raw.startswith("#") or bool(re.match(r"^m\d", raw, re.I)) or bool(re.match(r"^[a-f0-9]{12,}$", raw, re.I))


def parse_refs_input(text: str) -> Dict[str, Any]:
    refs: List[Dict[str, Any]] = []
    invalid: List[str] = []
    invalid_text: List[str] = []
    idx = 0
    while idx < len(text):
        idx = _skip_separators(text, idx)
        if idx >= len(text):
            break
        kind, val, end = _read_token(text, idx)
        if kind == "ref":
            refs.append(val)
            idx = _skip_separators(text, end)
            continue
        if kind == "invalid":
            invalid.append(val)
            if not looks_like_ref_token(val):
                invalid_text.append(val)
            idx = _skip_separators(text, end)
            continue
        raw = text[idx:_read_until_separator(text, idx)]
        if not raw:
            idx += 1
            continue
        invalid.append(raw)
        if not looks_like_ref_token(raw):
            invalid_text.append(raw)
        idx = _skip_separators(text, idx + len(raw))
    return {"refs": refs, "invalid": invalid, "invalidText": invalid_text}


def parse_modifiers(text: str) -> Dict[str, Any]:
    source = "all"
    page = 1
    error: Optional[str] = None
    parts: List[str] = []
    last = 0
    for m in re.finditer(r"\b(source|page):(\S*)", text, re.I):
        name = m.group(1).lower()
        value = m.group(2)
        parts.append(text[last:m.start()])
        parts.append(" ")
        last = m.end()
        if name == "source":
            norm = value.lower()
            if norm not in ("all", "file"):
                error = error or "source: accepts only all or file"
            else:
                source = norm
        else:
            if not re.match(r"^\d+$", value):
                error = error or "page: accepts only a whole number (1, 2, ...)"
            else:
                page = int(value)
    if error:
        return {"text": text.strip(), "source": "all", "page": 1, "error": error}
    parts.append(text[last:])
    stripped = re.sub(r"\s+", " ", "".join(parts)).strip()
    return {"text": stripped, "source": source, "page": page}


# ── Search ─────────────────────────────────────────────────────────────────

def compile_terms(terms: Sequence[str]) -> List[Tuple[str, re.Pattern]]:
    compiled: List[Tuple[str, re.Pattern]] = []
    for term in terms:
        if REGEX_TERM_HINT.search(term):
            try:
                pat = re.compile(term, re.I)
            except re.error:
                pat = re.compile(re.escape(term), re.I)
        else:
            pat = re.compile(re.escape(term), re.I)
        compiled.append((term, pat))
    return compiled


def query_terms(raw: str) -> List[str]:
    parts = [p for p in raw.split() if p]
    meaningful = [p for p in parts if p.lower() not in STOPWORDS and len(p) > 1]
    return meaningful if meaningful else parts


def term_identity(term: str) -> str:
    return term if REGEX_TERM_HINT.search(term) else term.lower()


def count_matches(hay: str, compiled: Sequence[Tuple[str, re.Pattern]]) -> int:
    return sum(1 for _term, pat in compiled if pat.search(hay))


def term_freq(text: str, pat: re.Pattern) -> int:
    flags = pat.flags if isinstance(pat.flags, int) else 0
    try:
        rx = re.compile(pat.pattern, flags | re.I)
        return len(rx.findall(text))
    except Exception:
        return 0


def build_bm25_context(docs: Sequence[str], compiled: Sequence[Tuple[str, re.Pattern]]) -> Dict[str, Any]:
    n = len(docs)
    df: Dict[str, int] = {}
    total_len = 0
    for doc in docs:
        total_len += len(re.findall(r"\w+", doc))
        for term, pat in compiled:
            if pat.search(doc):
                df[term] = df.get(term, 0) + 1
    return {"n": n, "avgDl": total_len / max(n, 1), "df": df}


def bm25_score(doc: str, compiled: Sequence[Tuple[str, re.Pattern]], ctx: Dict[str, Any]) -> float:
    dl = len(re.findall(r"\w+", doc))
    score = 0.0
    k, b, delta = 1.2, 0.75, 0.5
    for term, pat in compiled:
        tf = term_freq(doc, pat)
        if tf == 0:
            continue
        df = ctx["df"].get(term, 0)
        idf = math.log((ctx["n"] - df + 0.5) / (df + 0.5) + 1)
        tf_norm = (tf * (k + 1)) / (tf + k * (1 - b + b * dl / max(ctx["avgDl"], 1)))
        score += idf * (tf_norm + delta)
    return score


def snippet_regex(compiled: Sequence[Tuple[str, re.Pattern]]) -> Optional[re.Pattern]:
    if not compiled:
        return None
    try:
        return re.compile("|".join(p.pattern for _term, p in compiled), re.I)
    except Exception:
        return compiled[0][1]


def line_snippet(text: str, regex: Optional[re.Pattern], context_lines: int = 2) -> str:
    if not regex:
        return clip(text, 300)
    lines = text.split("\n")
    match_idx = -1
    for i, line in enumerate(lines):
        if regex.search(line):
            match_idx = i
            break
    if match_idx == -1:
        return clip(text, 300)
    start = max(0, match_idx - context_lines)
    end = min(len(lines), match_idx + context_lines + 1)
    parts: List[str] = []
    if start > 0:
        parts.append(f"...({start} lines above)")
    for offset, line in enumerate(lines[start:end]):
        if start + offset == match_idx:
            parts.append(clip_lines(line, SNIPPET_LINE_MAX, regex))
        else:
            parts.append(clip_lines(line, SNIPPET_LINE_MAX))
    if end < len(lines):
        parts.append(f"...({len(lines) - end} lines below)")
    return "\n".join(parts)


def get_file_indicators(msg: Dict[str, Any]) -> List[Dict[str, Any]]:
    result: List[Dict[str, Any]] = []
    for call in tool_calls_of_msg(msg):
        args = tool_args_dict(call.get("arguments"))
        if not is_content_bearing(args):
            continue
        path = extract_path(args)
        if not path:
            continue
        text = extract_tool_call_text(args)
        lines = [line for line in text.split("\n") if line.strip()]
        result.append({"toolName": str(call.get("name", "")), "path": path, "lineCount": len(lines)})
    return result


def compute_file_matches(msg: Optional[Dict[str, Any]], compiled: Sequence[Tuple[str, re.Pattern]]) -> List[Dict[str, Any]]:
    if not msg:
        return []
    if not compiled:
        return get_file_indicators(msg)
    regex = snippet_regex(compiled)
    result: List[Dict[str, Any]] = []
    for call in tool_calls_of_msg(msg):
        args = tool_args_dict(call.get("arguments"))
        if not is_content_bearing(args):
            continue
        path = extract_path(args)
        if not path or regex is None:
            continue
        text = extract_tool_call_text(args)
        if not text:
            continue
        matching = [line for line in text.split("\n") if regex.search(line)]
        if matching:
            result.append({
                "toolName": str(call.get("name", "")),
                "path": path,
                "lineCount": len(matching),
                "snippet": matching[0],
            })
    return result


@dataclass
class Hit:
    entry: Entry
    role: str
    summary: str
    snippet: str = ""
    match_count: int = 0
    term_count: int = 0
    file_matches: List[Dict[str, Any]] = field(default_factory=list)
    matched_kind: str = ""
    tool_call: bool = False


def search_entries(
    entries: Sequence[Entry],
    query: str,
    source: Optional[str] = None,
    live_indices: Optional[Set[int]] = None,
    order: str = "relevance",
) -> Dict[str, Any]:
    scanned = len(entries)
    if not query or not query.strip():
        hits = []
        for e in entries:
            assert e.message_index is not None
            role, summary, _files = render_message(e.message or {}, e.message_index, full=False)
            hits.append(Hit(entry=e, role=role, summary=summary))
        return {"hits": hits, "terms": [], "scanned": scanned, "truncated": False, "totalBeforeCap": len(hits), "literalFallback": False}

    raw_query = query.strip()
    terms = query_terms(raw_query)
    seen_terms: Dict[str, str] = {}
    for t in terms:
        seen_terms.setdefault(term_identity(t), t)
    distinct_terms = list(seen_terms.values())
    compiled = compile_terms(distinct_terms)
    snip_re = snippet_regex(compiled)
    effective_term_count = len(distinct_terms)

    docs: List[str] = []
    blocks_cache: List[List[Dict[str, Any]]] = []
    rendered_cache: List[Tuple[str, str]] = []
    for e in entries:
        assert e.message_index is not None
        msg = e.message or {}
        role, summary, files = render_message(msg, e.message_index, full=False)
        rendered_cache.append((role, summary))
        blocks = message_blocks(msg, source)
        blocks_cache.append(blocks)
        text = "\n".join(b["text"] for b in blocks) if blocks else summary
        file_part = " ".join(files)
        docs.append(f"{role} {text} {file_part}")

    ctx = build_bm25_context(docs, compiled)
    scored = []
    for i, entry in enumerate(entries):
        assert entry.message_index is not None
        msg = entry.message or {}
        role, summary = rendered_cache[i]
        hay = docs[i]
        blocks = blocks_cache[i]
        best_block: Optional[Dict[str, Any]] = None
        best_cov = 0
        best_priority = 0
        matched_blocks = []
        for block in blocks:
            cov = count_matches(block["text"], compiled)
            if cov == 0:
                continue
            matched_blocks.append(block)
            priority = BLOCK_PRIORITY.get(block["kind"], 1)
            if cov > best_cov or (cov == best_cov and priority > best_priority):
                best_block = block
                best_cov = cov
                best_priority = priority
        if best_cov == 0:
            if count_matches(hay, compiled) == 0:
                continue
            best_priority = BLOCK_PRIORITY.get("user" if role == "user" else ("assistant" if role == "assistant" else "tool_result"), 1)
            best_block = {"kind": "fallback", "text": "\n".join(b["text"] for b in blocks) if blocks else summary}
        score = bm25_score(hay, compiled, ctx)
        snippet = line_snippet(best_block["text"] if best_block else summary, snip_re)
        file_matches = compute_file_matches(msg, compiled)
        scored.append({
            "hit": Hit(
                entry=entry,
                role=role,
                summary=summary,
                snippet=snippet,
                match_count=best_cov,
                term_count=effective_term_count,
                file_matches=file_matches,
                matched_kind=str(best_block.get("kind", "")) if best_block else "",
                tool_call=bool(best_block.get("toolCall")) if best_block else False,
            ),
            "score": score,
            "block_cov": best_cov,
            "priority": best_priority,
        })

    scored.sort(key=lambda x: -x["score"])
    if effective_term_count >= 2 and scored:
        eligible = scored
        if live_indices:
            eligible = [s for s in scored if s["hit"].entry.message_index not in live_indices]
        if eligible and eligible[0]["score"] > 0:
            top = eligible[0]["score"]
            kept = {id(s) for s in eligible if s["score"] >= top * 0.2}
            if live_indices:
                scored = [s for s in scored if (s["hit"].entry.message_index in live_indices) or id(s) in kept]
            else:
                scored = [s for s in scored if id(s) in kept]
    scored.sort(key=lambda s: (-s["block_cov"], -s["priority"], -s["score"]))
    if order in ("oldest", "newest"):
        reversed_order = order == "newest"
        scored.sort(
            key=lambda s: (
                s["hit"].entry.timestamp or "",
                s["hit"].entry.message_index if s["hit"].entry.message_index is not None else -1,
            ),
            reverse=reversed_order,
        )
    hits = [s["hit"] for s in scored]
    context_hits = []
    if live_indices:
        context_hits = [h for h in hits if h.entry.message_index in live_indices]
        hits = [h for h in hits if h.entry.message_index not in live_indices]
    return {
        "hits": hits,
        "contextHits": context_hits,
        "terms": distinct_terms,
        "scanned": scanned,
        "truncated": False,
        "totalBeforeCap": len(hits),
        "literalFallback": False,
    }


def get_touched_files(entries: Sequence[Entry]) -> List[Dict[str, Any]]:
    touched: Dict[str, Dict[str, Any]] = {}
    for entry in entries:
        assert entry.message_index is not None
        msg = entry.message or {}
        for ind in get_file_indicators(msg):
            path = ind["path"]
            if path not in touched:
                touched[path] = {"path": path, "entries": []}
            touched[path]["entries"].append({"index": entry.message_index, "toolName": ind["toolName"]})
    return list(touched.values())


# ── Recall engine ──────────────────────────────────────────────────────────

def format_recall_entry(hit: Hit, query: Optional[str] = None) -> str:
    body = hit.snippet if (query and hit.snippet) else hit.summary
    body = (body or "").strip() or "(empty entry)"
    coverage = ""
    if query and hit.match_count is not None:
        extras = []
        if hit.matched_kind == "thinking":
            extras.append("thinking")
        elif hit.matched_kind == "assistant" and hit.tool_call:
            extras.append("toolCall")
        elif hit.matched_kind == "user":
            extras.append("user")
        elif hit.matched_kind == "tool_result":
            extras.append("tool_result")
        suffix = (", " + ", ".join(extras)) if extras else ""
        coverage = f" ({hit.match_count}/{hit.term_count} terms{suffix})"
    line = f"#{hit.entry.message_index} [{hit.role}]{coverage}"
    if hit.file_matches:
        line += f"\n  {body}"
        for fm in hit.file_matches[:3]:
            label = "match" if fm["lineCount"] == 1 else "matches"
            line += f"\n  [{fm['toolName']}] {fm['path']} — {fm['lineCount']} {label}    use #{hit.entry.message_index}:{fm['path']}"
            if fm.get("snippet"):
                line += f"\n    | {clip(fm['snippet'], 160)}"
        if len(hit.file_matches) > 3:
            line += f"\n  ...({len(hit.file_matches) - 3} more file matches)"
        return line
    files = []
    # files are kept on render only via summary for now; append file indicators when known
    return f"{line} {body}"


def context_only_message(indices: Iterable[int], kind: str) -> str:
    vals = sorted(set(indices))
    shown = format_anchor_indices(vals[:5])
    if len(vals) > 5:
        shown += f", … +{len(vals) - 5} more"
    shown = shown or "(unknown)"
    if kind == "matches":
        return f"All matches are already in the current window ({shown}); recalling would only duplicate them. Refine the query or search older history (or pass --include-live to inspect the live entry through this script)."
    return f"This context is already in the current window ({shown}); recalling would only duplicate it. Open an older entry or search older history (or pass --include-live to inspect the live entry through this script)."


def context_omitted_note(indices: Iterable[int], kind: str) -> str:
    count = len(set(indices))
    if count == 0:
        return ""
    made = "matches" if kind == "matches" else "entries"
    return f"{count} {made} already in the current window (omitted)"


def parse_index_range(value: str) -> Optional[int]:
    v = value.strip()
    if v.startswith("#"):
        v = v[1:]
    try:
        return int(v)
    except ValueError:
        return None


class RecallEngine:
    def __init__(self, session: Session, max_chars: int = DEFAULT_MAX_CHARS, include_live: bool = False, order: str = "relevance"):
        self.session = session
        self.max_chars = max_chars
        self.include_live = include_live
        self.order = order if order in ("relevance", "oldest", "newest") else "relevance"
        self.memory = MemoryIndex(session)
        self.live_indices = None if include_live else session.live_message_indices()
        self.lineage_entries = session.branch_entries()
        self.lineage_ids = session.lineage_ids

    def _validate_entry(self, index: int) -> Optional[Entry]:
        return self.session.message_by_index.get(index)

    def resolve_drilldown(self, ref: Dict[str, Any]) -> Dict[str, Any]:
        index = ref["index"]
        entry = self._validate_entry(index)
        if not entry:
            return {"ok": False, "error": f"{ref['raw']} (not on active lineage)"}
        if self.live_indices and index in self.live_indices:
            return {"ok": False, "live": True}
        msg = entry.message or {}
        pattern = ref["pathPattern"]
        role = str(msg.get("role", ""))
        if pattern == "text":
            body = content_full_text(msg.get("content"))
            if role == "toolResult":
                body = text_of_content(msg.get("content"))
            elif role == "bashExecution":
                body = f"$ {msg.get('command', '')}\n{msg.get('output', '')}"
            elif role == "user":
                body = content_full_text(msg.get("content"))
            return self._drilldown_body(index, entry, pattern, body, ref, kind="text")
        # path drilldown
        calls_with_path = []
        for call in tool_calls_of_msg(msg):
            args = tool_args_dict(call.get("arguments"))
            path = extract_path(args)
            if path:
                calls_with_path.append((call, args, path))
        content_calls = [(c, a, p) for c, a, p in calls_with_path if is_content_bearing(a)]
        selected = [(c, a, p) for c, a, p in content_calls if path_matches(p, pattern)]
        if not selected:
            non_content = [(c, a, p) for c, a, p in calls_with_path if not is_content_bearing(a)]
            matched_non = [(c, a, p) for c, a, p in non_content if path_matches(p, pattern)]
            if matched_non:
                call, args, path = matched_non[0]
                name = str(call.get("name", ""))
                if name.lower() == "read":
                    result = self._find_tool_result(index, call.get("id"))
                    note = f"Read calls do not store drillable content; use the read result's :text drill-down."
                    if result:
                        note += f"  read({path}) → #{result.message_index}:text"
                    else:
                        note += f"  read({path}) (result not on active lineage)"
                elif isinstance(args.get("command"), str):
                    result = self._find_tool_result(index, call.get("id"))
                    hint = f"its output is in #{result.message_index}:text" if result else "its result is not on the active lineage"
                    note = f"Entry #{index} is a bash command; {hint}. Use #{index}:text for the command" + (f", or #{result.message_index}:text for the output" if result else "") + "."
                else:
                    note = f"Entry #{index} has no write/edit content; it references:\n  {name}({path})\nOnly write/edit tool calls store drillable content; use #{index}:text for the message body."
                return {"ok": True, "block": note, "kind": "note", "entry_index": index}
            # maybe entry is read result / bash result
            if role == "toolResult":
                call = self._find_tool_call_for_result(index, msg.get("toolCallId"))
                if call:
                    args = tool_args_dict(call.get("arguments"))
                    cmd = args.get("command") if isinstance(args.get("command"), str) else None
                    path = extract_path(args)
                    if cmd:
                        prefix = f"Command: $ {cmd}\n\n"
                        return {"ok": True, "block": prefix + f"Entry #{index} is a bash result; use #{index}:text for the command and output.", "kind": "note", "entry_index": index}
                    if path:
                        return {"ok": True, "block": f"Entry #{index} is a read result for {path}; use #{index}:text to read the output.", "kind": "note", "entry_index": index}
                return {"ok": True, "block": f"Entry #{index} has no drillable file content; use #{index}:text for the message body.", "kind": "note", "entry_index": index}
            if role == "assistant" and calls_with_path:
                if len(calls_with_path) > 1:
                    listing = "\n".join(f"  use #{index}:{p}" for _c, _a, p in calls_with_path)
                    return {"ok": True, "block": f"Entry #{index} has {len(calls_with_path)} files; choose one:\n{listing}", "kind": "note", "entry_index": index}
                return {"ok": True, "block": f"No file matched '{pattern}' in entry #{index}; use #{index}:text for the message body.", "kind": "note", "entry_index": index}
            return {"ok": True, "block": f"Entry #{index} has no file content matching '{pattern}'; use #{index}:text for the message body.", "kind": "note", "entry_index": index}
        if len(selected) > 1 and not any(path_matches(p, pattern) and p == pattern for _c, _a, p in selected):
            listing = "\n".join(f"  use #{index}:{p}" for _c, _a, p in selected)
            return {"ok": True, "block": f"Entry #{index} matches multiple files; choose one:\n{listing}", "kind": "note", "entry_index": index}
        call, args, path = selected[0]
        if isinstance(args.get("content"), str):
            body = args["content"]
        elif isinstance(args.get("edits"), list):
            parts = []
            for ei, edit in enumerate(args["edits"]):
                if isinstance(edit, dict):
                    parts.append(f"--- edit {ei + 1} ---\n{edit.get('oldText', '')}\n--- becomes ---\n{edit.get('newText', '')}")
            body = "\n\n".join(parts)
        elif isinstance(args.get("oldText"), str) and isinstance(args.get("newText"), str):
            body = f"--- old ---\n{args['oldText']}\n--- new ---\n{args['newText']}"
        else:
            body = "(no file content found in tool call arguments)"
        return self._drilldown_body(index, entry, pattern, body, ref, kind="file", path=path, tool_name=str(call.get("name", "")))

    def _drilldown_body(
        self,
        index: int,
        entry: Entry,
        pattern: str,
        body: str,
        ref: Dict[str, Any],
        kind: str,
        path: Optional[str] = None,
        tool_name: Optional[str] = None,
    ) -> Dict[str, Any]:
        lines = body.split("\n")
        total = len(lines)
        chars = len(body)
        header_lines: List[str]
        if kind == "file":
            header_lines = [f"File: {path}", f"Tool: {tool_name} ({total} lines, {chars} chars)", ""]
        else:
            role = str((entry.message or {}).get("role", "entry"))
            if role == "toolResult":
                role = "tool_result"
            elif role == "bashExecution":
                role = "bash"
            elif entry.message_index is None:
                role = "entry"
            header_lines = [f"#{index} [{role}] ({total} lines, {chars} chars)", ""]
        full = bool(ref.get("full"))
        offset = ref.get("offset")
        limit = ref.get("limit")
        if full:
            raw_bytes = body.encode("utf-8")
            if len(raw_bytes) > MAX_FULL_BYTES:
                truncated = raw_bytes[:MAX_FULL_BYTES].decode("utf-8", errors="ignore")
                text = "\n".join(header_lines) + "\n" + truncated + f"\n\n... ({len(raw_bytes) - MAX_FULL_BYTES} more bytes — exceeds 50KB display limit. Use {ref['raw'].rsplit(':', 1)[0]}:{DRILLDOWN_PAGE_LINES} for next page.)"
            else:
                text = "\n".join(header_lines) + "\n" + body
            return {"ok": True, "block": text, "kind": kind, "entry_index": index, "complete": True}
        base = f"#{index}:{pattern}"
        if offset is not None:
            start = max(0, int(offset))
            max_lines = int(limit) if limit is not None else DRILLDOWN_PAGE_LINES
            end = min(start + max_lines, total)
            if start >= total:
                return {"ok": True, "block": f"Offset {start} is beyond length {total}. Use {base} for the first {DRILLDOWN_PAGE_LINES} lines.", "kind": "note", "entry_index": index}
            visible = "\n".join(lines[start:end])
            text = "\n".join(header_lines) + f"\nLines {start + 1}-{end} (of {total}):\n\n" + visible
            if end < total:
                text += f"\n\n--- Use {base}:{end} or {base}:{end}:{max_lines} for next {max_lines} lines, {base}:full for complete ---"
            else:
                text += "\n\n(End of file)"
            return {"ok": True, "block": text, "kind": kind, "entry_index": index, "complete": False}
        end = min(DRILLDOWN_PAGE_LINES, total)
        visible = "\n".join(lines[:end])
        text = "\n".join(header_lines) + "\n" + visible
        if end < total:
            text += f"\n\n--- ({total - end} more lines; use {base}:{end} or {base}:full for more) ---"
        return {"ok": True, "block": text, "kind": kind, "entry_index": index, "complete": end >= total}

    def _find_tool_result(self, call_index: int, tool_call_id: Any) -> Optional[Entry]:
        for entry in self.session.lineage_message_entries:
            if entry.message_index is None or entry.message_index <= call_index:
                continue
            msg = entry.message or {}
            if msg.get("role") != "toolResult":
                continue
            if not tool_call_id or msg.get("toolCallId") == tool_call_id:
                return entry
        return None

    def _find_tool_call_for_result(self, result_index: int, tool_call_id: Any) -> Optional[Dict[str, Any]]:
        for entry in reversed(self.session.lineage_message_entries):
            if entry.message_index is None or entry.message_index >= result_index:
                continue
            msg = entry.message or {}
            if msg.get("role") != "assistant":
                continue
            for call in tool_calls_of_msg(msg):
                if tool_call_id and call.get("id") != tool_call_id:
                    continue
                return call
        return None

    def _render_ref_entry(self, entry: Entry, alloc: int = 0) -> str:
        assert entry.message_index is not None
        role, summary, _files = render_message(entry.message or {}, entry.message_index, full=False)
        body = summary if not alloc else clip(summary, alloc)
        return f"#{entry.message_index} [{role}] {body}"

    def _resolve_refs(self, refs: Sequence[Dict[str, Any]], invalid: Sequence[str], invalid_text: Sequence[str]) -> Dict[str, Any]:
        scope: Set[int] = set()
        search_scope: Set[int] = set()
        blocks: List[Dict[str, Any]] = []
        entry_indices: Set[int] = set()
        drilldowns: Dict[int, Dict[str, Any]] = {}
        range_notes: List[str] = []
        context_omitted: Set[int] = set()
        invalid_refs = list(invalid)
        valid_count = 0
        visible_count = 0
        no_aliases = False

        for ref in refs:
            kind = ref["kind"]
            if kind == "entry":
                idx = ref["index"]
                entry = self._validate_entry(idx)
                if not entry:
                    invalid_refs.append(f"#{idx} (not on active lineage)")
                    continue
                valid_count += 1
                search_scope.add(idx)
                if self.live_indices and idx in self.live_indices:
                    context_omitted.add(idx)
                    continue
                entry_indices.add(idx)
                scope.add(idx)
                visible_count += 1
            elif kind == "range":
                width = ref["end"] - ref["start"] + 1
                found = sorted(i for i in self.session.message_by_index if ref["start"] <= i <= ref["end"])
                if not found:
                    invalid_refs.append(f"{ref['raw']} (not on active lineage)")
                    continue
                visible_found = [i for i in found if not (self.live_indices and i in self.live_indices)]
                for idx in found:
                    search_scope.add(idx)
                    if self.live_indices and idx in self.live_indices:
                        context_omitted.add(idx)
                for idx in visible_found:
                    entry_indices.add(idx)
                    scope.add(idx)
                if len(found) < width:
                    skipped = width - len(found)
                    range_notes.append(f"{ref['raw']}: {len(found)} of {width} entries on the active lineage; {plural(skipped, 'entry', 'entries')} skipped (off-lineage).")
                valid_count += 1
                if visible_found:
                    visible_count += 1
            elif kind == "drilldown":
                idx = ref["index"]
                if not self._validate_entry(idx):
                    invalid_refs.append(f"{ref['raw']} (not on active lineage)")
                    continue
                valid_count += 1
                search_scope.add(idx)
                if self.live_indices and idx in self.live_indices:
                    context_omitted.add(idx)
                    continue
                resolved = self.resolve_drilldown(ref)
                if resolved.get("ok"):
                    blocks.append({"kind": "drilldown", "index": idx, "block": resolved["block"], "complete": resolved.get("complete", False)})
                    drilldowns[idx] = resolved
                    scope.add(idx)
                    visible_count += 1
                else:
                    if resolved.get("live"):
                        context_omitted.add(idx)
                    else:
                        invalid_refs.append(str(resolved.get("error", ref["raw"])))
            else:
                # memory alias / hex id
                if kind == "memory-alias":
                    alias = ref["alias"]
                    memory_id = self.memory.alias_to_id.get(alias)
                    if not memory_id:
                        if not self.memory.alias_to_id:
                            no_aliases = True
                            invalid_refs.append(f"{alias} (no sticky memory aliases exist in this session)")
                        else:
                            invalid_refs.append(f"{alias} (unknown alias)")
                        continue
                else:
                    memory_id = ref["id"].lower()
                body = self.memory.lookup(memory_id)
                if body is not None:
                    blocks.append({"kind": "memory", "body": body})
                    valid_count += 1
                    visible_count += 1
                    continue
                # checkpoint record
                checkpoint = self._find_checkpoint(memory_id)
                if checkpoint:
                    full = render_checkpoint_record(checkpoint, self.session)
                    max_body = max(1000, self.max_chars - 400)
                    if len(full) > max_body:
                        body = clip(full, max_body - 240) + f"\n\n… [checkpoint record truncated: {len(full) - (max_body - 240)} chars omitted to fit response budget; record {memory_id}; increase --max-chars to inspect the full persisted record.] …"
                    else:
                        body = full
                    blocks.append({"kind": "memory", "body": body})
                    valid_count += 1
                    visible_count += 1
                    continue
                # legacy memory id path
                invalid_refs.append(f"{ref['raw']} (not found on active lineage)")

        return {
            "scope": scope,
            "searchScope": search_scope,
            "blocks": blocks,
            "entryIndices": entry_indices,
            "drilldowns": drilldowns,
            "invalid": invalid_refs,
            "invalidText": list(invalid_text),
            "rangeNotes": range_notes,
            "contextOmitted": context_omitted,
            "noAliases": no_aliases,
            "validCount": valid_count,
            "visibleCount": visible_count,
        }

    def _find_checkpoint(self, record_id: str) -> Optional[Dict[str, Any]]:
        for entry in reversed(self.lineage_entries):
            if entry.type != "custom" or entry.custom_type != "om.checkpoint.recorded":
                continue
            data = entry.raw.get("data")
            if isinstance(data, dict) and str(data.get("id", "")).lower() == record_id.lower():
                return data
        return None

    def _invalid_all(self, invalid: Sequence[str], invalid_text: Sequence[str], no_aliases: bool = False) -> str:
        detail = f" Invalid refs: {', '.join(invalid)}." if invalid else ""
        teaching = " Refs accepts only refs; pass search text in query (e.g. query:\"#1 please\")." if invalid_text else ""
        forms = (
            "#123, #123-147, #123:text, #123:path, or a 12-hex memory id"
            if no_aliases
            else "#123, #123-147, #123:text, #123:path, mN, or a 12-hex memory id"
        )
        return f"No valid references.{detail} Use {forms}.{teaching}"

    def _invalid_refs_line(self, invalid: Sequence[str], invalid_text: Sequence[str]) -> str:
        if not invalid:
            return ""
        base = f"Invalid refs ignored: {', '.join(invalid)}"
        if invalid_text:
            base += "\n\nRefs accepts only refs; pass search text in query (e.g. query:\"#1 please\")."
        return base

    def recall(self, expression: str, source: Optional[str] = None, page: Optional[int] = None,
               explicit_refs: Optional[str] = None, explicit_query: Optional[str] = None) -> str:
        if page is not None:
            if not isinstance(page, int) or page < 1:
                return f"page must be a positive integer (1, 2, ...); got {page}."
        parsed_mod = parse_modifiers(expression or "")
        if parsed_mod.get("error"):
            return str(parsed_mod["error"])
        use_source = source if source in ("all", "file") else parsed_mod["source"]
        use_page = page if page is not None else int(parsed_mod["page"])
        if not isinstance(use_page, int) or use_page < 1:
            return f"page must be a positive integer (1, 2, ...); got {use_page}."
        if use_source not in ("all", "file"):
            return "source: accepts only all or file"
        text = parsed_mod["text"]

        if explicit_refs is not None or explicit_query is not None:
            structured = parse_refs_input(explicit_refs or "")
            leading = parse_leading_refs(explicit_query or "")
            refs = structured["refs"] + leading["refs"]
            invalid = structured["invalid"] + leading["invalid"]
            invalid_text = structured["invalidText"]
            query = leading["query"]
        else:
            leading = parse_leading_refs(text)
            refs = leading["refs"]
            invalid = leading["invalid"]
            invalid_text = []
            query = leading["query"]

        if not query and refs and not any(r["kind"] != "entry" for r in refs):
            pass

        if refs and len(refs) == 0 and invalid:
            return self._invalid_all(invalid, invalid_text)

        # Build active-lineage corpus entries in #N order.
        entries = self.session.lineage_message_entries

        resolved = self._resolve_refs(refs, invalid, invalid_text)
        if refs and resolved["validCount"] == 0:
            return self._invalid_all(resolved["invalid"], resolved["invalidText"], no_aliases=resolved["noAliases"])
        if not query and refs and resolved["visibleCount"] == 0 and resolved["contextOmitted"]:
            inv = self._invalid_refs_line(resolved["invalid"], resolved["invalidText"])
            teaching = context_only_message(resolved["contextOmitted"], "refs")
            return f"{inv}\n\n{teaching}" if inv else teaching

        # ── refs-only ──
        if not query:
            if use_source == "file":
                touched = get_touched_files(entries)
                if refs:
                    touched = [
                        {**tf, "entries": [e for e in tf["entries"] if e["index"] in resolved["scope"]]}
                        for tf in touched
                    ]
                    touched = [tf for tf in touched if tf["entries"]]
                return self._format_touched(touched, use_page)
            return self._format_refs_only(resolved, use_page)

        # ── search with refs scope ──
        if refs:
            scoped_entries = [e for e in entries if e.message_index in resolved["searchScope"]]
            result = search_entries(scoped_entries, query, use_source if use_source != "all" else None, self.live_indices, self.order)
            if not result["hits"] and not result.get("contextHits"):
                global_result = search_entries(entries, query, use_source if use_source != "all" else None, self.live_indices, self.order)
                return self._format_search(global_result, query, use_page, scope=resolved["scope"] or resolved["searchScope"], fallback=True, blocks=resolved["blocks"], range_notes=resolved["rangeNotes"])
            return self._format_search(result, query, use_page, scope=resolved["scope"], blocks=resolved["blocks"], range_notes=resolved["rangeNotes"])
        result = search_entries(entries, query, use_source if use_source != "all" else None, self.live_indices, self.order)
        return self._format_search(result, query, use_page)

    def _format_touched(self, touched: List[Dict[str, Any]], page: int) -> str:
        if not touched:
            return "No file operations found in session history."
        page_size = 5
        total_pages = max(1, math.ceil(len(touched) / page_size))
        if page > total_pages:
            return f"Page {page} is outside the available range 1-{total_pages} ({plural(len(touched), 'file', 'files')} touched). Use a page between 1 and {total_pages}."
        start = (page - 1) * page_size
        page_files = touched[start:start + page_size]
        header = (
            f"Page {page}/{total_pages} ({plural(len(touched), 'file', 'files')} total)"
            if total_pages > 1
            else f"{plural(len(touched), 'file', 'files')} touched"
        )
        lines = []
        for tf in page_files:
            indices = ", ".join(f"#{e['index']} ({e['toolName']})" for e in tf["entries"])
            lines.append(f"  {tf['path']}    {indices}")
        footer = f"\n\n--- Use page:{page + 1} for more results ---" if page < total_pages else ""
        return f"{header}:\n\n" + "\n".join(lines) + footer + "\n\nSearch again with an additional query term to search write/edit content for these files. Only write/edit tool calls are tracked; bash-applied changes are not."

    def _format_refs_only(self, resolved: Dict[str, Any], page: int) -> str:
        # Collect output items: memory blocks, drilldowns, entry indices.
        blocks: List[Dict[str, Any]] = []
        for block in resolved["blocks"]:
            blocks.append(block)
        for idx in sorted(resolved["entryIndices"]):
            if idx in resolved["drilldowns"]:
                continue
            blocks.append({"kind": "entry", "index": idx})
        total = len(blocks)
        if total == 0:
            inv = self._invalid_refs_line(resolved["invalid"], resolved["invalidText"])
            return inv or "No references to display."
        total_pages = max(1, math.ceil(total / REF_PAGE_SIZE))
        if page > total_pages:
            return f"Page {page} is outside the available range 1-{total_pages} ({plural(total, 'item', 'items')}). Use a page between 1 and {total_pages}."
        start = (page - 1) * REF_PAGE_SIZE
        page_blocks = blocks[start:start + REF_PAGE_SIZE]
        header = f"Refs ({total} item{'s' if total != 1 else ''}):" if total_pages == 1 else f"Refs (page {page}/{total_pages}, {total} items):"
        rendered: List[str] = []
        single_budget = REF_SINGLE_ENTRY_BUDGET if len(page_blocks) == 1 else REF_MULTI_ENTRY_BUDGET
        remaining = single_budget
        notes: List[str] = []
        for block in page_blocks:
            kind = block["kind"]
            if kind == "entry":
                entry = self._validate_entry(block["index"])
                if not entry:
                    continue
                rendered.append(self._render_ref_entry(entry))
                continue
            if kind == "drilldown":
                body = block["block"]
                if len(body) > remaining:
                    body = clip(body, max(1, remaining - 120)) + f"\n… [drill-down clipped for page budget; open #{block['index']} directly for full output]"
                rendered.append(body)
                remaining -= len(body)
                continue
            body = block.get("body", "")
            if len(body) > remaining:
                body = clip(body, max(1, remaining - 120)) + "\n… [block clipped for page budget]"
            rendered.append(body)
            remaining -= len(body)
        notes.extend(resolved["rangeNotes"])
        if resolved["invalid"]:
            notes.append(self._invalid_refs_line(resolved["invalid"], resolved["invalidText"]))
        if resolved["contextOmitted"]:
            notes.append(context_omitted_note(resolved["contextOmitted"], "refs"))
        text = header + "\n\n" + "\n\n".join(rendered)
        if notes:
            text += "\n\n" + "\n".join(n for n in notes if n)
        if page < total_pages:
            text += f"\n\n--- Use page:{page + 1} for more refs ---"
        return text

    def _format_search(
        self,
        result: Dict[str, Any],
        query: str,
        page: int,
        scope: Optional[Set[int]] = None,
        fallback: bool = False,
        blocks: Optional[List[Dict[str, Any]]] = None,
        range_notes: Optional[List[str]] = None,
    ) -> str:
        hits: List[Hit] = result["hits"]
        context_hits: List[Hit] = result.get("contextHits") or []
        total_pages = max(1, math.ceil(len(hits) / SEARCH_PAGE_SIZE))
        if hits and page > total_pages:
            return f"Page {page} is outside the available range 1-{total_pages} ({plural(len(hits), 'match', 'matches')}). Use a page between 1 and {total_pages}."
        if not hits and not context_hits:
            if scope:
                return f"No matches within refs or in write/edit content for \"{query}\"." if result.get("source") is None else f"No matches within refs or globally for \"{query}\"."
            return f"No matches for \"{query}\" in session history."
        if not hits and context_hits:
            return context_only_message([h.entry.message_index for h in context_hits if h.entry.message_index is not None], "matches")
        page_hits = hits[(page - 1) * SEARCH_PAGE_SIZE: page * SEARCH_PAGE_SIZE]
        terms = result.get("terms") or []
        terms_note = f", OR terms: {', '.join(terms)}" if len(terms) > 1 else ""
        count = f"{plural(len(hits), 'match', 'matches')} in {plural(result.get('scanned', 0), 'entry', 'entries')}{terms_note}"
        header = (
            f"Page {page}/{total_pages} ({count}) for \"{query}\":"
            if total_pages > 1
            else f"{count} for \"{query}\":"
        )
        prefix_parts = []
        if scope:
            prefix_parts.append(f"Scope: {format_anchor_indices(scope) or '(no visible entries)'} ({plural(len(scope), 'entry', 'entries')})")
            for note in range_notes or []:
                prefix_parts.append(note)
        if fallback:
            prefix_parts.append("No matches within the referenced scope; showing global results.")
        if context_hits:
            prefix_parts.append(context_omitted_note([h.entry.message_index for h in context_hits if h.entry.message_index is not None], "matches"))
        text_parts: List[str] = []
        if prefix_parts:
            text_parts.append("\n".join(prefix_parts))
        text_parts.append(header)
        # Drill-down blocks requested together with query.
        if blocks:
            for block in blocks:
                if block["kind"] == "drilldown":
                    text_parts.append(block["block"])
        for hit in page_hits:
            text_parts.append(format_recall_entry(hit, query))
        if page < total_pages:
            text_parts.append(f"--- {plural(len(hits), 'match', 'matches')}; use page:{page + 1} for more ---")
        text = "\n\n".join(p for p in text_parts if p)
        if len(text) > self.max_chars:
            text = clip(text, self.max_chars) + f"\n\n--- recall response capped at {self.max_chars} characters ---"
        return text


# ── Outline ────────────────────────────────────────────────────────────────

def format_checkpoint_summary(data: Dict[str, Any], session: Session) -> str:
    seq = data.get("sequence", "?")
    source = data.get("source", "?")
    rid = data.get("id", "?")
    src_ids = data.get("sourceEntryIds") or []
    anchor = anchor_for_entries(src_ids if isinstance(src_ids, list) else [], session)
    count = len(src_ids) if isinstance(src_ids, list) else 0
    model = data.get("model")
    model_note = f" model={model}" if model else ""
    return f"checkpoint {seq} {source} @ {anchor or '?'} record={rid} entries={count}{model_note}"


def _entry_message_range(entry: Entry, session: Session) -> Optional[Tuple[int, int]]:
    if entry.type == "custom" and entry.custom_type == "om.checkpoint.recorded":
        data = entry.raw.get("data")
        if not isinstance(data, dict):
            return None
        indices = [
            session.index_by_entry_id[sid]
            for sid in (data.get("sourceEntryIds") or [])
            if isinstance(sid, str) and sid in session.index_by_entry_id
        ]
        return (min(indices), max(indices)) if indices else None
    if entry.type == "compaction":
        details = entry.raw.get("details")
        if isinstance(details, dict):
            seg = details.get("segment")
            coverage = seg.get("coverage") if isinstance(seg, dict) else None
            if isinstance(coverage, dict):
                first = coverage.get("firstCoveredGlobalIndex")
                last = coverage.get("lastCoveredGlobalIndex")
                if isinstance(first, int) and isinstance(last, int):
                    return (min(first, last), max(first, last))
    return None


def _count_blocks_and_tools(entries: Sequence[Entry]) -> Dict[str, Any]:
    roles: Counter = Counter()
    blocks: Counter = Counter()
    tool_calls: Counter = Counter()
    user_text_chars = 0
    tool_result_chars = 0
    for entry in entries:
        if entry.type != "message" or entry.message is None:
            continue
        msg = entry.message
        role = str(msg.get("role", ""))
        roles[role] += 1
        content = msg.get("content")
        if role == "user":
            user_text_chars += len(text_of_content(content))
        if role == "toolResult":
            tool_result_chars += len(text_of_content(content))
        if isinstance(content, list):
            for part in content:
                if not isinstance(part, dict):
                    continue
                kind = part.get("type")
                if kind == "thinking":
                    blocks["thinking_redacted" if part.get("redacted") is True else "thinking"] += 1
                elif kind in ("text", "toolCall", "image"):
                    blocks[str(kind)] += 1
                    if kind == "toolCall":
                        tool_calls[str(part.get("name", "?"))] += 1
        elif isinstance(content, str) and content:
            blocks["text"] += 1
    return {
        "roles": roles,
        "blocks": blocks,
        "toolCalls": tool_calls,
        "userTextChars": user_text_chars,
        "toolResultChars": tool_result_chars,
    }


def _stats_header(session: Session) -> List[str]:
    branch = session.branch_entries()
    active_entries = branch
    active_messages = [e for e in active_entries if e.type == "message" and e.message is not None]
    all_messages = [e for e in session.entries if e.type == "message" and e.message is not None]
    counts = _count_blocks_and_tools(active_messages)
    roles = counts["roles"]
    blocks = counts["blocks"]
    tool_calls: Counter = counts["toolCalls"]
    custom_types: Counter = Counter(e.custom_type for e in active_entries if e.type == "custom")
    custom_messages: Counter = Counter(e.custom_type for e in active_entries if e.type == "custom_message")
    compactions = [e for e in active_entries if e.type == "compaction"]
    checkpoints = [e for e in active_entries if e.type == "custom" and e.custom_type == "om.checkpoint.recorded"]
    observer_ck = 0
    agent_ck = 0
    for entry in checkpoints:
        data = entry.raw.get("data")
        src = data.get("source") if isinstance(data, dict) else None
        if src == "agent":
            agent_ck += 1
        else:
            observer_ck += 1
    header_info = session.session_header()
    session_id = header_info.get("id", "?")
    cwd = header_info.get("cwd", "?")
    msg_indices = [e.message_index for e in active_messages if e.message_index is not None]
    msg_range = f"#{min(msg_indices)}–#{max(msg_indices)}" if msg_indices else "none"
    try:
        file_size = os.path.getsize(session.path)
        size_text = f"{file_size / (1024 * 1024):.2f} MB" if file_size >= 1024 * 1024 else f"{file_size / 1024:.1f} KB"
    except OSError:
        size_text = "?"

    def fmt_counter(counter: Counter, limit: int = 8) -> str:
        if not counter:
            return "(none)"
        bits = []
        for key, val in counter.most_common(limit):
            bits.append(f"{key} {val}")
        if len(counter) > limit:
            bits.append(f"+{len(counter) - limit} more")
        return ", ".join(bits)

    entries_text = f"Entries {len(active_entries)}"
    if len(session.entries) != len(active_entries):
        entries_text += f" (file {len(session.entries)})"
    lines = [
        f"Session {session_id}  cwd={cwd}  file={os.path.basename(session.path)} ({size_text})",
        f"{entries_text} | messages {len(active_messages)} ({msg_range})"
        + (f" | file messages {len(all_messages)}" if len(all_messages) != len(active_messages) else ""),
        "Roles: " + ", ".join(f"{k} {v}" for k, v in sorted(roles.items())),
        "Assistant blocks: "
        f"text {blocks.get('text', 0)}, thinking {blocks.get('thinking', 0)}"
        + (f" (+redacted {blocks.get('thinking_redacted', 0)})" if blocks.get("thinking_redacted") else "")
        + f", toolCall {blocks.get('toolCall', 0)}"
        + (f", image {blocks.get('image', 0)}" if blocks.get("image") else ""),
        f"Tool calls ({sum(tool_calls.values())}): {fmt_counter(tool_calls, 10)}",
        f"Compactions {len(compactions)} | checkpoints {len(checkpoints)} (observer {observer_ck}, agent {agent_ck})",
        f"Custom entries {sum(custom_types.values())}: {fmt_counter(custom_types)}",
        f"Custom messages {sum(custom_messages.values())}: {fmt_counter(custom_messages)}",
        f"Chars: user {counts['userTextChars']:,}, tool results {counts['toolResultChars']:,}",
    ]
    return lines


def _compaction_mode(details: Any) -> str:
    if not isinstance(details, dict):
        return "native"
    if isinstance(details.get("summaryMode"), str):
        return str(details["summaryMode"])
    if details.get("compactor"):
        return str(details["compactor"])
    return "native"


def _compaction_line(entry: Entry, session: Session) -> str:
    ts = entry.timestamp[:19] if entry.timestamp else "?"
    d = entry.raw.get("details") or {}
    comp_id = entry.raw.get("id", "?")
    summary = entry.raw.get("summary") or ""
    tokens = entry.raw.get("tokensBefore")
    mode = _compaction_mode(d)
    chain = " chainStart" if isinstance(d, dict) and d.get("chainStart") else ""
    seg = d.get("segment") if isinstance(d, dict) and isinstance(d.get("segment"), dict) else {}
    rec_ids = seg.get("checkpointRecordIds") if isinstance(seg, dict) else None
    extra = ""
    if isinstance(rec_ids, list) and rec_ids:
        extra = f" ckpts={','.join(str(x) for x in rec_ids)}"
    coverage = seg.get("coverage") if isinstance(seg, dict) else None
    if isinstance(coverage, dict):
        first_cov = coverage.get("firstCoveredGlobalIndex")
        last_cov = coverage.get("lastCoveredGlobalIndex")
        if isinstance(first_cov, int) and isinstance(last_cov, int):
            extra += f" covers=#{first_cov}-#{last_cov}"
    first_kept_id = entry.raw.get("firstKeptEntryId")
    if isinstance(first_kept_id, str):
        fk = session.index_by_entry_id.get(first_kept_id)
        if fk is not None:
            extra += f" firstKept=#{fk}"
    return f"[{ts}] compaction {comp_id} tokens={tokens} summary={len(summary):,}ch mode={mode}{chain}{extra}"


def _structural_lines(session: Session) -> List[str]:
    lines: List[str] = []
    for entry in session.branch_entries():
        if entry.type == "compaction":
            lines.append(_compaction_line(entry, session))
        elif entry.type == "custom" and entry.custom_type == "om.checkpoint.recorded":
            data = entry.raw.get("data")
            if isinstance(data, dict):
                ts = entry.timestamp[:19] if entry.timestamp else "?"
                lines.append(f"[{ts}] {format_checkpoint_summary(data, session)}")
    return lines


def outline(session: Session, from_index: Optional[int] = None, to_index: Optional[int] = None,
            limit: int = 120, show_all: bool = False, as_json: bool = False,
            no_timeline: bool = False) -> str:
    branch = session.branch_entries()
    compactions = [e for e in branch if e.type == "compaction"]
    checkpoints = [e for e in branch if e.type == "custom" and e.custom_type == "om.checkpoint.recorded"]
    active_messages = [e for e in branch if e.type == "message" and e.message is not None]
    msg_indices = [e.message_index for e in active_messages if e.message_index is not None]
    msg_range = f"#{min(msg_indices)}–#{max(msg_indices)}" if msg_indices else "none"
    header_info = session.session_header()

    if as_json:
        stats = _count_blocks_and_tools(active_messages)
        events = []
        for entry in branch:
            item: Dict[str, Any] = {
                "line": entry.line_no,
                "type": entry.type,
                "id": entry.id,
                "timestamp": entry.timestamp,
            }
            if entry.message_index is not None:
                item["message_index"] = entry.message_index
                msg = entry.message or {}
                item["role"] = str(msg.get("role", ""))
            if entry.type == "compaction":
                d = entry.raw.get("details") or {}
                item.update({
                    "compaction_id": entry.raw.get("id"),
                    "tokensBefore": entry.raw.get("tokensBefore"),
                    "summary_chars": len(entry.raw.get("summary") or ""),
                    "summaryMode": d.get("summaryMode"),
                    "chainStart": d.get("chainStart"),
                    "checkpointRecordIds": (d.get("segment") or {}).get("checkpointRecordIds") if isinstance(d.get("segment"), dict) else None,
                })
            if entry.type == "custom" and entry.custom_type == "om.checkpoint.recorded":
                d = entry.raw.get("data") or {}
                item["checkpoint"] = {
                    "record_id": d.get("id"),
                    "sequence": d.get("sequence"),
                    "source": d.get("source"),
                    "coversFromId": d.get("coversFromId"),
                    "coversUpToId": d.get("coversUpToId"),
                    "sourceEntryIds": len(d.get("sourceEntryIds") or []),
                }
            events.append(item)
        return json.dumps({
            "session": header_info.get("id", "?"),
            "cwd": header_info.get("cwd", "?"),
            "path": session.path,
            "entries": len(branch),
            "messages": len(active_messages),
            "message_range": msg_range,
            "compactions": len(compactions),
            "checkpoints": len(checkpoints),
            "stats": {
                "roles": dict(stats["roles"]),
                "blocks": dict(stats["blocks"]),
                "toolCalls": dict(stats["toolCalls"]),
                "userTextChars": stats["userTextChars"],
                "toolResultChars": stats["toolResultChars"],
            },
            "events": events,
        }, indent=2, ensure_ascii=False)

    range_mode = from_index is not None or to_index is not None
    if not range_mode:
        lines = _stats_header(session)
        if not no_timeline:
            structural = _structural_lines(session)
            if structural:
                total = len(structural)
                shown = structural
                omitted = 0
                if not show_all and limit > 0 and len(shown) > limit:
                    omitted = len(shown) - limit
                    shown = shown[-limit:]
                lines.extend(["", "Timeline:"] + shown)
                if omitted:
                    lines.append(
                        f"--- timeline showing last {limit} of {total} structural events ({omitted} earlier omitted); use --all/--limit ---"
                    )
        return "\n".join(lines)

    header = _stats_header(session)
    lines: List[str] = []
    lo = from_index if from_index is not None else -1
    hi = to_index if to_index is not None else 10**12
    branch = session.branch_entries()
    for entry in branch:
        if entry.type in ("compaction", "custom"):
            msg_range_e = _entry_message_range(entry, session)
            if msg_range_e is None or msg_range_e[1] < lo or msg_range_e[0] > hi:
                continue
            if entry.type == "compaction":
                lines.append(_compaction_line(entry, session))
            continue
        if entry.type == "message" and entry.message_index is not None:
            idx = entry.message_index
            if not (lo <= idx <= hi):
                continue
            msg = entry.message or {}
            role = str(msg.get("role", ""))
            if role == "system":
                continue
            rendered_role, summary, files = render_message(msg, idx, full=False)
            detail = summary.replace("\n", " ")
            lines.append(f"[#{idx}] {role}: {clip(detail, 220)}")
    total_lines = len(lines)
    capped = not show_all and limit > 0 and total_lines > limit
    omitted = 0
    if capped:
        omitted = total_lines - limit
        lines = lines[:limit]
    text = "\n".join(header + [""] + lines)
    if capped:
        text += f"\n\n--- range listing capped at {limit} lines ({omitted} more); use --limit N or a narrower --from/--to ---"
    return text


# ── Project-scoped session search ───────────────────────────────────────────

def _sessions_root(session_path: str) -> str:
    agent_dir = os.environ.get("PI_CODING_AGENT_DIR") or os.path.expanduser("~/.pi/agent")
    root = os.path.join(agent_dir, "sessions")
    if os.path.isdir(root):
        return root
    # Fallback: /<root>/<project>/<session>.jsonl or .../tasks/<child>.jsonl
    parts = os.path.abspath(session_path).split(os.sep)
    for i in range(len(parts) - 1, -1, -1):
        if parts[i] == "sessions" and i + 1 < len(parts):
            return os.sep.join(parts[: i + 1]) or os.sep
    return root


def _read_session_header(path: str) -> Optional[Dict[str, Any]]:
    try:
        with open(path, "r", encoding="utf-8", errors="ignore") as fh:
            for _ in range(5):
                line = fh.readline()
                if not line:
                    break
                try:
                    entry = json.loads(line)
                except Exception:
                    continue
                if isinstance(entry, dict) and entry.get("type") == "session":
                    return entry
    except OSError:
        return None
    return None


def discover_project_sessions(session: Session, include_subagents: bool = False) -> Tuple[List[Dict[str, Any]], str]:
    header = session.session_header()
    target_cwd = header.get("cwd")
    if not isinstance(target_cwd, str) or not target_cwd:
        return [], str(target_cwd or "")
    root = _sessions_root(session.path)
    found: List[Dict[str, Any]] = []
    seen_ids: Set[str] = set()
    for path in sorted(glob.glob(os.path.join(root, "**", "*.jsonl"), recursive=True)):
        if "/.trash/" in path.replace(os.sep, "/"):
            continue
        sh = _read_session_header(path)
        if not sh or sh.get("cwd") != target_cwd:
            continue
        sid = sh.get("id")
        if not isinstance(sid, str) or not sid:
            continue
        if sid in seen_ids:
            continue
        if sh.get("parentSession") and not include_subagents:
            continue
        # Path-based subagent copies can have a parentSession header but also
        # sit next to the parent; header check above catches them.
        if not include_subagents and os.sep + "tasks" + os.sep in os.path.abspath(path):
            continue
        seen_ids.add(sid)
        found.append({
            "path": path,
            "id": sid,
            "timestamp": sh.get("timestamp", ""),
            "parentSession": sh.get("parentSession"),
        })
    return found, target_cwd


def search_project(
    session: Session,
    query: str,
    order: str = "newest",
    limit: int = 120,
    include_subagents: bool = False,
    as_json: bool = False,
) -> str:
    order = order if order in ("relevance", "oldest", "newest") else "newest"
    sessions, cwd = discover_project_sessions(session, include_subagents=include_subagents)
    if not sessions:
        return f"No project sessions found for cwd {cwd or '?'}."
    if not query.strip():
        lines = [
            f"Project {cwd}: {len(sessions)} session{'s' if len(sessions) != 1 else ''}",
            "",
        ]
        for info in sorted(sessions, key=lambda x: x.get("timestamp") or "", reverse=True):
            try:
                ses = Session(info["path"])
                stats = _stats_header(ses)
                summary = stats[1] if len(stats) > 1 else ""
                comp_line = next((l for l in stats if l.startswith("Compactions ")), "")
                lines.append(f"- {info['timestamp'] or '?'}  {info['id']}  {summary}")
                if comp_line:
                    lines.append(f"  {comp_line}")
            except Exception:
                lines.append(f"- {info['timestamp'] or '?'}  {info['id']}  (unreadable)")
        return "\n".join(lines)

    all_hits: List[Dict[str, Any]] = []
    scanned_sessions = 0
    scanned_messages = 0
    for info in sessions:
        try:
            ses = Session(info["path"])
        except Exception:
            continue
        scanned_sessions += 1
        entries = ses.lineage_message_entries
        scanned_messages += len(entries)
        # Cross-session project history is deliberate: include live entries too.
        result = search_entries(entries, query, None, None, order)
        for hit in result["hits"]:
            all_hits.append({
                "session": info,
                "hit": hit,
                "timestamp": hit.entry.timestamp or info.get("timestamp") or "",
            })

    def sort_key(item: Dict[str, Any]) -> Tuple[Any, ...]:
        ts = item["timestamp"] or ""
        idx = item["hit"].entry.message_index if item["hit"].entry.message_index is not None else -1
        if order == "oldest":
            return (ts, item["session"]["id"], idx)
        if order == "newest":
            return (ts, item["session"]["id"], idx)
        # relevance: keep relevance order within sessions, surface newest session first
        return (item["session"].get("timestamp") or "", item["session"]["id"], item["hit"].entry.message_index or -1)

    if order == "relevance":
        # Sessions were discovered in sorted path order; use latest session timestamp first,
        # preserving per-session relevance order.
        all_hits.sort(key=lambda x: (x["session"].get("timestamp") or "", x["session"]["id"]), reverse=True)
    elif order == "newest":
        all_hits.sort(key=sort_key, reverse=True)
    else:
        all_hits.sort(key=sort_key)

    total = len(all_hits)
    omitted = max(0, total - limit) if limit > 0 else 0
    shown = all_hits[:limit] if limit > 0 else all_hits
    if as_json:
        return json.dumps({
            "cwd": cwd,
            "query": query,
            "order": order,
            "sessions": scanned_sessions,
            "messages": scanned_messages,
            "hits": total,
            "results": [
                {
                    "session": item["session"]["id"],
                    "session_path": item["session"]["path"],
                    "timestamp": item["timestamp"],
                    "message_index": item["hit"].entry.message_index,
                    "role": item["hit"].role,
                    "kind": item["hit"].matched_kind,
                    "toolCall": item["hit"].tool_call,
                    "matchCount": item["hit"].match_count,
                    "termCount": item["hit"].term_count,
                    "snapshot": item["hit"].snippet or item["hit"].summary,
                }
                for item in shown
            ],
        }, indent=2, ensure_ascii=False)

    order_label = {"oldest": "oldest first", "newest": "newest first", "relevance": "relevance"}[order]
    lines = [
        f"Project {cwd}: {scanned_sessions} session{'s' if scanned_sessions != 1 else ''}, {plural(scanned_messages, 'message', 'messages')}",
        f"Search \"{query}\" ({order_label}) — {plural(total, 'hit', 'hits')} in {scanned_sessions} session{'s' if scanned_sessions != 1 else ''}",
        "",
    ]
    last_session = None
    for item in shown:
        info = item["session"]
        hit = item["hit"]
        if info["id"] != last_session:
            last_session = info["id"]
            lines.append(f"Session {info['id']} (started {info['timestamp'] or '?'})")
        ts = item["timestamp"][:19] if item["timestamp"] else "?"
        coverage = ""
        if hit.match_count is not None:
            extras = []
            if hit.matched_kind == "thinking":
                extras.append("thinking")
            elif hit.matched_kind == "assistant" and hit.tool_call:
                extras.append("toolCall")
            elif hit.matched_kind == "user":
                extras.append("user")
            elif hit.matched_kind == "tool_result":
                extras.append("tool_result")
            suffix = (", " + ", ".join(extras)) if extras else ""
            coverage = f" ({hit.match_count}/{hit.term_count} terms{suffix})"
        snippet = clip(hit.snippet or hit.summary, 320).replace("\n", " ")
        lines.append(f"  #{hit.entry.message_index} [{hit.role}]{coverage} {ts}  {snippet}")
    if omitted:
        lines.append("")
        lines.append(f"--- {plural(omitted, 'more hit', 'more hits')} omitted; use --limit N ---")
    return "\n".join(text for text in lines if text is not None)


# ── CLI ────────────────────────────────────────────────────────────────────

USAGE = """usage:
  session_recall.py outline [--from #N] [--to #N] [--limit N] [--all] [--json] [--no-timeline] [--session PATH]
  session_recall.py recall [#refs] [query] [source:file] [page:N] [--refs LIST] [--query TEXT] [--source all|file] [--page N] [--order relevance|oldest|newest] [--max-chars N] [--include-live] [--session PATH]
  session_recall.py [#refs] [query] [source:file] [page:N]   (recall is the default command)
  session_recall.py search-project [query] [--order oldest|newest|relevance] [--limit N] [--include-subagents] [--json] [--session PATH]
  session_recall.py search-project [--session PATH]          (list project sessions)

Session defaults to $PI_SESSION_FILE. Do not pass --session or use
search-project to browse other sessions unless the user explicitly asked you to."""


def resolve_session_path(args: List[str]) -> Tuple[Optional[str], List[str]]:
    cleaned: List[str] = []
    path: Optional[str] = None
    i = 0
    while i < len(args):
        a = args[i]
        if a == "--session":
            if i + 1 >= len(args):
                return None, []
            path = args[i + 1]
            i += 2
            continue
        if a.startswith("--session="):
            path = a.split("=", 1)[1]
            i += 1
            continue
        cleaned.append(a)
        i += 1
    if path is None:
        path = os.environ.get("PI_SESSION_FILE") or None
    return path, cleaned


def main(argv: List[str]) -> int:
    if "--help" in argv or "-h" in argv:
        print(USAGE)
        return 0
    session_path, args = resolve_session_path(argv)
    if not session_path:
        print(
            "No session file available: $PI_SESSION_FILE is unset (ephemeral session), or "
            "pass --session PATH when the user explicitly asks about another session.",
            file=sys.stderr,
        )
        return 2
    if not os.path.exists(session_path):
        print(f"Session file not found: {session_path}", file=sys.stderr)
        return 2

    # Extract common flags.
    max_chars = DEFAULT_MAX_CHARS
    include_live = False
    source: Optional[str] = None
    page: Optional[int] = None
    explicit_refs: Optional[str] = None
    explicit_query: Optional[str] = None
    from_idx: Optional[int] = None
    to_idx: Optional[int] = None
    limit = 120
    show_all = False
    no_timeline = False
    as_json = False
    order = "relevance"
    order_provided = False
    include_subagents = False
    rest: List[str] = []
    i = 0
    while i < len(args):
        a = args[i]
        if a == "--max-chars" and i + 1 < len(args):
            try:
                max_chars = int(args[i + 1])
            except ValueError:
                print("--max-chars expects an integer", file=sys.stderr)
                return 2
            i += 2
            continue
        if a.startswith("--max-chars="):
            try:
                max_chars = int(a.split("=", 1)[1])
            except ValueError:
                print("--max-chars expects an integer", file=sys.stderr)
                return 2
            i += 1
            continue
        if a == "--include-live":
            include_live = True
            i += 1
            continue
        if a == "--include-subagents":
            include_subagents = True
            i += 1
            continue
        if a == "--order" and i + 1 < len(args):
            order = args[i + 1].lower()
            if order not in ("relevance", "oldest", "newest"):
                print("--order expects relevance, oldest, or newest", file=sys.stderr)
                return 2
            order_provided = True
            i += 2
            continue
        if a.startswith("--order="):
            order = a.split("=", 1)[1].lower()
            if order not in ("relevance", "oldest", "newest"):
                print("--order expects relevance, oldest, or newest", file=sys.stderr)
                return 2
            order_provided = True
            i += 1
            continue
        if a in ("--source", "--page", "--refs", "--query") and i + 1 < len(args):
            val = args[i + 1]
            if a == "--source":
                source = val.lower()
            elif a == "--page":
                try:
                    page = int(val)
                except ValueError:
                    print("--page expects an integer", file=sys.stderr)
                    return 2
            elif a == "--refs":
                explicit_refs = val
            else:
                explicit_query = val
            i += 2
            continue
        if a == "--from" and i + 1 < len(args):
            from_idx = parse_index_range(args[i + 1])
            if from_idx is None:
                print("--from expects an index like 120 or #120", file=sys.stderr)
                return 2
            i += 2
            continue
        if a == "--to" and i + 1 < len(args):
            to_idx = parse_index_range(args[i + 1])
            if to_idx is None:
                print("--to expects an index like 140 or #140", file=sys.stderr)
                return 2
            i += 2
            continue
        if a == "--limit" and i + 1 < len(args):
            try:
                limit = int(args[i + 1])
            except ValueError:
                print("--limit expects an integer", file=sys.stderr)
                return 2
            i += 2
            continue
        if a == "--all":
            show_all = True
            i += 1
            continue
        if a == "--no-timeline":
            no_timeline = True
            i += 1
            continue
        if a == "--json":
            as_json = True
            i += 1
            continue
        if a == "--":
            rest.extend(args[i + 1:])
            break
        rest.append(a)
        i += 1

    try:
        session = Session(session_path)
    except Exception as exc:
        print(f"Failed to read session file: {exc}", file=sys.stderr)
        return 2

    if not rest:
        if explicit_refs is None and explicit_query is None and source is None and page is None:
            print(outline(session, from_index=from_idx, to_index=to_idx, limit=limit, show_all=show_all, as_json=as_json, no_timeline=no_timeline))
            return 0
        command = "recall"
    else:
        command = rest[0]
    if command == "outline":
        print(outline(session, from_index=from_idx, to_index=to_idx, limit=limit, show_all=show_all, as_json=as_json, no_timeline=no_timeline))
        return 0
    if command == "search-project":
        project_order = order if order_provided else "newest"
        query = " ".join(rest[1:]).strip()
        print(search_project(session, query, order=project_order, limit=limit, include_subagents=include_subagents, as_json=as_json))
        return 0
    if command == "recall":
        rest = rest[1:]
    expression = " ".join(rest).strip()
    if not expression and explicit_refs is None and explicit_query is None:
        print(outline(session, from_index=from_idx, to_index=to_idx, limit=limit, show_all=show_all, as_json=as_json, no_timeline=no_timeline))
        return 0
    engine = RecallEngine(session, max_chars=max_chars, include_live=include_live, order=order)
    print(engine.recall(expression, source=source, page=page, explicit_refs=explicit_refs, explicit_query=explicit_query))
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
