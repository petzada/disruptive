"""Só envia a tag ao único servidor visível na tailnet."""

import ipaddress
import json
import os
import socket
import subprocess


def request(version):
    status = json.loads(subprocess.check_output(["tailscale", "status", "--json"], timeout=10))
    server, = (peer for peer in status["Peer"].values() if "tag:server" in peer.get("Tags", []))
    address, = (ip for ip in server["TailscaleIPs"] if ipaddress.ip_address(ip).version == 4)
    with socket.create_connection((address, 9467), timeout=15) as connection:
        connection.settimeout(2400)
        connection.sendall(version.encode("ascii"))
        connection.shutdown(socket.SHUT_WR)
        with connection.makefile("rb") as response:
            if response.read(3) != b"ok":
                raise RuntimeError("Atualização recusada")


if __name__ == "__main__":
    request(os.environ["TAG"])
