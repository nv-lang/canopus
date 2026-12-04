"""Invoke the real CLI from an ACP fixture without exporting its credential."""

import json
import socket
from socketserver import StreamRequestHandler, TCPServer
import subprocess
from threading import Thread
from urllib.parse import urlsplit

from hub_test import wait_for


def serve_fixture_cli(binary, directory, mcp_url):
    thread = urlsplit(mcp_url).path.split("/")[2]

    class RunCli(StreamRequestHandler):
        def handle(self):
            arguments = json.loads(self.rfile.readline(65536))
            call = subprocess.run([binary, *arguments], capture_output=True, encoding="utf-8", timeout=30)
            self.wfile.write(json.dumps([call.returncode, call.stdout, call.stderr]).encode() + b"\n")

    listener = TCPServer(("127.0.0.1", 0), RunCli)
    marker = directory / f"{thread}.cli-port"
    scratch = marker.with_suffix(".tmp")
    scratch.write_text(str(listener.server_address[1]))
    scratch.replace(marker)
    Thread(target=listener.serve_forever, daemon=True).start()


def fixture_cli(directory, thread, *arguments):
    marker = directory / f"{thread}.cli-port"
    wait_for(marker.is_file, 15)
    with socket.create_connection(("127.0.0.1", int(marker.read_text())), timeout=32) as conn:
        with conn.makefile("rwb") as stream:
            stream.write(json.dumps(arguments).encode() + b"\n")
            stream.flush()
            return json.loads(stream.readline())
