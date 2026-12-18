"""The device's network: what a client sends through the reader's proxy reaches the harness as it was written.

Contract (``proof.android.peer``): every request a device's HTTP client makes through the proxy, a plain one
sent whole or an ``https`` one through a tunnel inside which the proxy speaks TLS with a certificate of its own
authority, reaches ``peer.http`` with the scheme, host, path, query, headers and body the client wrote; the
answer reaches the client with a ``Date`` the server's clock wrote where the answer had none; a message of the
device's own reaches ``peer.control``; and what answers the network refusing a request ends the request with
``PeerFailed`` after the device is answered. Plausible failures: a tunnel whose inner request is read as the
tunnel's (a lost path, a lost body), a body cut at a chunk, a certificate the client refuses, an answer the
client never reads, a refusal that leaves the device waiting until its deadline. The proxy speaks TLS 1.2 or
later inside a tunnel and nothing earlier, whatever the Python it runs on would allow. A device that runs past its
deadline is stopped and the request ends with ``PastDeadline``, which the reader's client reports as a request
left unanswered, with how far the device had walked (``proof.android.client``); the failure there is a deadline
read as a JVM that could not start, which a ``TimeoutError`` (an ``OSError``) was.
A response-write failure also ends the request with ``PeerFailed``: the reader retains the subprocess log
and bounded request context, preserves the socket error as its cause, and stops and reaps the device before
removing its temporary files. An ``OSError`` escaping the proxy used to call this a JVM that could not start
and discard the log that could explain why the device stopped reading. An answer that took the device's own read
timeout is one the device stopped waiting for: the proxy marks it unread on the peer and serves on, whether its
write then fails or happens to succeed; the failure there is a device's own timeout read as the harness failing,
or as an answer the device read. The mark lands on the exchange of the request the device stopped waiting for,
and only that exchange's record carries it (``proof.android.hq``), so every exchange the device read is written
as it always was.

The device here is a Python process making its requests through the proxy with the authority as its only
trust, as the JVM's client does (CommCare Android's own client is held to the same proxy in
``proof/android/selfcheck.py``, where its runtime is).
"""

from __future__ import annotations

import json
import os
import shutil
import socket
import ssl
import sys
import tempfile
import textwrap
import warnings
from pathlib import Path

import pytest

from proof.android import peer as network


@pytest.fixture(autouse=True, scope="module")
def openssl():
    """The proxy's authority is made with the ``openssl`` command, which the lane's image holds. Where it is
    missing every test here fails by name: a skip would pass for a device network nothing held."""
    assert shutil.which("openssl") is not None, (
        "This image holds no openssl command, and the device network's proxy makes its authority and each host's"
        " certificate with it (proof/android/peer.py), so no device request could be answered over https. The"
        " lane's image installs it (proof/image/Dockerfile); build the image again."
    )


DEVICE = textwrap.dedent(
    """
    import json, ssl, sys, urllib.request
    proxy, authority, out = sys.argv[1:4]
    context = ssl.create_default_context(cafile=authority)
    opener = urllib.request.build_opener(
        urllib.request.ProxyHandler({"http": "http://" + proxy, "https": "http://" + proxy}),
        urllib.request.HTTPSHandler(context=context),
    )
    found = []
    for url, body in (
        ("https://www.commcarehq.org/a/space/phone/restore/?version=2.0&items=true", None),
        ("https://www.commcarehq.org/a/space/receiver/secure/app/", b"<data>form</data>"),
        ("http://staging.commcarehq.org/ota_restore", None),
    ):
        request = urllib.request.Request(url, data=body, headers={"Authorization": "Basic d29ya2VyOnNlY3JldA=="})
        try:
            with opener.open(request, timeout=60) as answer:
                found.append([answer.status, answer.read().decode(), bool(answer.headers.get("Date"))])
        except urllib.error.HTTPError as refused:
            found.append([refused.code, refused.read().decode(), bool(refused.headers.get("Date"))])
    direct = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with direct.open("http://" + proxy + "/_proof/run?name=m0%2Ff1", timeout=60) as answer:
        found.append([answer.status])
    open(out, "w").write(json.dumps(found))
    """
)


