"""Collect observed local usage with Python 3.10+ and zstd for compressed rollouts.

Read optional SQLite provider indexes and BB's threads and events for routing and snapshot baselines. Record unavailable or incompatible metadata in coverage.
"""

import argparse
from collections import Counter, defaultdict
from contextlib import closing
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import re
import sqlite3
import subprocess
import sys


UTC = timezone.utc
EPOCH = datetime(1970, 1, 1, tzinfo=UTC)
FIELDS = (
    "uncached_input_tokens", "cache_read_input_tokens", "cache_write_input_tokens",
    "output_tokens", "reasoning_output_tokens_subset", "total_tokens",
)
ZERO = (0,) * len(FIELDS)
THRESHOLD = 272000
MAX_LINE = 16 * 1024 * 1024
PROVIDERS = ("codex", "litellm-codex", "claude-code", "litellm-claude-code")
INHERITED = {"fork", "edit", "handoff", "import", "clone", "branch", "copy"}
TIERS = {"auto", "default", "flex", "priority", "scale", "standard", "fast"}
MODEL_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9._ /()\[\]:-]{0,127}")
ROLLOUT_NAME = re.compile(r"rollout-.*\.jsonl(?:\.zst)?")


def obj(value):
    return value if isinstance(value, dict) else {}


def identifier(value):
    return value if isinstance(value, str) and value else None


def model_name(value):
    return value if isinstance(value, str) and MODEL_NAME.fullmatch(value) else None


def service_tier(*values):
    return next((v for v in values if isinstance(v, str) and v in TIERS), None)


def timestamp(value):
    if not isinstance(value, str):
        return None
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
        return parsed.replace(tzinfo=parsed.tzinfo or UTC).astimezone(UTC)
    except (ValueError, OverflowError):
        return None


def millis(value):
    if type(value) is int:
        try:
            return EPOCH + timedelta(milliseconds=value)
        except OverflowError:
            pass
    return None


@dataclass(frozen=True)
class Window:
    start: datetime
    end: datetime

    def includes(self, time):
        return time is not None and self.start <= time < self.end

    def as_dict(self):
        offset = self.end.tzinfo
        return {
            "timezone": str(offset),
            "start_inclusive": self.start.astimezone(offset).isoformat(),
            "end_exclusive": self.end.isoformat(),
            "start_utc": self.start.isoformat(),
            "end_utc": self.end.astimezone(UTC).isoformat(),
        }


def usage(raw, family, bb=False):
    raw = obj(raw)
    if bb:
        keys = ("inputTokens", "cacheReadInputTokens", "cacheWriteInputTokens",
                "outputTokens", "reasoningOutputTokens", "totalTokens")
    elif family == "claude":
        keys = ("input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens",
                "output_tokens", "reasoning_tokens", "total_tokens")
    else:
        keys = ("input_tokens", "cached_input_tokens", "cache_write_input_tokens",
                "output_tokens", "reasoning_output_tokens", "total_tokens")
    i, r, w, o, reason, total = (raw.get(key) for key in keys)
    if r is None:
        r = raw.get("cachedInputTokens", 0) if bb and family == "codex" else 0
    w = 0 if w is None else w
    reason = 0 if reason is None else reason
    if any(type(v) is not int or v < 0 for v in (i, r, w, o, reason)):
        return None
    if family == "codex":
        i -= r + w
    computed = i + r + w + o
    if i < 0 or reason > o or (total is not None and (type(total) is not int or total != computed)):
        return None
    return i, r, w, o, reason, computed


def delta(current, previous):
    return tuple(a - b for a, b in zip(current, previous))


class UnreadableArchive(Exception):
    pass


def json_lines(path, stats):
    """Stream bounded lines. The caller commits a file's records after EOF."""
    process = None
    try:
        if path.suffix == ".zst":
            stats["zstd_archives_scanned"] += 1
            try:
                process = subprocess.Popen(
                    ["zstd", "-dqc", "-M128MB", "--", str(path)],
                    stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                )
            except FileNotFoundError:
                stats["zstd_unavailable"] += 1
                raise UnreadableArchive from None
        with (process.stdout if process else path.open("rb")) as stream:
            while line := stream.readline(MAX_LINE + 1):
                if len(line) > MAX_LINE:
                    stats["oversized_json_lines"] += 1
                    while line and not line.endswith(b"\n"):
                        line = stream.readline(MAX_LINE + 1)
                    continue
                try:
                    data = json.loads(line)
                    if isinstance(data, dict):
                        yield data
                    else:
                        stats["invalid_json_lines"] += 1
                except (ValueError, RecursionError):
                    stats["invalid_json_lines"] += 1
        if process and process.wait():
            stats["zstd_failed_archives"] += 1
            raise UnreadableArchive
    finally:
        if process and process.poll() is None:
            process.kill()
            process.wait()


