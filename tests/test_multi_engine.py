"""Stdlib-only tests for the multi-engine dashboard backend."""
import copy
import http.client
import json
import os
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
import dash  # noqa: E402


def start_server(handler):
    server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    server.daemon_threads = True
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, thread


def stop_server(server, thread):
    server.shutdown()
    server.server_close()
    thread.join(timeout=3)


def get_json(server, path):
    conn = http.client.HTTPConnection("127.0.0.1", server.server_port, timeout=5)
    try:
        conn.request("GET", path)
        response = conn.getresponse()
        body = response.read()
        return response.status, response.getheader("Content-Type"), json.loads(body)
    finally:
        conn.close()


def read_sse_until(server, path, predicate):
    """Read SSE data events until predicate(item), then close the stream."""
    conn = http.client.HTTPConnection("127.0.0.1", server.server_port, timeout=5)
    events = []
    try:
        conn.request("GET", path)
        response = conn.getresponse()
        if response.status != 200:
            raise AssertionError("SSE status was %s" % response.status)
        for _ in range(80):
            line = response.readline()
            if not line:
                break
            if not line.startswith(b"data: "):
                continue
            item = json.loads(line[6:].decode("utf-8"))
            events.append(item)
            if predicate(item):
                return response, events
        raise AssertionError("expected SSE item was not received: %r" % events)
    finally:
        conn.close()


def quiet_handler(base):
    class QuietHandler(base):
        def log_message(self, fmt, *args):
            pass

    return QuietHandler


def fake_status_handler(build_id):
    class FakeStatusHandler(BaseHTTPRequestHandler):
        def do_GET(self):
            body = json.dumps({
                "identity": {"cache": {"build_id": build_id, "ignored": True}},
                "http": {"ignored": True},
                "images": [{"ignored": True}],
                "marker": build_id,
            }).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, fmt, *args):
            pass

    return FakeStatusHandler


class ConfigTest(unittest.TestCase):
    def valid_config(self):
        return {
            "default": "alpha",
            "engines": [
                {"id": "alpha", "name": "Alpha", "host": "127.0.0.1",
                 "port": 9001, "log_out": "/tmp/alpha.out", "log_err": ""},
                {"id": "beta", "name": "Beta", "host": "127.0.0.1",
                 "port": 9002, "log_out": "/tmp/beta.out", "log_err": "/tmp/beta.err"},
            ],
        }

    def test_load_config(self):
        with tempfile.TemporaryDirectory(prefix="dash-config-") as tmp:
            path = os.path.join(tmp, "engines.json")
            with open(path, "w", encoding="utf-8") as f:
                json.dump(self.valid_config(), f)
            self.assertEqual(dash.load_config(path), self.valid_config())

    def test_normalize_engine_paths_expands_user_and_preserves_empty(self):
        config = self.valid_config()
        config["engines"][0].update({
            "log_out": "~/alpha.out", "log_err": "", "record": "~/alpha.json",
        })
        config["engines"][1].update({
            "log_out": "", "log_err": "~/beta.err", "record": "",
        })

        with mock.patch.dict(os.environ, {"HOME": "/home/test"}):
            normalized = dash._normalize_engine_paths(config["engines"])

        self.assertEqual(normalized[0]["log_out"], "/home/test/alpha.out")
        self.assertEqual(normalized[0]["log_err"], "")
        self.assertEqual(normalized[0]["record"], "/home/test/alpha.json")
        self.assertEqual(normalized[1]["log_out"], "")
        self.assertEqual(normalized[1]["log_err"], "/home/test/beta.err")
        self.assertEqual(normalized[1]["record"], "")
        # Normalization must not mutate the validated config for its caller.
        self.assertEqual(config["engines"][0]["log_out"], "~/alpha.out")
        self.assertEqual(config["engines"][1]["record"], "")

    def test_validation_errors(self):
        valid = self.valid_config()
        cases = []
        empty = copy.deepcopy(valid)
        empty["engines"] = []
        cases.append(empty)
        duplicate = copy.deepcopy(valid)
        duplicate["engines"][1]["id"] = "alpha"
        cases.append(duplicate)
        missing = copy.deepcopy(valid)
        del missing["engines"][0]["log_err"]
        cases.append(missing)
        bad_default = copy.deepcopy(valid)
        bad_default["default"] = "missing"
        cases.append(bad_default)
        bad_port = copy.deepcopy(valid)
        bad_port["engines"][0]["port"] = "9001"
        cases.append(bad_port)
        for config in cases:
            with self.subTest(config=config):
                with self.assertRaises(dash.ConfigError):
                    dash.validate_config(config)


