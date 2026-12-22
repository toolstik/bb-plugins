import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import unittest


HERE = Path(__file__).resolve().parent
CLI = HERE / "collector.py"
END = "2026-04-02T00:00:00.000001Z"
BEFORE = "2026-04-01T00:00:00Z"
START = "2026-04-01T00:00:00.000001Z"
INSIDE = "2026-04-01T02:00:00Z"


def event(kind, data, time=INSIDE):
    return {"type": kind, "payload": data, "timestamp": time}


def response(key, sid, time=INSIDE, count=9, name="gpt-test"):
    return event("token_usage_record", {
        "response_id": key, "thread_id": sid, "turn_id": "t", "model": name,
        "service_tier": "priority", "usage": {
            "input_tokens": count, "cached_input_tokens": 2, "output_tokens": 1,
            "reasoning_output_tokens": 1, "total_tokens": count + 1,
        },
    }, time)


def claude(mid, count, time=INSIDE, terminal=True, ref="req"):
    return {
        "type": "assistant", "timestamp": time, "sessionId": "claude-native",
        "requestId": ref, "message": {
            "model": "claude-test", "id": mid, "stop_reason": "end_turn" if terminal else None,
            "usage": {"input_tokens": 2, "output_tokens": count, "cache_creation_input_tokens": 10,
                      "cache_creation": {"ephemeral_5m_input_tokens": 4, "ephemeral_1h_input_tokens": 3}},
        },
    }