def read_db(path):
    # Use read-only WAL shared memory and report the source unavailable if SQLite cannot read it.
    conn = sqlite3.connect(path.as_uri() + "?mode=ro&readonly_shm=1", uri=True, timeout=1)
    try:
        conn.execute("PRAGMA query_only=ON")
        conn.execute("PRAGMA temp_store=MEMORY")
        return conn
    except sqlite3.Error:
        conn.close()
        raise


def schema(conn, table):
    return {row[1] for row in conn.execute(f"PRAGMA table_info({table})")}


def codex_index(roots, stats):
    entries = {}
    for root in sorted(roots):
        path = root / "state_5.sqlite"
        try:
            if not path.is_file():
                continue
            with closing(read_db(path)) as conn:
                columns = schema(conn, "threads")
                created = "coalesce(created_at_ms, created_at * 1000)" if "created_at_ms" in columns else "created_at * 1000"
                model = "model" if "model" in columns else "NULL"
                parent = "attached_thread_parent_id" if "attached_thread_parent_id" in columns else "NULL"
                route = "model_provider" if "model_provider" in columns else "NULL"
                rows = conn.execute(
                    f"SELECT id, {created}, rollout_path, {route}, {model}, {parent} FROM threads"
                )
                for sid, time, rollout, provider, name, inherited in rows:
                    if identifier(sid):
                        entries.setdefault(sid, (millis(time), rollout, provider, model_name(name), bool(inherited)))
                stats["indexes_read"] += 1
        except (OSError, sqlite3.Error):
            stats["indexes_unavailable"] += 1
    return entries


def is_inherited(origin):
    return isinstance(origin, str) and origin.lower() in INHERITED


class BBHistory:
    """Retained rows cover locally observed BB routing and cumulative counters."""

    def __init__(self):
        self.identity = defaultdict(set)
        self.threads = {}
        self.active = defaultdict(set)
        self.active_ids = defaultdict(set)
        self.events = defaultdict(Counter)
        self.first = {}
        self.models = defaultdict(set)
        self.turns = {}
        self.snapshots = defaultdict(list)

    def read(self, path, window):
        pending = {}
        kinds = ("client/turn/requested", "turn/started", "turn/completed",
                 "thread/identity", "thread/tokenUsage/updated")
        with closing(read_db(path)) as conn:
            conn.execute("BEGIN")
            columns = schema(conn, "threads")
            # Missing lineage columns prevent a safe cumulative fallback.
            lineage = {"origin_kind", "source_thread_id"} <= columns
            optional = [name if name in columns else "NULL" for name in
                        ("origin_kind", "source_thread_id", "parent_thread_id")]
            rows = conn.execute("SELECT id, provider_id, created_at, " + ", ".join(optional) + " FROM threads")
            for thread, provider, created, origin, source, parent in rows:
                if provider in PROVIDERS:
                    self.threads[thread] = (provider, millis(created), bool(
                        source or parent or is_inherited(origin) or not lineage
                    ))
            placeholders = ",".join("?" for _ in kinds)
            # Round up to preserve the exclusive end when comparing against integer milliseconds.
            elapsed = window.end - EPOCH
            before = elapsed // timedelta(milliseconds=1) + bool(elapsed % timedelta(milliseconds=1))
            rows = conn.execute(
                f"""SELECT e.thread_id, e.provider_thread_id, e.turn_id, e.type, e.created_at,
                           CASE WHEN e.type IN ('client/turn/requested', 'thread/tokenUsage/updated')
                                THEN json_valid(e.data) END,
                           CASE WHEN e.type = 'client/turn/requested' AND json_valid(e.data)
                                THEN json_extract(e.data, '$.execution.model')
                                WHEN e.type = 'thread/tokenUsage/updated' AND json_valid(e.data)
                                THEN json_extract(e.data, '$.tokenUsage') END
                    FROM events e JOIN threads t ON t.id = e.thread_id
                    WHERE e.created_at < ? AND e.type IN ({placeholders})
                    ORDER BY e.thread_id, e.sequence""", (before, *kinds)
            )
            for thread, sid, turn, kind, raw_time, valid, raw in rows:
                if thread not in self.threads or (time := millis(raw_time)) is None:
                    continue
                provider = self.threads[thread][0]
                key = (provider, sid)
                if sid:
                    self.identity[sid].add(provider)
                    if kind != "client/turn/requested":
                        self.first[key] = min(self.first.get(key, time), time)
                if window.includes(time) and kind in ("turn/started", "turn/completed", "thread/tokenUsage/updated"):
                    self.active[provider].add(thread)
                    if sid:
                        self.active_ids[provider].add(sid)
                    self.events[provider][kind] += 1
                if kind == "turn/started" and sid:
                    selected = pending.pop(thread, None)
                    if selected:
                        self.models[key].add(selected)
                    if turn:
                        self.turns[thread, turn] = time, selected
                    continue
                if kind not in (kinds[0], kinds[4]):
                    continue
                if not valid:
                    self.events[provider]["invalid_event_payloads"] += 1
                if kind == kinds[0]:
                    pending[thread] = model_name(raw)
                    continue
                if sid:
                    try:
                        raw_usage = obj(json.loads(raw)) if raw is not None else {}
                    except (TypeError, ValueError, RecursionError):
                        raw_usage = {}
                        self.events[provider]["invalid_event_payloads"] += 1
                    family = "codex" if provider.endswith("codex") else "claude"
                    self.snapshots[key].append((
                        time, thread, turn, usage(raw_usage.get("total"), family, bb=True),
                        usage(raw_usage.get("last"), family, bb=True),
                    ))
        return lineage


