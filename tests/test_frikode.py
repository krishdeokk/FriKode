"""
Comprehensive FriKode Integration Test Suite
Tests Workspace security, Network helpers, REST API, Signaling WebSockets, and Yjs CRDT endpoints.
"""

import asyncio
import json
import os
import shutil
import tempfile
import unittest
import aiohttp
from aiohttp import web
import anyio
import y_py as Y

from frikode.network import get_local_ip_addresses, get_primary_ip, generate_session_code, normalize_host_address
from frikode.workspace import Workspace, WorkspaceSecurityError
from frikode.server import FriKodeServer


class TestFriKodeNetwork(unittest.TestCase):
    def test_ip_detection(self):
        ips = get_local_ip_addresses()
        self.assertIsInstance(ips, list)
        self.assertGreater(len(ips), 0)
        self.assertIn("ip", ips[0])

        primary = get_primary_ip()
        self.assertIsInstance(primary, str)
        self.assertTrue(len(primary) >= 7)  # At least '1.1.1.1'

    def test_session_code(self):
        code = generate_session_code()
        self.assertTrue(code.startswith("FRI-"))
        self.assertEqual(len(code), 8)  # 'FRI-' (4) + 4 chars

    def test_normalize_address(self):
        self.assertEqual(normalize_host_address("192.168.1.5"), "http://192.168.1.5:4000")
        self.assertEqual(normalize_host_address("192.168.1.5:8080"), "http://192.168.1.5:8080")
        self.assertEqual(normalize_host_address("http://10.0.0.1:4000/"), "http://10.0.0.1:4000")


class TestFriKodeWorkspace(unittest.TestCase):
    def setUp(self):
        self.test_dir = tempfile.mkdtemp()
        self.ws = Workspace(self.test_dir)

    def tearDown(self):
        shutil.rmtree(self.test_dir, ignore_errors=True)

    def test_sample_project_init(self):
        self.assertTrue(self.ws.is_empty())
        self.ws.init_sample_project()
        self.assertFalse(self.ws.is_empty())
        tree = self.ws.get_tree()
        names = [item["name"] for item in tree]
        self.assertIn("README.md", names)
        self.assertIn("main.py", names)

    def test_path_traversal_jail(self):
        self.ws.init_sample_project()
        # Relative breakout attempts
        with self.assertRaises(WorkspaceSecurityError):
            self.ws.read_file("../../etc/passwd")

        with self.assertRaises(WorkspaceSecurityError):
            self.ws.read_file("../some_file.txt")

        with self.assertRaises(WorkspaceSecurityError):
            self.ws.write_file("../escape.txt", "payload")

        with self.assertRaises(WorkspaceSecurityError):
            self.ws.delete_item("../")

    def test_file_operations(self):
        self.ws.create_file("test.py", "print('hello')")
        content, lang = self.ws.read_file("test.py")
        self.assertEqual(content, "print('hello')")
        self.assertEqual(lang, "python")

        self.ws.write_file("test.py", "print('updated')")
        content, _ = self.ws.read_file("test.py")
        self.assertEqual(content, "print('updated')")

        self.ws.rename_item("test.py", "renamed.py")
        self.assertTrue(os.path.exists(os.path.join(self.test_dir, "renamed.py")))

        self.ws.delete_item("renamed.py")
        self.assertFalse(os.path.exists(os.path.join(self.test_dir, "renamed.py")))