class Recorded:
    """What answers the device's network here: each request it is handed, answered with what it says it got."""

    def __init__(self, refuse=None):
        self.requests, self.controls, self.refuse, self.unread_paths = [], [], refuse, []

    def http(self, request):
        if self.refuse is not None and self.refuse in request.path:
            raise LookupError(f"no answer for {request.path}")
        self.requests.append(request)
        body = f"{request.method} {request.url} {len(request.body)}".encode()
        return 200 if request.method == "GET" else 201, (("Content-Type", "text/plain"),), body

    def control(self, what, name):
        self.controls.append((what, name))

    def unread(self, request):
        self.unread_paths.append(request.path)


def _serve(peer, scratch: Path):
    authority = network.Authority(scratch / "authority")
    proxy = network.Proxy(peer, authority)
    device, out = scratch / "device.py", scratch / "out.json"
    device.write_text(DEVICE, encoding="utf-8")
    try:
        with open(scratch / "device.log", "wb") as log:
            status = proxy.serve(
                [sys.executable, "-I", str(device), proxy.address, str(authority.certificate), str(out)],
                timeout=120,
                cwd=str(scratch),
                log=log,
            )
    finally:
        proxy.close()
    return status, out


def test_each_request_reaches_the_harness_as_the_client_wrote_it_and_its_answer_reaches_the_client():
    peer = Recorded()
    with tempfile.TemporaryDirectory(prefix="proof-android-peer-") as directory:
        status, out = _serve(peer, Path(directory))
        assert status == 0, (Path(directory) / "device.log").read_text()
        answers = json.loads(out.read_text())
    assert [(r.method, r.scheme, r.host, r.path, r.query) for r in peer.requests] == [
        ("GET", "https", "www.commcarehq.org", "/a/space/phone/restore/", "version=2.0&items=true"),
        ("POST", "https", "www.commcarehq.org", "/a/space/receiver/secure/app/", ""),
        ("GET", "http", "staging.commcarehq.org", "/ota_restore", ""),
    ]
    assert peer.requests[1].body == b"<data>form</data>"
    assert all(r.header("Authorization") == "Basic d29ya2VyOnNlY3JldA==" for r in peer.requests)
    assert answers[:3] == [
        [200, "GET https://www.commcarehq.org/a/space/phone/restore/?version=2.0&items=true 0", True],
        [201, "POST https://www.commcarehq.org/a/space/receiver/secure/app/ 17", True],
        [200, "GET http://staging.commcarehq.org/ota_restore 0", True],
    ]
    assert answers[3] == [200] and peer.controls == [("run", "m0/f1")]
    # At the device's real read timeout, an answer this quick is one the device read.
    assert peer.unread_paths == []


def test_a_request_the_harness_cannot_answer_ends_the_request_after_the_device_is_answered():
    peer = Recorded(refuse="/receiver/")
    with tempfile.TemporaryDirectory(prefix="proof-android-peer-") as directory:
        with pytest.raises(network.PeerFailed, match="receiver/secure/app"):
            _serve(peer, Path(directory))
    # The request before it was answered; nothing after it was asked.
    assert [r.path for r in peer.requests] == ["/a/space/phone/restore/"]
    assert peer.unread_paths == []


def test_a_response_the_device_stops_reading_keeps_its_context_and_log_and_reaps_the_device(tmp_path, monkeypatch):
    from proof.android import client

    body = b"private-response-body".ljust(8 * 1024 * 1024, b"x")

    class Answered:
        def http(self, request):
            return 500, (("X-Private", "private-response-header"),), body

    # Read the response headers, then reset the real connection before its body fits in the socket buffer.
    # Stay alive until the proxy stops and reaps us: this is a failed response write, not a JVM exit.
    device = textwrap.dedent(
        r"""
        import os, signal, socket, struct, sys
        host, port = sys.argv[1].split(":")
        connection = socket.create_connection((host, int(port)), timeout=10)
        target = "http://example.test/a/space/phone/search/" + "x" * 600 + "?private-query"
        body = b"private-request-body"
        connection.sendall((
            "POST " + target + " HTTP/1.1\r\nHost: example.test\r\n"
            "Authorization: private-authorization\r\nX-Private: private-request-header\r\n"
            "Content-Length: " + str(len(body)) + "\r\n\r\n"
        ).encode() + body)
        headers = b""
        while not headers.endswith(b"\r\n\r\n"):
            received = connection.recv(1)
            if not received:
                raise RuntimeError("The proxy closed before answering the request")
            headers += received
        print("device received HTTP 500; process " + str(os.getpid()), file=sys.stderr, flush=True)
        connection.setsockopt(socket.SOL_SOCKET, socket.SO_LINGER, struct.pack("ii", 1, 0))
        connection.close()
        signal.pause()
        """
    )
    reader = client.AndroidReader()
    reader._work = tmp_path / "reader"

    def command(request, answer, temporary, proxy, drawn):
        return [sys.executable, "-I", "-c", device, proxy.address], str(tmp_path)

    # Substitute only the executable boundary; request(), the proxy and process ownership remain real.
    monkeypatch.setattr(reader, "_command", command)
    try:
        with pytest.raises(client.PeerFailed) as failed:
            reader.request("app", deadline=20, peer=Answered())
        error = failed.value
        assert isinstance(error.__cause__, network.PeerFailed)
        assert isinstance(error.__cause__.__cause__, OSError)
        message = str(error.__cause__)
        assert "POST /a/space/phone/search/" in message
        assert f"HTTP 500 ({len(body)} response bytes)" in message
        assert "after " in message and " s answering the request" in message
        assert len(message) < 500
        assert "private-" not in message
        assert "example.test" not in message
        assert "device received HTTP 500; process " in error.log
        pid = int(error.log.split("process ")[-1].strip())
        with pytest.raises(ProcessLookupError):
            os.kill(pid, 0)
        assert not (reader._work / "request-1").exists()
    finally:
        reader.close()