def provider_roots(home, bb_dir, use_env, stats):
    codex, claude = {home / ".codex"}, {home / ".claude"}
    machines = home / ".bb-machines"
    try:
        machine_dirs = list(machines.iterdir()) if machines.is_dir() else []
    except OSError:
        machine_dirs = []
        stats["discovery_errors"] += 1
    plugins = ("litellm", "provider-codex", "provider-claude-code")
    for root in [home, *machine_dirs, *(bb_dir / "plugins" / name / "host-data" for name in plugins)]:
        try:
            for child in root.iterdir():
                if child.name.startswith(".") and child.is_dir():
                    if (child / "sessions").is_dir() and (child / "archived_sessions").is_dir():
                        codex.add(child.resolve())
                    if "claude" in child.name.lower() and (child / "projects").is_dir():
                        claude.add(child.resolve())
        except (FileNotFoundError, NotADirectoryError):
            continue
        except (OSError, RuntimeError):
            stats["discovery_errors"] += 1
    for variable, roots in (("CODEX_HOME", codex), ("CLAUDE_CONFIG_DIR", claude)):
        if use_env and os.environ.get(variable):
            try:
                roots.add(Path(os.environ[variable]).expanduser().resolve())
            except (OSError, RuntimeError, ValueError):
                stats["discovery_errors"] += 1
    return codex, claude


def telemetry_paths(roots, folders, matches, stats):
    paths = set()

    def count_error(_):
        stats["directory_read_errors"] += 1

    for root in sorted(roots):
        for folder in folders:
            directory = root / folder
            try:
                if not directory.is_dir():
                    continue
            except OSError:
                stats["directory_read_errors"] += 1
                continue
            stats["directories_found"] += 1
            for base, _, names in os.walk(directory, onerror=count_error):
                for name in names:
                    if not matches(name):
                        continue
                    try:
                        path = (Path(base) / name).resolve()
                        if path.is_file():
                            paths.add(path)
                    except (OSError, RuntimeError):
                        stats["unreadable_files"] += 1
    return paths


@dataclass(frozen=True)
class Record:
    provider: str
    model: str | None
    sid: str | None
    time: datetime
    tokens: tuple
    source: str
    tier: str | None = None
    ttl: tuple = (0, 0)


