"""Uma conexão do systemd seleciona exatamente uma aprovação local."""

import json
import re
import socket
import subprocess


def trigger(connection):
    connection.settimeout(10)
    address, port = connection.getpeername()
    identity = subprocess.check_output(
        ["/usr/bin/tailscale", "whois", "--json", f"{address}:{port}"], timeout=10
    )
    if "tag:ci" not in json.loads(identity)["Node"].get("Tags", []):
        return
    # O cliente fecha a escrita. Recusar dados extras, inclusive outra linha.
    with connection.makefile("rb") as request:
        version = request.read(104)
    if not re.fullmatch(rb"v[0-9][a-zA-Z0-9._-]{0,100}", version):
        return
    unit = f"disruptive-update@{version.decode('ascii')}.service"
    subprocess.run(
        ["/usr/bin/systemctl", "start", unit],
        stdin=subprocess.DEVNULL,
        check=True,
    )
    connection.sendall(b"ok")


if __name__ == "__main__":
    with socket.socket(fileno=0) as client:
        trigger(client)
