"""Simula a tailnet e o systemd sem acessar a instalação."""

import io
import json
import socket
import subprocess
import unittest
from unittest.mock import MagicMock, patch

import request
import trigger


class DeployTest(unittest.TestCase):
    def setUp(self):
        self.client = MagicMock()
        self.client.getpeername.return_value = ("origem", 1234)
        self.client.makefile.return_value = io.BytesIO(b"v2.0.0-rc.1")
        commands = patch("subprocess.run")
        self.start = commands.start()
        self.addCleanup(commands.stop)
        identity = patch("subprocess.check_output", return_value=b'{"Node":{"Tags":["tag:ci"]}}')
        self.lookup = identity.start()
        self.addCleanup(identity.stop)

    def test_forced_command(self):
        trigger.trigger(self.client)
        self.lookup.assert_called_once_with(
            ["/usr/bin/tailscale", "whois", "--json", "origem:1234"], timeout=10
        )
        self.start.assert_called_once_with(
            ["/usr/bin/systemctl", "start", "disruptive-update@v2.0.0-rc.1.service"],
            stdin=subprocess.DEVNULL, check=True,
        )
        self.client.sendall.assert_called_once_with(b"ok")

    def test_wrong_peer(self):
        self.lookup.return_value = b'{"Node":{"Tags":["tag:ci-other"]}}'
        trigger.trigger(self.client)
        self.start.assert_not_called()

    def test_invalid_request(self):
        for value in (b"", b"v1;id", b"v1\nv2", b"v1/../x", b"v1\x00", b"v1" + b"x" * 101):
            self.client.makefile.return_value = io.BytesIO(value)
            trigger.trigger(self.client)
        self.start.assert_not_called()
        self.client.sendall.assert_not_called()

    def test_failed_update(self):
        self.start.side_effect = subprocess.CalledProcessError(1, "systemctl")
        with self.assertRaises(subprocess.CalledProcessError):
            trigger.trigger(self.client)
        self.client.sendall.assert_not_called()

    @patch("socket.create_connection")
    def test_request(self, connect):
        address = str(request.ipaddress.IPv4Address(1))
        peer = {"Tags": ["tag:server"], "TailscaleIPs": [address]}
        self.lookup.return_value = json.dumps({"Peer": {"a": peer}})
        connection = connect.return_value.__enter__.return_value
        connection.makefile.return_value = io.BytesIO(b"ok")
        request.request("v2")
        connect.assert_called_once_with((address, 9467), timeout=15)
        connection.sendall.assert_called_once_with(b"v2")
        connection.shutdown.assert_called_once_with(socket.SHUT_WR)
        connection.makefile.return_value = io.BytesIO(b"")
        with self.assertRaises(RuntimeError):
            request.request("v2")
        self.lookup.return_value = json.dumps({"Peer": {"a": peer, "b": peer}})
        with self.assertRaises(ValueError):
            request.request("v2")
        self.assertEqual(connect.call_count, 2)


if __name__ == "__main__":
    unittest.main()