def codex_provider(sid, route, identity, index):
    if not identifier(route) and sid in index:
        route = index[sid][2]
    if (identifier(route) and "litellm" in route.lower()) or "litellm-codex" in identity.get(sid, ()):
        return "litellm-codex"
    return "codex"


def parse_codex(path, window, identity, index, stats):
    sid = route = turn = previous = prior_time = None
    session_start = None
    inherited = False
    seen_response = False
    contexts = {}
    response_models = defaultdict(set)
    turn_starts = {}
    turn_ends = {}
    explicit = []
    legacy = []
    for event in json_lines(path, stats):
        kind = event.get("type")
        if kind not in ("session_meta", "turn_context", "token_usage_record", "event_msg"):
            continue
        data = obj(event.get("payload"))
        action = data.get("type")
        if kind == "event_msg" and action not in ("task_started", "task_complete", "turn_aborted", "token_count"):
            continue
        time = timestamp(event.get("timestamp"))
        if kind == "session_meta":
            sid = identifier(data.get("id")) or identifier(data.get("session_id"))
            session_start = time
            route = data.get("model_provider")
            inherited = bool(data.get("forked_from_id") or data.get("history_base") or data.get("parent_thread_id"))
        elif kind == "turn_context":
            context_turn = identifier(data.get("turn_id"))
            if context_turn:
                contexts[context_turn] = model_name(data.get("model")), service_tier(data.get("service_tier"))
        elif kind == "token_usage_record":
            seen_response = True
            tokens = usage(data.get("usage"), "codex")
            response = identifier(data.get("response_id"))
            response_turn = identifier(data.get("turn_id"))
            name = model_name(data.get("model"))
            if name and response_turn:
                response_models[response_turn].add(name)
            if tokens is not None and response and time is not None:
                explicit.append((response, time, identifier(data.get("thread_id")) or identifier(data.get("session_id")) or sid,
                                 response_turn, name, service_tier(data.get("service_tier")), tokens))
            elif window.includes(time) or time is None:
                stats["invalid_response_usage_id_or_timestamp"] += 1
        elif action == "task_started":
            turn = identifier(data.get("turn_id"))
            if turn and time is not None:
                turn_starts[turn] = time
        elif action in ("task_complete", "turn_aborted"):
            done = identifier(data.get("turn_id")) or turn
            if done and time is not None:
                turn_ends[done] = time
        elif not seen_response:
            info = obj(data.get("info"))
            total = usage(info.get("total_token_usage"), "codex")
            last = usage(info.get("last_token_usage"), "codex")
            if total is None or time is None:
                continue
            if (window.includes(time) and last is not None
                    and last[-1] > 0 and delta(total, previous or ZERO) == last):
                legacy.append((time, turn, total, last, prior_time))
            previous, prior_time = total, time

    inherited = inherited or (sid in index and index[sid][4])
    provider = codex_provider(sid, route, identity, index)
    responses = []
    for key, time, record_sid, record_turn, name, tier, tokens in explicit:
        context_name, context_tier = contexts.get(record_turn, (None, None))
        attribution = "response_model"
        if not name and context_name:
            name, attribution = context_name, "same_turn_context"
        elif not name and len(response_models[record_turn]) == 1:
            name, attribution = next(iter(response_models[record_turn])), "unanimous_same_turn_response_model"
        elif not name:
            attribution = "unknown_model"
        record = Record(provider, name, record_sid, time, tokens, "native_codex_response", tier or context_tier)
        crosses = ((record_turn in turn_starts and turn_starts[record_turn] < window.start)
                   or (record_turn in turn_ends and turn_ends[record_turn] >= window.end))
        responses.append((key, record, sid is not None and record_sid == sid and not inherited,
                          attribution, (record_sid, record_turn) if crosses else None))
    snapshots = []
    if sid and not seen_response and not inherited:
        for time, legacy_turn, total, last, prior in legacy:
            if (prior is None and (not window.includes(session_start) or session_start > time)) or (
                prior is not None and prior < window.start and not window.includes(turn_starts.get(legacy_turn))
            ):
                stats["legacy_ambiguous_baseline"] += 1
                continue
            name, tier = contexts.get(legacy_turn, (None, None))
            snapshots.append(((sid, legacy_turn, time, total),
                              Record(provider, name, sid, time, last, "native_codex_legacy_snapshot_delta", tier)))
    return sid, inherited, any(window.includes(row[1]) for row in explicit), seen_response, responses, snapshots