class CollectorTests(unittest.TestCase):
    def setUp(self):
        fixture = tempfile.TemporaryDirectory(dir=HERE)
        self.addCleanup(fixture.cleanup)
        self.home = Path(fixture.name)
        self.bb_dir = self.home / "custom-bb"

    def put(self, path, records, compressed=False):
        path = self.home / path
        path.parent.mkdir(parents=True, exist_ok=True)
        content = "".join(json.dumps(record) + "\n" for record in records).encode()
        if compressed:
            content = subprocess.run(["zstd", "-qc"], input=content, check=True, capture_output=True).stdout
        path.write_bytes(content)
        return path

    def collect(self, *args, env=None):
        return subprocess.run([
            sys.executable, "-I", "-B", str(CLI), "--home", str(self.home),
            "--bb-data-dir", str(self.bb_dir), "--days", "1", "--end", END, *args,
        ], env=env, check=True, capture_output=True, text=True)

    def test_exact_boundary_fork_dedup_and_context_tiers(self):
        self.put(".codex/sessions/rollout-one.jsonl", [
            event("session_meta", {"id": "original"}, BEFORE),
            event("turn_context", {"turn_id": "t", "model": "gpt-context"}),
            response("copied-from-before", "original", BEFORE),
            response("at-start", "original", START, 272000, None),
            response("long", "original", INSIDE, 272001),
            response("last-microsecond", "original", "2026-04-02T00:00:00Z"),
            response("at-end", "original", END),
        ])
        self.put(".codex/archived_sessions/rollout-fork.jsonl", [
            event("session_meta", {"id": "fork", "forked_from_id": "original"}),
            response("copied-from-before", "original"),
            response("long", "original", count=272001),
            response("fork-request", "fork"),
        ])
        result = self.collect()
        report = json.loads(result.stdout)
        self.assertEqual(report["observed_totals"]["total_tokens"], 544023)
        self.assertEqual(report["window"]["start_utc"], START.replace("Z", "+00:00"))
        tiers = {(row["model"], row["input_context"]): row["records"]
                 for row in report["codex_input_context"]["by_model"]}
        self.assertEqual(tiers, {("gpt-context", "short"): 1, ("gpt-test", "short"): 2, ("gpt-test", "long"): 1})
        self.assertEqual({r["service_tier"] for r in report["by_model_and_service_tier"]}, {"priority"})
        self.assertEqual(report["coverage"]["sources"]["codex"]["duplicate_response_ids"], 2)
        self.assertEqual(report["coverage"]["sources"]["claude"]["status"], "unavailable")
        self.assertEqual(result.stderr, "")

    def test_litellm_routing_without_bb_keeps_non_openai_deployment(self):
        name = "01 Top - Anthropic - Claude Test"
        self.put(".codex/sessions/rollout-litellm.jsonl", [
            event("session_meta", {"id": "gateway", "model_provider": "corporate-litellm"}),
            response("gateway", "gateway", name=name),
        ])
        report = json.loads(self.collect().stdout)
        context, = report["codex_input_context"]["by_model"]
        self.assertEqual((context["provider"], context["model"], context["input_context"]),
                         ("litellm-codex", name, "non_openai"))

    def test_legacy_counter_requires_noninherited_baseline_and_yields_to_native(self):
        counter = {"input_tokens": 12, "output_tokens": 1}
        snapshot = event("event_msg", {"type": "token_count", "info": {
            "total_token_usage": counter, "last_token_usage": counter,
        }})
        for sid, created, lineage in (
            ("legacy", START, {}), ("old", BEFORE, {}), ("modern", START, {}),
            ("fork", START, {"forked_from_id": "legacy"}),
        ):
            self.put(f".codex/archived_sessions/rollout-{sid}.jsonl", [
                event("session_meta", {"id": sid, **lineage}, created),
                event("event_msg", {"type": "task_started", "turn_id": "t"}),
                event("turn_context", {"turn_id": "t", "model": "gpt-test"}),
                snapshot,
            ])
        self.put(".codex/sessions/rollout-modern.jsonl", [
            event("session_meta", {"id": "modern"}, START), response("native", "modern"),
        ])
        report = json.loads(self.collect().stdout)
        self.assertEqual(report["observed_totals"]["total_tokens"], 23)
        self.assertEqual(report["exact_native_request_totals"]["total_tokens"], 10)
        self.assertEqual({c["input_context"] for c in report["codex_input_context"]["by_model"]},
                         {"short", "unknown"})

    def test_claude_terminal_dedup_ttl_and_independent_metadata_failure(self):
        self.bb_dir.mkdir()
        (self.bb_dir / "bb.db").write_text("ignored-fixture-marker")
        self.put(".claude/projects/one.jsonl", [
            claude("message", 12, START, terminal=False), claude("message", 8),
            claude(None, 7), claude("excluded", 2, END, ref="unrelated"),
            {"type": "user", "message": "ignored-fixture-marker"},
        ])
        result = self.collect()
        report = json.loads(result.stdout)
        self.assertEqual(report["observed_totals"]["total_tokens"], 20)
        self.assertEqual(report["coverage"]["sources"]["bb"]["status"], "unavailable")
        self.assertEqual(report["coverage"]["sources"]["claude"]["status"], "ok")
        row, = report["claude_cache_write_duration_by_model"]
        self.assertEqual(row["cache_write_5_minute_tokens_reported"], 4)
        self.assertEqual(row["cache_write_1_hour_tokens_reported"], 3)
        self.assertEqual(row["cache_write_duration_unknown_tokens"], 3)
        self.assertNotIn("ignored-fixture-marker", result.stdout + result.stderr)
        self.assertNotIn(str(self.home), result.stdout + result.stderr)

    @unittest.skipUnless(shutil.which("zstd"), "requires the zstd executable")
    def test_stream_archives_discard_corrupt_files_and_keep_other_provider(self):
        records = [event("session_meta", {"id": "archived"}), response("archive", "archived")]
        first = self.put(".codex/archived_sessions/rollout-good.jsonl.zst", records, compressed=True)
        self.put(".codex/archived_sessions/rollout-bad.jsonl.zst", [
            event("session_meta", {"id": "corrupt"}), response("corrupt-request", "corrupt"),
        ], compressed=True)
        broken = first.with_name("rollout-bad.jsonl.zst")
        with broken.open("ab") as stream:
            stream.write(b"ignored-fixture-marker")
        self.put(".claude/projects/one.jsonl", [claude("native", 1)])
        self.put(".claude/projects/two.jsonl.zst", [claude("native", 1)], compressed=True)
        report = json.loads(self.collect().stdout)
        self.assertEqual(report["observed_totals"]["total_tokens"], 23)
        self.assertEqual(report["coverage"]["sources"]["codex"]["zstd_failed_archives"], 1)
        self.assertEqual(report["coverage"]["sources"]["codex"]["status"], "partial")
        self.assertEqual(report["coverage"]["sources"]["claude"]["zstd_archives_scanned"], 1)
        missing = json.loads(self.collect(env={**os.environ, "PATH": str(self.home)}).stdout)
        self.assertEqual(missing["observed_totals"]["total_tokens"], 13)
        self.assertEqual(missing["coverage"]["sources"]["codex"]["zstd_unavailable"], 2)
        self.assertEqual(missing["coverage"]["sources"]["claude"]["status"], "partial")

    def test_bb_snapshot_requires_fresh_or_proven_baseline_without_native_usage(self):
        self.bb_dir.mkdir()
        db = self.bb_dir / "bb.db"
        lo = 1775001600000
        self.put(".codex/sessions/rollout-native.jsonl", [
            event("session_meta", {"id": "native"}), response("native", "native"),
        ])
        with sqlite3.connect(db) as conn:
            conn.executescript("""
                CREATE TABLE threads (id, provider_id, created_at, origin_kind, source_thread_id, parent_thread_id);
                CREATE TABLE events (thread_id, provider_thread_id, turn_id, type, created_at, data, sequence);
            """)
            for thread, created, origin, source in (
                ("fresh", lo + 1, None, None), ("fork", lo + 1, "fork", "fresh"),
                ("native", lo + 1, None, None), ("old", lo - 100, None, None),
                ("proven-delta", lo - 100, None, None),
            ):
                conn.execute("INSERT INTO threads VALUES (?, 'codex', ?, ?, ?, NULL)",
                             (thread, created, origin, source))
                conn.execute("INSERT INTO events VALUES (?, ?, 't', 'client/turn/requested', ?, ?, 1)",
                             (thread, thread, lo + 1, '{"execution":{"model":"gpt-test"}}'))
                conn.execute("INSERT INTO events VALUES (?, ?, 't', 'turn/started', ?, NULL, 3)",
                             (thread, thread, lo + 3))
                payload = {"tokenUsage": {"total": {"inputTokens": 20, "outputTokens": 5},
                                          "last": {"inputTokens": 4, "outputTokens": 1}}}
                conn.execute("INSERT INTO events VALUES (?, ?, 't', 'thread/tokenUsage/updated', ?, ?, 4)",
                             (thread, thread, lo + 4, json.dumps(payload)))
            conn.execute("""INSERT INTO events VALUES ('proven-delta', 'proven-delta', 'prev',
                'thread/tokenUsage/updated', ?, ?, 2)""", (lo + 2, json.dumps({
                    "tokenUsage": {"total": {"inputTokens": 16, "outputTokens": 4}}
                })))
        before = db.read_bytes()
        report = json.loads(self.collect().stdout)
        self.assertEqual(report["observed_totals"]["total_tokens"], 40)
        self.assertEqual(report["bb_checkpoint_totals"]["total_tokens"], 30)
        reconcile = report["coverage"]["bb_snapshot_reconciliation"]["codex"]
        self.assertEqual(reconcile["bb_snapshot_excluded_inherited"], 1)
        self.assertEqual(reconcile["bb_snapshot_excluded_ambiguous_baseline"], 1)
        self.assertEqual(reconcile["bb_session_snapshot_counted"], 1)
        self.assertEqual(reconcile["bb_last_usage_only_counted"], 1)
        self.assertEqual(db.read_bytes(), before)
        self.assertEqual(list(self.bb_dir.iterdir()), [db])


if __name__ == "__main__":
    unittest.main()