class MultiEngineStatusTest(unittest.TestCase):
    def test_status_shape_and_reduction_for_each_engine(self):
        fake_a, thread_a = start_server(fake_status_handler("build-a"))
        fake_b, thread_b = start_server(fake_status_handler("build-b"))
        dashboard = None
        dashboard_thread = None
        try:
            engines = [
                {"id": "a", "name": "Engine A", "host": "127.0.0.1",
                 "port": fake_a.server_port, "log_out": "", "log_err": ""},
                {"id": "b", "name": "Engine B", "host": "127.0.0.1",
                 "port": fake_b.server_port, "log_out": "", "log_err": ""},
            ]
            handler = quiet_handler(dash.Handler)
            handler.ENGINES = engines
            # The default is deliberately not the first config entry.
            handler.DEFAULT_ENGINE = "b"
            handler.PROXIES = {
                engine["id"]: dash.StatusProxy(host=engine["host"], port=engine["port"])
                for engine in engines
            }
            handler.TAILERS = {}
            dashboard, dashboard_thread = start_server(handler)
            with mock.patch.object(dash, "resolve_engine_version",
                                   side_effect=lambda build_id: "version-" + build_id):
                status, content_type, body = get_json(dashboard, "/api/status")
            self.assertEqual(status, 200)
            self.assertTrue(content_type.startswith("application/json"))
            self.assertEqual(set(body), {"ts", "ok", "payload", "default", "engines"})
            self.assertEqual(body["default"], "b")
            self.assertEqual([e["id"] for e in body["engines"]], ["a", "b"])
            default_entry = body["engines"][1]
            self.assertEqual(body["ok"], default_entry["ok"])
            self.assertEqual(body["payload"], default_entry["payload"])
            self.assertEqual(body["ts"], default_entry["ts"])
            for entry, build_id in zip(body["engines"], ("build-a", "build-b")):
                self.assertEqual(entry["name"], "Engine " + entry["id"].upper())
                self.assertTrue(entry["ok"])
                self.assertIsInstance(entry["ts"], float)
                payload = entry["payload"]
                self.assertEqual(payload["marker"], build_id)
                self.assertEqual(payload["engine_version"], "version-" + build_id)
                self.assertEqual(payload["identity"], {
                    "cache": {"build_id": build_id}, "stripped": True})
                self.assertNotIn("http", payload)
                self.assertNotIn("images", payload)
        finally:
            if dashboard is not None:
                stop_server(dashboard, dashboard_thread)
            stop_server(fake_a, thread_a)
            stop_server(fake_b, thread_b)

    def test_single_engine_legacy_status_shape(self):
        engine = {
            "id": "default", "name": "Splash", "host": "127.0.0.1",
            "port": 8200, "log_out": "", "log_err": "",
        }
        proxy = mock.Mock()
        proxy.fetch.return_value = {"ok": True, "payload": {"marker": "legacy"}}
        handler = quiet_handler(dash.Handler)
        handler.ENGINES = [engine]
        handler.DEFAULT_ENGINE = "default"
        handler.PROXIES = {"default": proxy}
        handler.TAILERS = {}
        dashboard, dashboard_thread = start_server(handler)
        try:
            status, _, body = get_json(dashboard, "/api/status")
            self.assertEqual(status, 200)
            self.assertEqual(set(body), {"ts", "ok", "payload", "default", "engines"})
            self.assertEqual(body["default"], "default")
            self.assertEqual(len(body["engines"]), 1)
            entry = body["engines"][0]
            self.assertEqual(body["ok"], entry["ok"])
            self.assertEqual(body["payload"], entry["payload"])
            self.assertEqual(body["ts"], entry["ts"])
            self.assertEqual(body["payload"], {"marker": "legacy"})
        finally:
            stop_server(dashboard, dashboard_thread)


class MultiEngineLogTest(unittest.TestCase):
    def test_selected_engine_receives_only_tagged_lines(self):
        with tempfile.TemporaryDirectory(prefix="dash-logs-") as tmp:
            engines = [
                {"id": "alpha", "name": "Alpha", "host": "127.0.0.1", "port": 1,
                 "log_out": os.path.join(tmp, "alpha.out.log"), "log_err": ""},
                {"id": "beta", "name": "Beta", "host": "127.0.0.1", "port": 2,
                 "log_out": os.path.join(tmp, "beta.out.log"), "log_err": ""},
            ]
            tailers = {}
            for engine in engines:
                with open(engine["log_out"], "w", encoding="utf-8") as f:
                    f.write("seed-" + engine["id"] + "\n")
                tailers[engine["id"]] = dash.start_tailer(
                    engine["log_out"], "", engine_id=engine["id"],
                    engine_name=engine["name"])

            handler = quiet_handler(dash.Handler)
            handler.ENGINES = engines
            handler.DEFAULT_ENGINE = "alpha"
            handler.PROXIES = {}
            handler.TAILERS = tailers
            server, thread = start_server(handler)
            try:
                # beta is selected explicitly even though alpha is the default.
                response, events = read_sse_until(
                    server, "/api/log?since=tail:10&engine=beta",
                    lambda item: item.get("line") == "seed-beta")
                self.assertTrue(response.getheader("Content-Type").startswith(
                    "text/event-stream"))
                self.assertTrue(events)
                for item in events:
                    self.assertEqual(item["engine"], "beta")
                    self.assertEqual(item["engine_name"], "Beta")
                self.assertEqual(events[0]["type"], "open")
                self.assertTrue(any(item.get("line") == "seed-beta" for item in events))
                self.assertFalse(any(item.get("line") == "seed-alpha" for item in events))

                # Omitting engine selects the configured default.
                _, default_events = read_sse_until(
                    server, "/api/log?since=tail:10",
                    lambda item: item.get("line") == "seed-alpha")
                self.assertTrue(all(item["engine"] == "alpha"
                                    for item in default_events))

                # An unknown id is a JSON error, not a partially-open SSE stream.
                status, content_type, error = get_json(
                    server, "/api/log?since=tail:10&engine=unknown")
                self.assertEqual(status, 400)
                self.assertTrue(content_type.startswith("application/json"))
                self.assertEqual(error["engine"], "unknown")
            finally:
                stop_server(server, thread)


if __name__ == "__main__":
    unittest.main()