def claude_ttl(raw, write_count):
    details = obj(raw.get("cache_creation"))
    buckets = [details.get(key, 0) for key in ("ephemeral_5m_input_tokens", "ephemeral_1h_input_tokens")]
    five, hour = (value if type(value) is int and value >= 0 else 0 for value in buckets)
    return (five, hour) if five + hour <= write_count else (0, 0)


def parse_claude(path, window, identity, stats):
    requests, answered, inherited = set(), set(), set()
    messages = []
    for event in json_lines(path, stats):
        kind = event.get("type")
        if kind not in ("api-request", "assistant"):
            continue
        sid = identifier(event.get("sessionId"))
        time = timestamp(event.get("timestamp"))
        if not sid or time is None:
            continue
        if event.get("forkedFromSessionId") or event.get("parentSessionId"):
            inherited.add(sid)
        if kind == "api-request":
            if window.includes(time) and (request_id := identifier(event.get("id"))):
                requests.add(request_id)
            continue
        message = obj(event.get("message"))
        if message.get("model") == "<synthetic>" or event.get("isApiErrorMessage"):
            if window.includes(time):
                stats["synthetic_or_error_rows_skipped"] += 1
            continue
        ref = identifier(event.get("requestRef")) or identifier(event.get("requestId"))
        mid = identifier(message.get("id"))
        raw = obj(message.get("usage"))
        tokens = usage(raw, "claude")
        if tokens is None or not (mid or ref):
            if window.includes(time):
                stats["assistant_rows_without_usable_usage_or_id"] += 1
            continue
        if ref:
            answered.add(ref)
        name = model_name(message.get("model")) or model_name(event.get("requestedModel"))
        routes = identity.get(sid, ())
        provider = "litellm-claude-code" if ("litellm-claude-code" in routes or (
            "claude-code" not in routes and name and name.startswith("01 Top - ")
        )) else "claude-code"
        tier = service_tier(raw.get("service_tier"), message.get("service_tier"), event.get("serviceTier"))
        record = Record(provider, name, sid, time, tokens, "native_claude_assistant_message",
                        tier, claude_ttl(raw, tokens[2]))
        messages.append((mid, ref, record, message.get("stop_reason") is not None))
    return requests, answered, inherited, messages


class Totals:
    def __init__(self):
        self.models = defaultdict(Counter)
        self.context = defaultdict(Counter)
        self.ttl = defaultdict(Counter)
        self.service = defaultdict(Counter)
        self.native = defaultdict(Counter)
        self.exact = Counter()
        self.bb = Counter()

    def add(self, record):
        provider, name = record.provider, record.model or "<unknown>"
        counts = dict(zip(FIELDS, record.tokens))
        self.models[provider, name].update(counts)
        detailed = {**counts, "records": 1}
        self.service[provider, name, record.tier or "unknown"].update(detailed)
        if provider.endswith("codex"):
            context = "unknown"
            if record.source == "native_codex_response":
                context = "long" if sum(record.tokens[:3]) > THRESHOLD else "short"
                if provider == "litellm-codex" and name.lower().startswith((
                    "01 top - anthropic - ", "anthropic/", "claude-"
                )):
                    context = "non_openai"
            self.context[provider, name, context].update(detailed)
        else:
            five, hour = record.ttl
            unknown = record.tokens[2] - five - hour
            self.ttl[provider, name].update({
                "cache_write_5_minute_tokens_reported": five,
                "cache_write_1_hour_tokens_reported": hour,
                "cache_write_duration_unknown_tokens": unknown,
                "messages_with_unallocated_cache_writes": int(
                    unknown > 0 and record.source == "native_claude_assistant_message"
                ),
            })
        if record.source.startswith("native_"):
            self.native[provider, record.sid].update(counts)
        else:
            self.bb.update(counts)
        if record.source in ("native_codex_response", "native_claude_assistant_message"):
            self.exact.update(counts)

    def report(self, window, coverage):
        def rows(mapping, labels):
            return [dict(zip(labels, key)) | dict(vals) for key, vals in sorted(mapping.items())]

        labels = ("provider", "model")
        by_model = rows(self.models, labels)
        return {
            "window": window.as_dict(),
            "observed_totals": {field: sum(row[field] for row in by_model) for field in FIELDS},
            "exact_native_request_totals": {field: self.exact[field] for field in FIELDS},
            "bb_checkpoint_totals": {field: self.bb[field] for field in FIELDS},
            "by_model": by_model,
            "codex_input_context": {
                "long_threshold_exclusive_input_tokens": THRESHOLD,
                "classification": "Short and long classify native Codex responses by total input tokens. "
                                  "Explicit Anthropic deployments use non_openai. Checkpoints use unknown.",
                "by_model": rows(self.context, (*labels, "input_context")),
            },
            "claude_cache_write_duration_by_model": rows(self.ttl, labels),
            "by_model_and_service_tier": rows(self.service, (*labels, "service_tier")),
            "coverage": coverage,
        }