class TestFriKodeServerIntegration(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.test_dir = tempfile.mkdtemp()
        self.ws = Workspace(self.test_dir)
        self.ws.init_sample_project()

        self.port = 4099
        self.server = FriKodeServer(workspace_path=self.test_dir, host="127.0.0.1", port=self.port)
        
        # Start server background task
        self.runner = web.AppRunner(self.server.app)
        await self.runner.setup()
        self.site = web.TCPSite(self.runner, "127.0.0.1", self.port)
        await self.site.start()
        
        self.base_url = f"http://127.0.0.1:{self.port}"
        self.session = aiohttp.ClientSession()

    async def asyncTearDown(self):
        await self.session.close()
        await self.runner.cleanup()
        shutil.rmtree(self.test_dir, ignore_errors=True)

    async def test_api_session_and_ping(self):
        # Ping
        async with self.session.get(f"{self.base_url}/api/ping") as res:
            self.assertEqual(res.status, 200)
            data = await res.json()
            self.assertEqual(data["status"], "ok")

        # Session
        async with self.session.get(f"{self.base_url}/api/session") as res:
            self.assertEqual(res.status, 200)
            data = await res.json()
            self.assertTrue(data["session_code"].startswith("FRI-"))
            self.assertEqual(data["port"], self.port)

    async def test_file_rest_api(self):
        # List files
        async with self.session.get(f"{self.base_url}/api/files") as res:
            self.assertEqual(res.status, 200)
            data = await res.json()
            self.assertIn("tree", data)
            self.assertGreater(len(data["tree"]), 0)

        # Get file
        async with self.session.get(f"{self.base_url}/api/file?path=main.py") as res:
            self.assertEqual(res.status, 200)
            data = await res.json()
            self.assertIn("calculate_mesh_latency", data["content"])

        # Save file
        new_code = "print('Peer update test')\n"
        async with self.session.post(f"{self.base_url}/api/file/save", json={
            "path": "main.py",
            "content": new_code,
            "saved_by": "TestPeer"
        }) as res:
            self.assertEqual(res.status, 200)

        # Verify saved file
        content, _ = self.ws.read_file("main.py")
        self.assertEqual(content, new_code)

    async def test_collaboration_websocket_signaling(self):
        ws_url = f"ws://127.0.0.1:{self.port}/ws/collaboration"
        async with self.session.ws_connect(ws_url) as ws:
            # Send join
            await ws.send_json({
                "type": "join",
                "id": "peer_1",
                "name": "Sarah",
                "color": "#a855f7",
                "role": "participant"
            })

            # Receive peers_update
            msg = await ws.receive_json(timeout=3.0)
            self.assertEqual(msg["type"], "peers_update")
            peer_names = [p["name"] for p in msg["peers"]]
            self.assertIn("Sarah", peer_names)

            # File focus broadcast
            await ws.send_json({
                "type": "file_focus",
                "file": "main.py"
            })
            msg2 = await ws.receive_json(timeout=3.0)
            self.assertEqual(msg2["type"], "peers_update")
            focused = [p["active_file"] for p in msg2["peers"] if p["id"] == "peer_1"]
            self.assertEqual(focused[0], "main.py")

    async def test_join_request_approval_flow(self):
        ws_url = f"ws://127.0.0.1:{self.port}/ws/collaboration"
        # 1. Request with no host connected -> join_no_host
        async with self.session.ws_connect(ws_url) as guest_ws:
            await guest_ws.send_json({
                "type": "join_request",
                "request_id": "req_none",
                "name": "Early Guest",
                "color": "#f97316",
                "session_code": "FRI-TEST",
            })
            resp = await guest_ws.receive_json(timeout=3.0)
            self.assertEqual(resp["type"], "join_no_host")
            self.assertEqual(resp["request_id"], "req_none")

        # 2. Request with host connected -> host approves and declines
        async with self.session.ws_connect(ws_url) as host_ws, self.session.ws_connect(ws_url) as guest_ws:
            await host_ws.send_json({
                "type": "join",
                "id": "host_1",
                "name": "Host",
                "color": "#22d3ee",
                "role": "host",
            })
            await host_ws.receive_json(timeout=3.0)  # peers_update

            await guest_ws.send_json({
                "type": "join_request",
                "request_id": "req_approve",
                "name": "Alex",
                "color": "#a855f7",
                "session_code": "FRI-TEST",
            })
            incoming = await host_ws.receive_json(timeout=3.0)
            self.assertEqual(incoming["type"], "join_request")
            self.assertEqual(incoming["request_id"], "req_approve")
            self.assertEqual(incoming["name"], "Alex")

            async def recv_for_req(ws, req_id):
                while True:
                    m = await ws.receive_json(timeout=3.0)
                    if m.get("request_id") == req_id:
                        return m

            await host_ws.send_json({"type": "join_ack", "request_id": "req_approve"})
            ack = await recv_for_req(guest_ws, "req_approve")
            self.assertEqual(ack["type"], "join_ack")

            await host_ws.send_json({"type": "join_response", "request_id": "req_approve", "approved": True})
            approved = await recv_for_req(guest_ws, "req_approve")
            self.assertEqual(approved["type"], "join_approved")

            # Decline path
            await guest_ws.send_json({
                "type": "join_request",
                "request_id": "req_decline",
                "name": "Alex",
                "color": "#a855f7",
                "session_code": "FRI-TEST",
            })
            await recv_for_req(host_ws, "req_decline")
            await host_ws.send_json({"type": "join_response", "request_id": "req_decline", "approved": False})
            declined = await recv_for_req(guest_ws, "req_decline")
            self.assertEqual(declined["type"], "join_declined")

    async def test_public_url_forwarded_headers(self):
        headers = {
            "X-Forwarded-Proto": "https",
            "X-Forwarded-Host": "frikode-demo.koyeb.app"
        }
        async with self.session.get(f"{self.base_url}/api/session", headers=headers) as res:
            self.assertEqual(res.status, 200)
            data = await res.json()
            self.assertEqual(data.get("public_url"), "https://frikode-demo.koyeb.app")

    async def test_api_tunnel_endpoints(self):
        # 1. Get status
        async with self.session.get(f"{self.base_url}/api/tunnel") as res:
            self.assertEqual(res.status, 200)
            data = await res.json()
            self.assertIn("available_providers", data)

        # 2. Set custom URL
        async with self.session.post(f"{self.base_url}/api/tunnel", json={"action": "set_url", "url": "https://custom.frikode.net"}) as res:
            self.assertEqual(res.status, 200)
            data = await res.json()
            self.assertTrue(data.get("active"))
            self.assertEqual(data.get("url"), "https://custom.frikode.net")

        # 3. Stop tunnel
        async with self.session.post(f"{self.base_url}/api/tunnel", json={"action": "stop"}) as res:
            self.assertEqual(res.status, 200)
            data = await res.json()
            self.assertFalse(data.get("active"))

    async def test_blank_workspace_session_creation(self):
        blank_dir = tempfile.mkdtemp(prefix="frikode_blank_")
        try:
            async with self.session.post(
                f"{self.base_url}/api/session/create",
                json={"workspace_path": blank_dir, "init_sample": False, "template": "blank"}
            ) as res:
                self.assertEqual(res.status, 200)
                data = await res.json()
                self.assertEqual(data["status"], "ok")

            # Verify files in blank workspace: should be completely empty (zero files)
            async with self.session.get(f"{self.base_url}/api/files") as res:
                self.assertEqual(res.status, 200)
                data = await res.json()
                self.assertEqual(len(data.get("tree", [])), 0)
        finally:
            shutil.rmtree(blank_dir, ignore_errors=True)

    async def test_session_isolation_and_folder_import(self):
        # 1. Create Session 1 with folder template and custom files
        sample_files = {
            "index.js": {"path": "index.js", "name": "index.js", "is_dir": False, "size": 30, "content": "console.log('hello session 1');"},
            "src/utils.js": {"path": "src/utils.js", "name": "utils.js", "is_dir": False, "size": 45, "content": "export const add = (a, b) => a + b;"},
        }
        async with self.session.post(
            f"{self.base_url}/api/session/create",
            json={"workspace_path": "FolderApp", "init_sample": False, "template": "folder", "files": sample_files}
        ) as res:
            self.assertEqual(res.status, 200)
            data1 = await res.json()
            code1 = data1["session_code"]
            self.assertTrue(code1.startswith("FRI-"))

        # Verify Session 1 files
        async with self.session.get(f"{self.base_url}/api/files", headers={"X-Session-Code": code1}) as res:
            self.assertEqual(res.status, 200)
            tree1 = (await res.json()).get("tree", [])
            names1 = [item["name"] for item in tree1]
            self.assertIn("index.js", names1)
            self.assertIn("src", names1)

        # 2. Create Session 2 as completely blank
        async with self.session.post(
            f"{self.base_url}/api/session/create",
            json={"workspace_path": "BlankApp", "init_sample": False, "template": "blank"}
        ) as res:
            self.assertEqual(res.status, 200)
            data2 = await res.json()
            code2 = data2["session_code"]
            self.assertNotEqual(code1, code2)

        # Verify Session 2 files: MUST be empty and MUST NOT contain Session 1's folder/files
        async with self.session.get(f"{self.base_url}/api/files", headers={"X-Session-Code": code2}) as res:
            self.assertEqual(res.status, 200)
            tree2 = (await res.json()).get("tree", [])
            self.assertEqual(len(tree2), 0)

        # Verify Session 1 files STILL remain strictly in Session 1
        async with self.session.get(f"{self.base_url}/api/files", headers={"X-Session-Code": code1}) as res:
            self.assertEqual(res.status, 200)
            tree1_again = (await res.json()).get("tree", [])
            names1_again = [item["name"] for item in tree1_again]
            self.assertIn("index.js", names1_again)
            self.assertIn("src", names1_again)



class TestTunnelManager(unittest.TestCase):
    def test_tunnel_availability(self):
        from frikode.tunnel import CloudflareTunnel
        tunnel = CloudflareTunnel(port=4000)
        self.assertIsInstance(CloudflareTunnel.is_available(), bool)
        self.assertEqual(tunnel.port, 4000)
        self.assertIsNone(tunnel.public_url)

    def test_multi_provider_tunnel_manager(self):
        from frikode.tunnel import TunnelManager
        manager = TunnelManager(port=4000)
        providers = manager.get_available_providers()
        self.assertIn("cloudflare", providers)
        self.assertIn("pinggy", providers)
        self.assertIn("localhost_run", providers)
        self.assertIn("custom", providers)
        self.assertTrue(providers["custom"])

        status = manager.get_status()
        self.assertFalse(status["active"])
        self.assertIsNone(status["url"])
        self.assertEqual(status["port"], 4000)

        # Custom URL setting
        url = manager.set_custom_url("https://frikode-peer.example.com")
        self.assertEqual(url, "https://frikode-peer.example.com")
        self.assertTrue(manager.is_active())
        self.assertEqual(manager.public_url, "https://frikode-peer.example.com")
        self.assertEqual(manager.active_provider, "custom")

        # Stop
        manager.stop()
        self.assertFalse(manager.is_active())
        self.assertIsNone(manager.public_url)

    def test_extract_tunnel_url_filters_banners(self):
        from frikode.tunnel import _extract_tunnel_url

        # Pinggy: ignore dashboard / docs / root site, accept tunnel URLs
        self.assertIsNone(_extract_tunnel_url("pinggy", "Upgrade to Pinggy Pro: https://dashboard.pinggy.io"))
        self.assertIsNone(_extract_tunnel_url("pinggy", "Visit https://pinggy.io for more info"))
        self.assertIsNone(_extract_tunnel_url("pinggy", "Docs at https://docs.pinggy.io/guides"))
        self.assertEqual(
            _extract_tunnel_url("pinggy", "https://abc123.free.pinggy.net"),
            "https://abc123.free.pinggy.net",
        )
        self.assertEqual(
            _extract_tunnel_url("pinggy", "https://xyz-1.run.pinggy-free.link/"),
            "https://xyz-1.run.pinggy-free.link",
        )

        # localhost.run: ignore admin/docs banners, accept *.lhr.life / *.lhr.pro
        self.assertIsNone(_extract_tunnel_url("localhost_run", "To set up custom domains go to https://admin.localhost.run/"))
        self.assertIsNone(_extract_tunnel_url("localhost_run", "Visit https://localhost.run/docs/"))
        self.assertEqual(
            _extract_tunnel_url("localhost_run", "abc123.app.lhr.life tunneled with tls termination, https://abc123.app.lhr.life"),
            "https://abc123.app.lhr.life",
        )

        # Cloudflare
        self.assertEqual(
            _extract_tunnel_url("cloudflare", "INF |  https://cool-word-1234.trycloudflare.com  |"),
            "https://cool-word-1234.trycloudflare.com",
        )

    def test_server_preserves_active_managed_tunnel(self):
        from unittest.mock import patch, MagicMock
        from frikode.tunnel import get_tunnel_manager
        from frikode.server import FriKodeServer

        tmp_dir = tempfile.mkdtemp(prefix="frikode_tunnel_srv_")
        try:
            mgr = get_tunnel_manager(port=4123)
            fake_proc = MagicMock()
            fake_proc.poll.return_value = None
            mgr._process = fake_proc
            mgr.public_url = "https://keep-me.free.pinggy.net"
            mgr.active_provider = "pinggy"

            with patch.object(mgr, "stop", wraps=mgr.stop) as stop_mock:
                server = FriKodeServer(tmp_dir, port=4123, public_url="https://keep-me.free.pinggy.net")
                stop_mock.assert_not_called()
                self.assertEqual(server.tunnel_manager.active_provider, "pinggy")
                self.assertTrue(server._public_url_from_tunnel)
        finally:
            mgr._process = None
            mgr.public_url = None
            mgr.active_provider = None
            shutil.rmtree(tmp_dir, ignore_errors=True)


class TestCodeRunner(unittest.TestCase):
    def setUp(self):
        from frikode.runner import CodeRunner
        self.runner = CodeRunner(".")

    def test_detect_language(self):
        self.assertEqual(self.runner.detect_language("script.py"), "python")
        self.assertEqual(self.runner.detect_language("main.c"), "c")
        self.assertEqual(self.runner.detect_language("algo.cpp"), "cpp")
        self.assertEqual(self.runner.detect_language("deploy.sh"), "bash")
        self.assertEqual(self.runner.detect_language("index.js"), "javascript")
        self.assertEqual(self.runner.detect_language("main.rs"), "rust")
        self.assertEqual(self.runner.detect_language("server.go"), "go")
        self.assertEqual(self.runner.detect_language("App.java"), "java")
        self.assertEqual(self.runner.detect_language("index.html"), "html")

    def test_python_execution(self):
        res = self.runner.run(code="print('FriKode Runner OK')\nprint(10 + 32)", language="python")
        self.assertEqual(res["status"], "success")
        self.assertEqual(res["exit_code"], 0)
        self.assertIn("FriKode Runner OK", res["stdout"])
        self.assertIn("42", res["stdout"])
        self.assertGreater(res["duration_ms"], 0)

    def test_python_stdin(self):
        code = "val = input()\nprint('Input received:', val)"
        res = self.runner.run(code=code, stdin_data="testing_123", language="python")
        self.assertEqual(res["status"], "success")
        self.assertIn("Input received: testing_123", res["stdout"])

    def test_python_runtime_error(self):
        code = "raise ValueError('intentional test error')"
        res = self.runner.run(code=code, language="python")
        self.assertEqual(res["status"], "error")
        self.assertNotEqual(res["exit_code"], 0)
        self.assertIn("ValueError: intentional test error", res["stderr"])

    def test_smart_detect_language_overrides_extension(self):
        # Even if path is main.py, C code with #include should be detected as C
        c_snippet = "#include <stdio.h>\nint main() { printf(\"hi\"); return 0; }"
        self.assertEqual(self.runner.detect_language("main.py", code=c_snippet), "c")

        # C++ snippet
        cpp_snippet = "#include <iostream>\nint main() { std::cout << 42; return 0; }"
        self.assertEqual(self.runner.detect_language("main.py", code=cpp_snippet), "cpp")

        # Java snippet
        java_snippet = "public class Hello { public static void main(String[] args) {} }"
        self.assertEqual(self.runner.detect_language("test.txt", code=java_snippet), "java")

    def test_c_interactive_bfs_execution(self):
        import shutil
        if not shutil.which("clang") and not shutil.which("gcc"):
            self.skipTest("C compiler not available")

        bfs_code = """
        #include <stdio.h>
        int graph[10][10], visited[10];
        int queue[10];
        int front = -1, rear = -1;
        int n;

        void BFS(int start) {
            int i, vertex;
            visited[start] = 1;
            queue[++rear] = start;
            while (front != rear) {
                vertex = queue[++front];
                printf("%d ", vertex);
                for (i = 0; i < n; i++) {
                    if (graph[vertex][i] == 1 && visited[i] == 0) {
                        visited[i] = 1;
                        queue[++rear] = i;
                    }
                }
            }
        }

        int main() {
            int i, j, start;
            scanf("%d", &n);
            for (i = 0; i < n; i++) {
                for (j = 0; j < n; j++) {
                    scanf("%d", &graph[i][j]);
                }
            }
            for (i = 0; i < n; i++) visited[i] = 0;
            scanf("%d", &start);
            printf("BFS Traversal: ");
            BFS(start);
            return 0;
        }
        """
        stdin_input = "4\n0 1 1 0\n1 0 0 1\n1 0 0 1\n0 1 1 0\n0\n"
        res = self.runner.run(path="main.py", code=bfs_code, stdin_data=stdin_input, language="auto")
        self.assertEqual(res["status"], "success")
        self.assertEqual(res["exit_code"], 0)
        self.assertEqual(res["language"], "c")
        self.assertIn("BFS Traversal: 0 1 2 3", res["stdout"])

    def test_cpp_compilation_and_execution(self):
        import shutil
        if not shutil.which("clang++") and not shutil.which("g++"):
            self.skipTest("C++ compiler not available")

        cpp_code = """
        #include <iostream>
        int main() {
            int a = 15, b = 27;
            std::cout << "Sum: " << (a + b) << std::endl;
            return 0;
        }
        """
        res = self.runner.run(code=cpp_code, language="cpp")
        self.assertEqual(res["status"], "success")
        self.assertIn("Sum: 42", res["stdout"])


if __name__ == "__main__":
    unittest.main()