@pytest.mark.parametrize("exit_status", [1, 2])
def test_a_failed_device_keeps_the_background_exception_and_complete_log(tmp_path, monkeypatch, exit_status):
    from proof.android import client

    out = tmp_path / "out"
    monkeypatch.setenv("PROOF_OUT", str(out))
    reader = client.AndroidReader()
    reader._work = tmp_path / "reader"
    # The executable boundary writes what CommCareTestApplication.afterTest writes: the original exception,
    # then JUnit's generic assertion. Normal output continues after the report, beyond the message's bound.
    device = "\n".join([
        "import sys",
        "print('earlier device output')",
        "print('java.lang.IllegalStateException: background task failed')",
        "print('read(nova.proof.android.Reader): junit.framework.AssertionFailedError: threads crashing')",
        f"print('later output\\n' * {client.SHOWN_LOG})",
        f"sys.exit({exit_status})",
    ])
    monkeypatch.setattr(reader, "_command", lambda *args: ([sys.executable, "-I", "-c", device], str(tmp_path)))
    try:
        with pytest.raises(client.AndroidReaderError) as failed:
            reader.request("app")
        # The same log from a failed harness cannot stand in for a completed JUnit failure.
        assert isinstance(failed.value, client.AndroidRequestRaised) == (exit_status == 1)
        assert "IllegalStateException: background task failed" in str(failed.value)
        assert "AssertionFailedError: threads crashing" in str(failed.value)
        [kept] = (out / "android-failures").glob("*.log")
        assert kept.read_text().startswith("earlier device output\n")
        assert kept.stat().st_size > client.SHOWN_LOG
        assert not (reader._work / "request-1").exists()
    finally:
        reader.close()


# A device that sends one request, tells the test it is waiting, and then either closes the connection with a
# reset (its client giving up) or reads the answer; either way it goes on to its next message to the harness and
# exits 0 once that is answered.
STOPS_WAITING = textwrap.dedent(
    r"""
    import socket, struct, sys
    proxy, told_port, closes = sys.argv[1], int(sys.argv[2]), sys.argv[3] == "closes"
    host, port = proxy.split(":")
    told = socket.create_connection(("127.0.0.1", told_port), timeout=30)
    connection = socket.create_connection((host, int(port)), timeout=30)
    connection.sendall(b"GET http://example.test/a/space/phone/search/x/ HTTP/1.1\r\nHost: example.test\r\n\r\n")
    if told.recv(1) != b"r":
        raise RuntimeError("The harness did not say it had the request.")
    if closes:
        connection.setsockopt(socket.SOL_SOCKET, socket.SO_LINGER, struct.pack("ii", 1, 0))
        connection.close()
    told.sendall(b"c")
    if not closes:
        answer = b""
        while chunk := connection.recv(1 << 16):
            answer += chunk
        if not answer.startswith(b"HTTP/1.1 200"):
            raise RuntimeError("The device read no answer: " + repr(answer[:100]))
    control = socket.create_connection((host, int(port)), timeout=30)
    control.sendall(b"GET /_proof/run?name=m0 HTTP/1.1\r\nHost: " + proxy.encode() + b"\r\n\r\n")
    reply = b""
    while chunk := control.recv(1 << 16):
        reply += chunk
    if not reply.startswith(b"HTTP/1.1 200"):
        raise RuntimeError("The harness did not answer the device's message: " + repr(reply[:100]))
    """
)