def collect_codex(paths, window, bb, index, totals, stats, native_seen, inherited):
    responses = {}
    legacy = {}
    modern_sessions = set()
    crossing = set()
    for path in sorted(paths):
        try:
            sid, copied, in_period, modern, records, snapshots = parse_codex(
                path, window, bb.identity, index, stats
            )
            stats["files_read"] += 1
        except (OSError, UnreadableArchive):
            stats["unreadable_files"] += 1
            continue
        if sid and copied:
            inherited.add(sid)
        if sid and in_period:
            native_seen.add(("codex", sid))
        if sid and modern:
            modern_sessions.add(sid)
        for key, record, original, attribution, crosses in records:
            if record.sid and window.includes(record.time):
                native_seen.add(("codex", record.sid))
            previous = responses.get(key)
            if previous:
                old = previous[0]
                if window.includes(record.time) or window.includes(old.time):
                    stats["duplicate_response_ids"] += 1
                    stats["conflicting_duplicate_usage"] += record.tokens != old.tokens
                if (original, window.end - record.time, bool(record.model)) <= (
                    previous[1], window.end - old.time, bool(old.model)
                ):
                    continue
            responses[key] = record, original, attribution, crosses
        for key, snapshot in snapshots:
            legacy.setdefault(key, snapshot)

    for record, _, attribution, crosses in responses.values():
        if window.includes(record.time):
            totals.add(record)
            stats[attribution] += 1
            if crosses:
                crossing.add(crosses)
    for snapshot in legacy.values():
        if snapshot.sid not in modern_sessions and snapshot.sid not in inherited:
            totals.add(snapshot)
            native_seen.add(("codex", snapshot.sid))
    return len(crossing)


def collect_claude(paths, window, bb, totals, stats, native_seen, inherited):
    requests, answered = set(), set()
    aliases = defaultdict(set)
    messages = {}
    missing_ids = []

    def remember(key, record, terminal):
        if old := messages.get(key):
            if window.includes(record.time) or window.includes(old[0].time):
                stats["duplicate_assistant_blocks"] += 1
                stats["conflicting_duplicate_usage"] += record.tokens != old[0].tokens
            if (terminal, record.tokens[-1], window.end - record.time) <= (
                old[1], old[0].tokens[-1], window.end - old[0].time
            ):
                return
        messages[key] = record, terminal

    for path in sorted(paths):
        try:
            request_ids, linked_ids, forks, records = parse_claude(path, window, bb.identity, stats)
            stats["files_read"] += 1
        except (OSError, UnreadableArchive):
            stats["unreadable_files"] += 1
            continue
        requests.update(request_ids)
        answered.update(linked_ids)
        inherited.update(forks)
        for mid, ref, record, terminal in records:
            if window.includes(record.time):
                native_seen.add(("claude", record.sid))
            if mid:
                if ref:
                    aliases[ref].add(mid)
                remember(("message", mid), record, terminal)
            else:
                missing_ids.append((ref, record, terminal))
    for ref, record, terminal in missing_ids:
        known = aliases[ref]
        if len(known) > 1:
            if window.includes(record.time):
                stats["ambiguous_request_references"] += 1
            continue
        key = ("message", next(iter(known))) if known else ("request", ref)
        remember(key, record, terminal)

    for record, _ in messages.values():
        if window.includes(record.time):
            totals.add(record)
    return len(requests - answered)


def reconcile(bb, window, totals, index, native_seen, inherited):
    result = defaultdict(Counter)
    for (provider, sid), sequence in bb.snapshots.items():
        sequence.sort(key=lambda row: row[0])
        time, thread, turn, total, last = sequence[-1]
        if not window.includes(time):
            continue
        counts = result[provider]
        family = "codex" if provider.endswith("codex") else "claude"
        if total is None or total[-1] == 0:
            counts["invalid_or_zero_snapshot"] += 1
            continue
        observed = totals.native.get((provider, sid))
        if observed:
            tag = "native_interval_matches_latest_bb_total"
            if observed["total_tokens"] > total[-1]:
                tag = "native_interval_exceeds_latest_bb_total"
            elif observed["total_tokens"] < total[-1]:
                tag = "latest_bb_total_exceeds_native_interval"
            counts[tag] += 1
            continue
        if (family, sid) in native_seen:
            counts["bb_snapshot_excluded_native_record_seen"] += 1
            continue
        if len(bb.identity[sid].intersection(
            {"codex", "litellm-codex"} if family == "codex" else {"claude-code", "litellm-claude-code"}
        )) > 1:
            counts["bb_snapshot_excluded_ambiguous_provider"] += 1
            continue
        _, created, copied = bb.threads[thread]
        baseline = index.get(sid) if family == "codex" else None
        indexed_start, _, _, indexed_model, indexed_copy = baseline or (None, None, None, None, False)
        if copied or indexed_copy or sid in inherited:
            counts["bb_snapshot_excluded_inherited"] += 1
            continue
        start, selected_model = bb.turns.get((thread, turn), (None, None))
        models = bb.models[provider, sid]
        name = next(iter(models)) if len(models) == 1 else selected_model or indexed_model
        session_start = indexed_start or created
        if window.includes(session_start) and session_start <= bb.first[provider, sid] <= time:
            if len(models) > 1:
                name = "<mixed_or_unknown_models>"
            totals.add(Record(provider, name, sid, time, total, "bb_retained_session_snapshot"))
            counts["bb_session_snapshot_counted"] += 1
        elif (window.includes(start) and start <= time and last and last[-1] > 0
              and len(sequence) > 1 and sequence[-2][1] == thread
              and sequence[-2][0] < start and sequence[-2][3] is not None
              and delta(total, sequence[-2][3]) == last):
            totals.add(Record(provider, name, sid, time, last, "bb_retained_last_usage"))
            counts["bb_last_usage_only_counted"] += 1
        else:
            counts["bb_snapshot_excluded_ambiguous_baseline"] += 1
    return {provider: dict(counts) for provider, counts in sorted(result.items())}


def source_status(stats):
    issues = sum(stats[key] for key in (
        "unreadable_files", "directory_read_errors", "invalid_json_lines", "oversized_json_lines",
        "indexes_unavailable", "invalid_response_usage_id_or_timestamp",
    ))
    if (not stats["directories_found"] and not stats["files_found"]) or (
        stats["files_found"] and not stats["files_read"]
    ):
        return "unavailable"
    return "partial" if issues else "ok"