@pytest.mark.parametrize("closes", [True, False], ids=["the device closes first", "the write succeeds"])
def test_an_answer_past_the_devices_read_timeout_is_marked_unread_and_the_proxy_serves_on(monkeypatch, closes):
    """Contract: an answer that took the device's read timeout from the moment its request was read is marked
    unread on the peer, its write is still tried, and the device's next message is answered, so the JVM's exit
    status is the device's own. A device that reset the connection makes the write fail (the body is larger than
    a socket buffer); one that kept it reads the answer. Failure it catches: the device's own timeout ending the
    request as ``PeerFailed``, or an answer the device never read recorded as read."""
    # Every answer counts as past the device's timeout, so no test waits a minute (or at all) to reach it.
    monkeypatch.setattr(network, "DEVICE_READ_SECONDS", 0.0)
    body = b"x" * (8 * 1024 * 1024)
    told = socket.create_server(("127.0.0.1", 0))
    told.settimeout(30)

    class Waiting(Recorded):
        def http(self, request):
            # The device is told its request was read, and answered once it says it closed or kept waiting.
            connection, _ = told.accept()
            with connection:
                connection.settimeout(30)
                connection.sendall(b"r")
                assert connection.recv(1) == b"c"
            self.requests.append(request)
            return 200, (("Content-Type", "text/plain"),), body

    peer = Waiting()
    with tempfile.TemporaryDirectory(prefix="proof-android-peer-") as directory:
        scratch = Path(directory)
        proxy = network.Proxy(peer, network.Authority(scratch / "authority"))
        arguments = [proxy.address, str(told.getsockname()[1]), "closes" if closes else "reads"]
        try:
            with open(scratch / "device.log", "wb") as log:
                status = proxy.serve(
                    [sys.executable, "-I", "-c", STOPS_WAITING, *arguments], timeout=60, cwd=str(scratch), log=log
                )
        finally:
            proxy.close()
            told.close()
        assert status == 0, (scratch / "device.log").read_text()
    assert peer.unread_paths == ["/a/space/phone/search/x/"]
    assert [r.path for r in peer.requests] == ["/a/space/phone/search/x/"] and peer.controls == [("run", "m0")]


def test_a_device_past_its_deadline_is_stopped_and_reported_as_unanswered_with_how_far_it_walked():
    from proof.android import client

    with tempfile.TemporaryDirectory(prefix="proof-android-peer-") as directory:
        scratch = Path(directory)
        proxy = network.Proxy(Recorded(), network.Authority(scratch / "authority"))
        # A device that ends two walks, writes more than the log's kept end, and then never answers.
        device = "import sys, time\n" + "\n".join(
            f"print('nova-proof walk {name} in 12 ms', file=sys.stderr)" for name in ("root", "m0/@case:patient-2")
        )
        device += f"\nprint('x' * {client.LOG_LIMIT + 1}, file=sys.stderr, flush=True)\ntime.sleep(600)\n"
        log_path = scratch / "device.log"
        try:
            with open(log_path, "wb") as log, pytest.raises(network.PastDeadline) as stopped:
                proxy.serve([sys.executable, "-I", "-c", device], timeout=3, cwd=str(scratch), log=log)
        finally:
            proxy.close()
        assert not isinstance(stopped.value, OSError)
        error = client._unanswered("app", 3, log_path)
    assert "did not answer the app request within 3 s" in str(error)
    assert "It had ended 2 walks, the last m0/@case:patient-2 in 12 ms." in str(error)
    assert len(error.log) <= client.LOG_LIMIT


def _handshake(server: ssl.SSLContext, client: ssl.SSLContext, host: str) -> str:
    """The TLS version the two contexts agree on for ``host``, shaken hands in memory; an ``ssl.SSLError`` where
    they agree on none."""
    to_client, from_client, to_server, from_server = (ssl.MemoryBIO() for _ in range(4))
    sides = {
        "client": (client.wrap_bio(to_client, from_client, server_hostname=host), from_client, to_server),
        "server": (server.wrap_bio(to_server, from_server, server_side=True), from_server, to_client),
    }
    done: set[str] = set()
    for _ in range(20):
        for name, (side, written, read_by_other) in sides.items():
            if name not in done:
                try:
                    side.do_handshake()
                    done.add(name)
                except ssl.SSLWantReadError:
                    pass
            read_by_other.write(written.read())
        if len(done) == 2:
            return sides["client"][0].version()
    raise AssertionError("The two contexts neither shook hands nor refused each other in twenty turns.")


def test_the_proxy_offers_a_device_tls_1_2_or_later_and_nothing_earlier():
    """Contract: inside a tunnel the proxy speaks TLS 1.2 or later for the host the app named. Failure it
    catches: a context left at what its Python allows, which on an older one is TLS 1.0. A client as the app's
    own (the authority its only trust, its versions its defaults) shakes hands at 1.2 or later; one that offers
    nothing later than TLS 1.1 is refused, and the same client shakes hands with a server over the same
    certificate that allows 1.1, so the refusal is the proxy's and not this OpenSSL's."""
    host = "www.commcarehq.org"
    with tempfile.TemporaryDirectory(prefix="proof-android-peer-") as directory:
        authority = network.Authority(Path(directory))
        served = authority.context(host)
        device = ssl.create_default_context(cafile=str(authority.certificate))
        assert _handshake(served, device, host) in {"TLSv1.2", "TLSv1.3"}

        old = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        old.load_verify_locations(str(authority.certificate))
        allowing = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        allowing.load_cert_chain(str(Path(directory) / "host-0.pem"), str(Path(directory) / "host-0.key"))
        with warnings.catch_warnings():
            # Python says of each of these versions that it is deprecated, which is why the proxy refuses them.
            warnings.simplefilter("ignore", DeprecationWarning)
            for context in (old, allowing):
                # OpenSSL keeps TLS 1.1 for its lowest security level alone.
                context.set_ciphers("DEFAULT:@SECLEVEL=0")
                context.minimum_version = ssl.TLSVersion.TLSv1
            old.maximum_version = ssl.TLSVersion.TLSv1_1
        assert _handshake(allowing, old, host) == "TLSv1.1"
        with pytest.raises(ssl.SSLError):
            _handshake(served, old, host)


def test_an_exchange_the_device_read_is_written_as_it_always_was_and_one_it_never_read_says_so():
    """Contract (``proof.android.hq.Exchange.record``): an exchange whose answer the device read is written
    without an ``unread`` key, exactly the exchange's fields as they were before the mark existed, so its record
    and every key over it are unchanged; one the device stopped waiting for adds ``"unread": True``. Failure it
    catches: every exchange's record gaining ``"unread": false``, which changes every stored record, or the mark
    lost from the record the judge reads."""
    from dataclasses import asdict

    from proof.android.hq import Exchange

    exchange = Exchange("m0", "GET", "https://www.commcarehq.org/a/d/phone/search/x/", "app_aware_remote_search", 200)
    fields = {key: value for key, value in asdict(exchange).items() if key != "unread"}
    assert exchange.record() == fields and "unread" not in exchange.record()
    exchange.unread = True
    assert exchange.record() == {**fields, "unread": True}


def test_only_the_last_exchange_is_marked_unread_and_only_for_the_request_it_answered():
    """Contract (``proof.android.hq.DevicePeer.unread``): the proxy answers one request at a time, so the request
    the device stopped waiting for is the last exchange, which is marked; a request that is not the last exchange's
    is refused with what to look at, and marks nothing. Failure it catches: the mark landing on another request's
    exchange, or a mismatch passing silently."""
    from types import SimpleNamespace

    from proof.android.hq import DevicePeer, Exchange

    def request(path):
        return network.DeviceRequest("GET", "https", "www.commcarehq.org", path, "", (), b"")

    earlier = Exchange("m0", "GET", request("/a/d/phone/restore/").url, "ota_restore", 200)
    last = Exchange("m0", "GET", request("/a/d/phone/search/x/").url, "app_aware_remote_search", 200)
    # Only the exchanges are read, so a device's peer stands in without HQ behind it.
    device = SimpleNamespace(exchanges=[earlier, last])
    with pytest.raises(ValueError, match="the last answer HQ gave it was for another request"):
        DevicePeer.unread(device, request("/a/d/phone/restore/"))
    assert not earlier.unread and not last.unread
    with pytest.raises(ValueError, match="no exchange to mark"):
        DevicePeer.unread(SimpleNamespace(exchanges=[]), request("/a/d/phone/search/x/"))
    DevicePeer.unread(device, request("/a/d/phone/search/x/"))
    assert last.unread and not earlier.unread