def collect(window, home, bb_dir, use_env=False):
    coverage = {}
    discovery, codex, claude = Counter(), Counter(), Counter()
    cx_roots, cl_roots = provider_roots(home, bb_dir, use_env, discovery)
    index = codex_index(cx_roots, codex)
    codex_paths = telemetry_paths(cx_roots, ("sessions", "archived_sessions"), ROLLOUT_NAME.fullmatch, codex)
    for _, rollout, _, _, _ in index.values():
        if isinstance(rollout, str) and rollout:
            try:
                path = Path(rollout)
                if ROLLOUT_NAME.fullmatch(path.name) and path.is_file():
                    resolved = path.resolve()
                    if resolved.is_relative_to(home) or any(resolved.is_relative_to(root) for root in cx_roots):
                        codex_paths.add(resolved)
            except (OSError, ValueError, RuntimeError):
                codex["unreadable_files"] += 1
    claude_paths = telemetry_paths(
        cl_roots, ("projects",), lambda name: name.endswith((".jsonl", ".jsonl.zst")), claude
    )
    codex["files_found"] = len(codex_paths)
    claude["files_found"] = len(claude_paths)

    bb = BBHistory()
    try:
        lineage = bb.read(bb_dir / "bb.db", window)
        bb_status = "ok" if lineage and not any(c["invalid_event_payloads"] for c in bb.events.values()) else "partial"
    except (OSError, sqlite3.Error, ValueError):
        bb, bb_status = BBHistory(), "unavailable"

    totals, native_seen, inherited = Totals(), set(), set()
    crossing = collect_codex(codex_paths, window, bb, index, totals, codex, native_seen, inherited)
    unlinked = collect_claude(claude_paths, window, bb, totals, claude, native_seen, inherited)
    snapshots = reconcile(bb, window, totals, index, native_seen, inherited)
    coverage.update({
        "sources": {
            "codex": {"status": source_status(codex), "locations": ["sessions", "archived_sessions", "state_5.sqlite"],
                      "roots": len(cx_roots), **codex},
            "claude": {"status": source_status(claude), "locations": ["projects"], "roots": len(cl_roots), **claude},
            "bb": {"status": bb_status, "location": "bb.db", "schema": "threads/events"},
        },
        "root_discovery_errors": discovery["discovery_errors"],
        "codex_rollout_paths_found": len(codex_paths),
        "claude_transcript_paths_found": len(claude_paths),
        "codex_turns_crossing_window_boundaries_with_counted_responses": crossing,
        "codex_response_model_attribution": {key: codex[key] for key in (
            "response_model", "same_turn_context", "unanimous_same_turn_response_model", "unknown_model"
        ) if codex[key]},
        "claude_request_rows_without_linked_assistant_message": unlinked,
        "bb_fallback_used": bool(totals.bb),
        "bb_snapshot_reconciliation": snapshots,
        "bb_providers": {
            provider: {
                "threads_with_turn_or_usage_events": len(threads),
                "native_session_ids_with_turn_or_usage_events": len(bb.active_ids[provider]),
                "session_ids_with_native_usage": sum((provider, sid) in totals.native for sid in bb.active_ids[provider]),
                "session_ids_with_retained_bb_snapshots": sum(
                    p == provider and window.includes(seq[-1][0]) for (p, _), seq in bb.snapshots.items()
                ),
                "session_ids_without_usage_records": sum(
                    (provider, sid) not in totals.native and (provider, sid) not in bb.snapshots
                    for sid in bb.active_ids[provider]
                ),
                "started_turn_events": bb.events[provider]["turn/started"],
                "completed_turn_events": bb.events[provider]["turn/completed"],
                "token_snapshot_events": bb.events[provider]["thread/tokenUsage/updated"],
            } for provider, threads in sorted(bb.active.items())
        },
    })
    return totals.report(window, coverage)


class Arguments(argparse.ArgumentParser):
    def error(self, message):
        raise ValueError("invalid collector arguments")


def main():
    parser = Arguments(description="Emit compact JSON for observed local token usage.")
    parser.add_argument("--days", type=int, default=30, help="window length in 24-hour days (1-366)")
    parser.add_argument("--end", help="exclusive ISO date-time, defaults to now (naive timestamps use UTC)")
    parser.add_argument("--home", type=Path, help="alternate home, ignoring provider home environment overrides")
    parser.add_argument("--bb-data-dir", type=Path, help="directory containing bb.db, defaults to HOME/.bb")
    try:
        args = parser.parse_args()
        if not 1 <= args.days <= 366:
            raise ValueError
        if args.end is not None and not re.match(r"^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}", args.end):
            raise ValueError
        end = datetime.fromisoformat(args.end.replace("Z", "+00:00")) if args.end is not None else datetime.now(UTC)
        end = end.replace(tzinfo=end.tzinfo or UTC)
        start = end.astimezone(UTC) - timedelta(days=args.days)
        home = (args.home or Path.home()).expanduser().resolve()
        bb_dir = (args.bb_data_dir or home / ".bb").expanduser().resolve()
    except (ValueError, OverflowError, OSError, RuntimeError):
        print('{"error":"invalid collector arguments"}')
        return 2
    try:
        report = collect(Window(start, end), home, bb_dir, use_env=args.home is None)
        print(json.dumps(report, separators=(",", ":"), ensure_ascii=True))
    except Exception:
        print('{"error":"local usage collection failed"}')
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
