"""
Tests for the parser sidecar.

Mostly about what it refuses to fetch. `POST /v1/documents` takes a URL and
hands it here, so this is the one component in the system that an authenticated
tenant can point at an address of their choosing — and the response comes back
as document text, which is indexed and searchable. Without the guard that is an
exfiltration channel for the cloud metadata endpoint, the API next to it, and
the vector store, which has no per-tenant authorization of its own.

Standard library only, like the service. Run with `python -m unittest discover
-s services/parser`.
"""

from __future__ import annotations

import socket
import unittest
from unittest import mock

from services.parser import app


def resolves_to(*addresses: str):
    """Stand in for DNS, so the tests do not depend on a name resolving."""

    def fake(host, port, *args, **kwargs):  # noqa: ANN001, ANN002, ANN003, ARG001
        return [
            (
                socket.AF_INET6 if ":" in a else socket.AF_INET,
                socket.SOCK_STREAM,
                6,
                "",
                (a, port),
            )
            for a in addresses
        ]

    return mock.patch.object(socket, "getaddrinfo", side_effect=fake)


class SchemeTests(unittest.TestCase):
    def test_only_http_and_https(self) -> None:
        for url in ("file:///etc/passwd", "gopher://x/", "ftp://x/", "data:text/plain,x"):
            with self.subTest(url=url), self.assertRaises(app.ParseError) as caught:
                app._check_reachable(url)
            self.assertIn("http", str(caught.exception))

    def test_a_url_with_no_host_is_refused(self) -> None:
        with self.assertRaises(app.ParseError):
            app._check_reachable("http:///nowhere")


class AddressTests(unittest.TestCase):
    def test_the_cloud_metadata_endpoint_is_refused(self) -> None:
        # 169.254.169.254. The single most valuable thing reachable from inside
        # a container, and it needs no credentials to read.
        with resolves_to("169.254.169.254"), self.assertRaises(app.ParseError):
            app._check_reachable("http://metadata.example/latest/meta-data/")

    def test_loopback_and_private_ranges_are_refused(self) -> None:
        for address in ("127.0.0.1", "10.0.0.5", "192.168.1.1", "172.16.0.1", "::1", "fd00::1"):
            with self.subTest(address=address), resolves_to(address):
                with self.assertRaises(app.ParseError):
                    app._check_reachable("http://internal.example/doc")

    def test_a_public_address_is_allowed(self) -> None:
        with resolves_to("93.184.216.34"):
            app._check_reachable("https://example.com/doc.txt")

    def test_one_private_answer_among_public_ones_is_refused(self) -> None:
        # A name that resolves to both is the whole trick: checking only the
        # first answer lets the connection land on the other one.
        with resolves_to("93.184.216.34", "127.0.0.1"), self.assertRaises(app.ParseError):
            app._check_reachable("http://split.example/doc")

    def test_a_name_that_does_not_resolve_is_refused_as_input(self) -> None:
        with mock.patch.object(socket, "getaddrinfo", side_effect=socket.gaierror):
            with self.assertRaises(app.ParseError):
                app._check_reachable("http://nowhere.invalid/doc")

    def test_the_escape_hatch_is_off_unless_asked_for(self) -> None:
        # A deployment indexing an internal wiki needs this; it is off by
        # default because turning it on hands every tenant the container's
        # network position.
        self.assertFalse(app.ALLOW_PRIVATE)

        with mock.patch.object(app, "ALLOW_PRIVATE", True), resolves_to("10.0.0.5"):
            app._check_reachable("http://wiki.internal/doc")


class RedirectTests(unittest.TestCase):
    def test_a_redirect_into_a_private_address_is_refused(self) -> None:
        handler = app._GuardedRedirects()

        # A public URL answering 302 to the metadata endpoint is the same
        # attack with one more step, and it is the one a scheme check misses.
        with resolves_to("169.254.169.254"), self.assertRaises(app.ParseError):
            handler.redirect_request(
                mock.Mock(), mock.Mock(), 302, "Found", {}, "http://metadata.example/latest/"
            )


class RebindingTests(unittest.TestCase):
    """
    The check and the connection share one resolution.

    A server on loopback stands in for everything internal. DNS answers the
    check with a public address and the connection with loopback — a rebinding
    name with a TTL of zero — and what is asserted is that the server is never
    reached, which is the property rather than the message.
    """

    def setUp(self) -> None:
        import http.server
        import threading

        self.hits = 0
        outer = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self) -> None:  # noqa: N802
                outer.hits += 1
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b"internal secret")

            def log_message(self, *args: object) -> None:
                pass

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.server.server_address[1]
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()

    def test_a_name_that_rebinds_to_loopback_never_reaches_it(self) -> None:
        answers = iter(["93.184.216.34", "127.0.0.1", "127.0.0.1", "127.0.0.1"])

        def rebinding(host, port, *args, **kwargs):  # noqa: ANN001, ANN002, ANN003, ARG001
            return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (next(answers), port))]

        with mock.patch.object(socket, "getaddrinfo", side_effect=rebinding):
            with self.assertRaises(app.ParseError):
                app.fetch(f"http://rebind.example:{self.port}/")
        self.assertEqual(self.hits, 0)

    def test_the_escape_hatch_still_reaches_a_private_address(self) -> None:
        with mock.patch.object(app, "ALLOW_PRIVATE", True):
            self.assertEqual(app.fetch(f"http://127.0.0.1:{self.port}/"), b"internal secret")
        self.assertEqual(self.hits, 1)

    def test_tls_still_verifies_against_the_name(self) -> None:
        # The socket dials an address; the handshake presents the host.
        conn = app._GuardedHTTPSConnection("example.com", 443)
        self.assertEqual(conn.host, "example.com")
        self.assertIs(conn._create_connection, app._guarded_connection)


class BoundsTests(unittest.TestCase):
    """
    What one request may hold, and for how long.

    A per-read timeout bounds nothing a slow server cannot stay under, and a
    threaded server with no bound on its threads bounds nothing at all — both
    are measured here against a real socket rather than a mock of one.
    """

    def test_a_page_that_drips_in_is_refused_at_the_deadline(self) -> None:
        import http.server
        import threading
        import time as clock

        class Drip(http.server.BaseHTTPRequestHandler):
            def do_GET(self) -> None:  # noqa: N802
                self.send_response(200)
                self.send_header("content-type", "text/plain")
                self.end_headers()
                # Each byte well inside the per-read timeout; the whole far past
                # the deadline.
                for _ in range(40):
                    try:
                        self.wfile.write(b"x")
                        self.wfile.flush()
                    except OSError:
                        return
                    clock.sleep(0.1)

            def log_message(self, *args: object) -> None:
                pass

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Drip)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            started = clock.monotonic()
            with mock.patch.object(app, "ALLOW_PRIVATE", True), mock.patch.object(app, "FETCH_DEADLINE_SECONDS", 1):
                with self.assertRaises(app.ParseError) as caught:
                    app.fetch(f"http://127.0.0.1:{server.server_address[1]}/")
            self.assertIn("longer than 1 seconds", str(caught.exception))
            self.assertLess(clock.monotonic() - started, 3, "the fetch outlived its deadline")
        finally:
            server.shutdown()
            server.server_close()

    def test_past_its_slots_the_parser_answers_busy_before_reading_a_body(self) -> None:
        import http.client
        import threading

        server = app.ThreadingHTTPServer(("127.0.0.1", 0), app.Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        held = 0
        try:
            # Every slot taken, as by eight documents in flight.
            while app._SLOTS.acquire(blocking=False):
                held += 1
            self.assertEqual(held, app.PARSE_SLOTS)
            with mock.patch.object(app, "SLOT_WAIT_SECONDS", 0.2):
                conn = http.client.HTTPConnection("127.0.0.1", server.server_address[1], timeout=5)
                conn.request("POST", "/parse", body=b'{"content": "hello"}', headers={"content-type": "application/json"})
                answer = conn.getresponse()
                self.assertEqual(answer.status, 503)
                answer.read()
                conn.close()
            # And a slot given back is a slot used.
            app._SLOTS.release()
            held -= 1
            conn = http.client.HTTPConnection("127.0.0.1", server.server_address[1], timeout=5)
            conn.request("POST", "/parse", body=b'{"content": "hello"}', headers={"content-type": "application/json"})
            self.assertEqual(conn.getresponse().status, 200)
            conn.close()
        finally:
            for _ in range(held):
                app._SLOTS.release()
            server.shutdown()
            server.server_close()


def _raw_server(answer):
    """A server that writes whatever `answer(send, path)` writes, byte for byte."""
    import socketserver
    import threading

    class Raw(socketserver.StreamRequestHandler):
        def handle(self) -> None:
            path = self.rfile.readline().split()[1].decode()
            while self.rfile.readline() not in (b"\r\n", b""):
                pass

            def send(data: bytes) -> None:
                self.wfile.write(data)
                self.wfile.flush()

            try:
                answer(send, path)
            except OSError:
                pass

    socketserver.ThreadingTCPServer.daemon_threads = True
    server = socketserver.ThreadingTCPServer(("127.0.0.1", 0), Raw)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


class FetchBoundsTests(unittest.TestCase):
    """The parts of a fetch the body loop never saw."""

    def _fetch(self, answer, deadline: float):
        import time as clock

        server = _raw_server(answer)
        started = clock.monotonic()
        try:
            with mock.patch.object(app, "ALLOW_PRIVATE", True), mock.patch.object(
                app, "FETCH_DEADLINE_SECONDS", deadline
            ):
                return app.fetch(f"http://127.0.0.1:{server.server_address[1]}/")
        finally:
            self.elapsed = clock.monotonic() - started
            server.shutdown()
            server.server_close()

    def test_a_redirect_body_is_never_read(self) -> None:
        import time as clock

        def answer(send, path) -> None:  # noqa: ANN001
            if path == "/":
                # A gigabyte declared and never sent: reading it blocks.
                send(b"HTTP/1.1 302 Found\r\nLocation: /next\r\nContent-Length: 1000000000\r\n\r\nxxxx")
                clock.sleep(5)
            else:
                send(b"HTTP/1.1 200 OK\r\nContent-Length: 4\r\n\r\npage")

        self.assertEqual(self._fetch(answer, 20), b"page")
        self.assertLess(self.elapsed, 3)

    def _assert_refused_at_the_deadline(self, answer) -> None:  # noqa: ANN001
        with self.assertRaises(app.ParseError) as caught:
            self._fetch(answer, 1)
        self.assertIn("longer than 1 seconds", str(caught.exception))
        self.assertLess(self.elapsed, 3, "the fetch outlived its deadline")

    def _drip(self, head: bytes, piece: bytes, times: int = 50):  # noqa: ANN202
        import time as clock

        def answer(send, path) -> None:  # noqa: ANN001, ARG001
            send(head)
            for _ in range(times):
                send(piece)
                clock.sleep(0.1)

        return answer

    def test_headers_that_drip_are_bounded(self) -> None:
        self._assert_refused_at_the_deadline(self._drip(b"HTTP/1.1 200 OK\r\nX-Slow: ", b"a"))

    def test_an_endless_run_of_100_continue_is_bounded(self) -> None:
        self._assert_refused_at_the_deadline(self._drip(b"", b"HTTP/1.1 100 Continue\r\n\r\n"))

    def test_chunk_framing_that_drips_is_bounded(self) -> None:
        head = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n"
        self._assert_refused_at_the_deadline(self._drip(head, b"0"))

    def test_a_body_cut_by_the_deadline_is_not_taken_for_the_page(self) -> None:
        # No length and no chunking: a shut socket reads exactly like the end.
        self._assert_refused_at_the_deadline(self._drip(b"HTTP/1.1 200 OK\r\n\r\n", b"x"))


class EmbeddedAddressTests(unittest.TestCase):
    def test_an_address_hidden_in_an_ipv6_one_is_judged_as_itself(self) -> None:
        for address in (
            "64:ff9b::a9fe:a9fe",  # NAT64 of the metadata endpoint
            "64:ff9b::a00:1",
            "::ffff:169.254.169.254",
            "2002:a9fe:a9fe::1",
            "168.63.129.16",  # Azure's platform address
            "64:ff9b::a83f:8110",
        ):
            with self.subTest(address=address):
                self.assertFalse(app._is_public(address))
        self.assertTrue(app._is_public("64:ff9b::5db8:d822"))
        self.assertTrue(app._is_public("93.184.216.34"))


class UniformRefusalTests(unittest.TestCase):
    def test_a_missing_name_a_private_one_and_a_dead_one_read_alike(self) -> None:
        import urllib.error

        messages = []
        with mock.patch.object(socket, "getaddrinfo", side_effect=socket.gaierror):
            messages.append(self._refusal("http://nowhere.internal/"))
        with resolves_to("10.0.0.5"):
            messages.append(self._refusal("http://vault.internal/"))
        with mock.patch.object(app, "fetch", side_effect=urllib.error.URLError("refused")):
            messages.append(self._refusal("http://example.com/"))
        self.assertEqual(len(set(messages)), 1, messages)

    def _refusal(self, url: str) -> str:
        with self.assertRaises(app.ParseError) as caught:
            app.parse_source({"url": url})
        return str(caught.exception)


class RequestBodyTests(unittest.TestCase):
    def setUp(self) -> None:
        import threading

        self.server = app.ThreadingHTTPServer(("127.0.0.1", 0), app.Handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()

    def _send(self, head: bytes, timeout: float = 5) -> bytes:
        with socket.create_connection(self.server.server_address, timeout=timeout) as sock:
            sock.sendall(head)
            return sock.recv(4096)

    def test_a_negative_length_is_refused_and_not_read_to_the_end(self) -> None:
        answer = self._send(b"POST /parse HTTP/1.1\r\nHost: x\r\nContent-Length: -1\r\n\r\n")
        self.assertIn(b" 400 ", answer.split(b"\r\n")[0])

    def test_a_body_that_drips_in_is_dropped_at_the_bound(self) -> None:
        import time as clock

        with mock.patch.object(app, "REQUEST_TIMEOUT_SECONDS", 1):
            with socket.create_connection(self.server.server_address, timeout=5) as sock:
                sock.sendall(b"POST /parse HTTP/1.1\r\nHost: x\r\nContent-Length: 1000\r\n\r\n")
                started = clock.monotonic()
                closed = False
                sock.settimeout(0.2)
                while not closed and clock.monotonic() - started < 4:
                    try:
                        sock.sendall(b"x")
                        closed = sock.recv(64) == b""
                    except TimeoutError:
                        pass
                    except OSError:
                        closed = True
        self.assertTrue(closed, "a dripping body was still being read")

    def test_a_body_that_never_arrives_gives_its_slot_back(self) -> None:
        # Set on the class, since the server reads it per connection.
        self.assertEqual(app.Handler.timeout, app.REQUEST_TIMEOUT_SECONDS)
        with mock.patch.object(app.Handler, "timeout", 1):
            answer = self._send(b"POST /parse HTTP/1.1\r\nHost: x\r\nContent-Length: 10\r\n\r\n")
        self.assertEqual(answer, b"", "the connection was not closed")


def _docx(paragraphs: int) -> bytes:
    import io
    import zipfile

    buffer = io.BytesIO()
    office = "http://schemas.openxmlformats.org"
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr(
            "[Content_Types].xml",
            f'<?xml version="1.0"?><Types xmlns="{office}/package/2006/content-types">'
            '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
            '<Default Extension="xml" ContentType="application/xml"/>'
            '<Override PartName="/word/document.xml" ContentType="application/'
            'vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
        )
        archive.writestr(
            "_rels/.rels",
            f'<?xml version="1.0"?><Relationships xmlns="{office}/package/2006/relationships">'
            f'<Relationship Id="rId1" Type="{office}/officeDocument/2006/relationships/officeDocument" '
            'Target="word/document.xml"/></Relationships>',
        )
        archive.writestr(
            "word/document.xml",
            f'<?xml version="1.0"?><w:document xmlns:w="{office}/wordprocessingml/2006/main"><w:body>'
            + "<w:p><w:r><w:t>a paragraph of ordinary text</w:t></w:r></w:p>" * paragraphs
            + "</w:body></w:document>",
        )
    return buffer.getvalue()


class IsolationTests(unittest.TestCase):
    """Extraction through the service: in a child, under its own limits."""

    DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"

    def _post(self, raw: bytes) -> tuple[int, dict]:
        import http.client
        import json
        import threading

        server = app.ThreadingHTTPServer(("127.0.0.1", 0), app.Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            conn = http.client.HTTPConnection("127.0.0.1", server.server_address[1], timeout=60)
            conn.request("POST", "/parse", body=raw, headers={"content-type": self.DOCX})
            answer = conn.getresponse()
            return answer.status, json.loads(answer.read())
        finally:
            server.shutdown()
            server.server_close()

    def test_a_document_is_extracted_in_a_child(self) -> None:
        status, body = self._post(_docx(3))
        self.assertEqual(status, 200, body)
        self.assertIn("a paragraph of ordinary text", body["text"])

    def test_a_document_past_the_memory_bound_is_refused_and_the_service_lives(self) -> None:
        import os

        with mock.patch.dict(os.environ, {"NACRE_PARSER_EXTRACT_MEMORY_MB": "64"}):
            status, body = self._post(_docx(200_000))
        self.assertEqual(status, 422, body)
        self.assertEqual(self._post(_docx(3))[0], 200)

    def test_an_extraction_past_the_time_bound_is_refused(self) -> None:
        with mock.patch.object(app, "EXTRACT_TIMEOUT_SECONDS", 0.001):
            status, body = self._post(_docx(3))
        self.assertEqual(status, 422, body)
        self.assertIn("longer than", body["error"])


class ParseSourceTests(unittest.TestCase):
    def test_exactly_one_of_content_or_url(self) -> None:
        for source in ({}, {"content": "a", "url": "http://example.com"}):
            with self.subTest(source=source), self.assertRaises(app.ParseError):
                app.parse_source(source)

    def test_inline_content_is_returned_with_its_byte_count(self) -> None:
        result = app.parse_source({"content": "layers"})
        self.assertEqual(result["text"], "layers")
        self.assertEqual(result["metadata"]["bytes"], 6)
        # Empty rather than fabricated: a consumer seeing an empty list knows
        # there is no structure, and one seeing a single block does not.
        self.assertEqual(result["blocks"], [])

    def test_a_fetch_failure_does_not_describe_what_it_could_not_reach(self) -> None:
        import urllib.error

        with mock.patch.object(app, "fetch", side_effect=urllib.error.URLError("connection refused to 10.0.0.5")):
            with self.assertRaises(app.ParseError) as caught:
                app.parse_source({"url": "http://example.com/doc"})

        # Otherwise the error message is a port scanner: the difference between
        # "refused" and "timed out" maps the network this container sits in.
        self.assertNotIn("10.0.0.5", str(caught.exception))

    def test_a_document_over_the_limit_is_refused(self) -> None:
        with mock.patch.object(app, "fetch", return_value=b"x" * (app.MAX_BYTES + 1)):
            with self.assertRaises(app.ParseError):
                app.parse_source({"url": "http://example.com/big"})

    def test_a_binary_document_is_refused_rather_than_mangled(self) -> None:
        # This used to decode with errors="replace" and succeed. A minimal PDF
        # came back as six replacement characters in its first fifty-eight
        # bytes, and that string was chunked, embedded, stored as the document
        # body and reported as indexed. Unreadable, unsearchable, and silent.
        pdf = b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n1 0 obj\n<</Type/Catalog>>\nendobj\n"

        with mock.patch.object(app, "fetch", return_value=pdf):
            with self.assertRaises(app.ParseError) as caught:
                app.parse_source({"url": "http://example.com/doc.pdf"})

        # And it says what would fix it. "Could not parse" sends an operator
        # looking for a bug; naming the missing extractor does not.
        self.assertIn("not UTF-8", str(caught.exception))
        self.assertIn("binary", str(caught.exception))

    def test_valid_utf8_that_is_not_ascii_still_parses(self) -> None:
        # The refusal has to be about decodability, not about being English.
        with mock.patch.object(app, "fetch", return_value="слои и гранты".encode("utf-8")):
            result = app.parse_source({"url": "http://example.com/doc"})
        self.assertEqual(result["text"], "слои и гранты")

    def test_a_lone_surrogate_byte_sequence_is_refused(self) -> None:
        # The boundary case: bytes that are almost UTF-8. errors="replace"
        # swallowed these too.
        with mock.patch.object(app, "fetch", return_value=b"ok then \xed\xa0\x80 more"):
            with self.assertRaises(app.ParseError):
                app.parse_source({"url": "http://example.com/doc"})


def minimal_pdf(text: str, extra_objects: list = None, trailer_extra: str = "") -> bytes:
    """A real, valid, one-page PDF carrying `text` — built by hand.

    Hand-built so the fixture is legible and carries nothing but what the test
    put there. The xref offsets are computed, not guessed, because a PDF with a
    wrong xref is exactly the kind of almost-valid input these tests must not
    accidentally depend on.

    `extra_objects` and `trailer_extra` exist for the encrypted variant, which
    is the same document plus an /Encrypt entry. Building it here rather than
    with pypdf's own writer keeps the fixture independent of the library under
    test and of `cryptography`, which this parser deliberately does not
    install — see requirements.txt.
    """
    stream = f"BT /F1 12 Tf 72 712 Td ({text}) Tj ET".encode("latin-1")
    objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] "
        b"/Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
        b"<< /Length " + str(len(stream)).encode() + b" >>\nstream\n" + stream + b"\nendstream",
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
        *(extra_objects or []),
    ]

    out = bytearray(b"%PDF-1.4\n")
    offsets = []
    for number, body in enumerate(objects, start=1):
        offsets.append(len(out))
        out += f"{number} 0 obj\n".encode() + body + b"\nendobj\n"

    xref_at = len(out)
    out += f"xref\n0 {len(objects) + 1}\n".encode()
    out += b"0000000000 65535 f \n"
    for offset in offsets:
        out += f"{offset:010d} 00000 n \n".encode()
    out += (
        f"trailer\n<< /Size {len(objects) + 1} /Root 1 0 R{trailer_extra} >>\n"
        f"startxref\n{xref_at}\n%%EOF\n"
    ).encode()
    return bytes(out)


def encrypted_pdf() -> bytes:
    """The same document, declared encrypted in its trailer."""
    return minimal_pdf(
        "a secret",
        extra_objects=[b"<< /Filter /Standard /V 1 /R 2 /O <> /U <> /P -1 >>"],
        trailer_extra=" /Encrypt 6 0 R",
    )


def _assemble(objects: list[bytes]) -> bytes:
    """The xref-and-trailer half of `minimal_pdf`, for fixtures with no text.

    Separate rather than a parameter on `minimal_pdf`, because these two carry
    no content stream at all and threading that through would make the readable
    fixture harder to read for the sake of two callers.
    """
    out = bytearray(b"%PDF-1.4\n")
    offsets = []
    for number, body in enumerate(objects, start=1):
        offsets.append(len(out))
        out += f"{number} 0 obj\n".encode() + body + b"\nendobj\n"
    xref_at = len(out)
    out += f"xref\n0 {len(objects) + 1}\n".encode() + b"0000000000 65535 f \n"
    for offset in offsets:
        out += f"{offset:010d} 00000 n \n".encode()
    out += (
        f"trailer\n<< /Size {len(objects) + 1} /Root 1 0 R >>\nstartxref\n{xref_at}\n%%EOF\n"
    ).encode()
    return bytes(out)


def scanned_pdf() -> bytes:
    """One page whose only content is an image: a scan, with no text layer.

    No text operators anywhere, which is what makes it the real case rather than
    an approximation of it — an extractor has nothing to find, and the only way
    to tell this from a text document is to classify it.
    """
    import zlib

    pixels = zlib.compress(bytes(8 * 8))
    return _assemble(
        [
            b"<< /Type /Catalog /Pages 2 0 R >>",
            b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
            b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] "
            b"/Resources << /XObject << /Im0 5 0 R >> >> /Contents 4 0 R >>",
            b"<< /Length 31 >>\nstream\nq 200 0 0 200 0 0 cm /Im0 Do Q\nendstream",
            b"<< /Type /XObject /Subtype /Image /Width 8 /Height 8 /ColorSpace /DeviceGray "
            b"/BitsPerComponent 8 /Filter /FlateDecode /Length "
            + str(len(pixels)).encode()
            + b" >>\nstream\n"
            + pixels
            + b"\nendstream",
        ]
    )


def cyclic_pages_pdf() -> bytes:
    """A `/Pages` tree that points back at itself, two hops around.

    One of the three shapes the previous extractor's pin was about — it was a
    SIGSEGV there. Kept as a fixture because it is also the input that proved
    "no pages" needs its own refusal: it classifies as `scanned`, and telling an
    operator to OCR a file with no pages in it would be nonsense.
    """
    return _assemble(
        [
            b"<< /Type /Catalog /Pages 2 0 R >>",
            b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
            b"<< /Type /Pages /Parent 2 0 R /Kids [2 0 R] /Count 1 >>",
        ]
    )


class ParsePdfTests(unittest.TestCase):
    def test_a_real_pdf_yields_its_text_and_page_count(self) -> None:
        result = app.parse_pdf(minimal_pdf("New engineers get repository access"))
        self.assertIn("New engineers get repository access", result["text"])
        self.assertEqual(result["metadata"]["pages"], 1)
        self.assertEqual(result["blocks"], [])

    def test_bytes_without_the_magic_are_refused_by_name(self) -> None:
        with self.assertRaises(app.ParseError) as caught:
            app.parse_pdf(b"not a pdf at all")
        self.assertIn("%PDF-", str(caught.exception))

    def test_a_corrupt_pdf_is_refused_without_quoting_its_bytes(self) -> None:
        # Valid magic, garbage after it. The reason names the failure class
        # and never the content — pypdf errors can quote the bytes they choked
        # on, and the failure path is part of the attack surface.
        payload = b"%PDF-1.4\n" + b"\x00\xff" * 64
        with self.assertRaises(app.ParseError) as caught:
            app.parse_pdf(payload)
        self.assertNotIn("\\x00", str(caught.exception))
        self.assertNotIn("xff", str(caught.exception))

    def test_an_encrypted_pdf_is_refused_rather_than_guessed_at(self) -> None:
        # Nothing asserted this branch until the pin moved a major version, and
        # it is the kind of thing a library is entitled to change the spelling
        # of. If it ever stops being true the failure is silent: the parser
        # hands back the undecrypted content streams and the document indexes as
        # whatever those decode to.
        with self.assertRaises(app.ParseError) as caught:
            app.parse_pdf(encrypted_pdf())
        self.assertIn("encrypted", str(caught.exception))

    def test_a_scan_is_refused_rather_than_indexed_as_nothing(self) -> None:
        # The defect this extractor was changed for. A PDF whose only content is
        # an image extracted to `""`, chunked to nothing, wrote no points, and
        # the job reported `indexed` — accepted, returned by no search, and
        # visible only as a `chunk_count` of zero that nothing reads.
        #
        # The refusal has to name the reason. "No text" would be true of a
        # broken file too, and an operator who uploads a scan needs to be told
        # it is a scan, because the remedy is OCR and not a re-upload.
        with self.assertRaises(app.ParseError) as caught:
            app.parse_pdf(scanned_pdf())
        reason = str(caught.exception)
        self.assertIn("scan", reason)
        self.assertIn("OCR", reason)

    def test_a_pdf_with_no_pages_is_not_called_a_scan(self) -> None:
        # A `/Pages` tree that points at itself comes back as zero pages and is
        # classified `scanned`, so keying the refusal on the classification
        # alone would tell an operator to go and OCR a file that is simply
        # broken. Found by running the classifier against it, not by reading.
        with self.assertRaises(app.ParseError) as caught:
            app.parse_pdf(cyclic_pages_pdf())
        reason = str(caught.exception)
        self.assertIn("no pages", reason)
        self.assertNotIn("scan", reason)

    def test_a_text_pdf_reports_what_the_classifier_saw(self) -> None:
        # Carried so the partial case is visible: a document where most pages
        # are scans extracts the rest and would otherwise report success with
        # four fifths of it missing. Empty here, and the point is that the key
        # exists to be read.
        result = app.parse_pdf(minimal_pdf("Reimbursement is capped at twenty euros"))
        self.assertEqual(result["metadata"]["pdf_type"], "text_based")
        self.assertEqual(result["metadata"]["pages_needing_ocr"], [])

    def test_a_failure_message_is_ours_and_never_the_library_s(self) -> None:
        # The reason is matched against and never echoed, so a parser that
        # starts quoting the bytes it choked on cannot leak them through here.
        self.assertIn("encrypted", app._pdf_failure(ValueError("PDF is encrypted")))
        self.assertIn("structure", app._pdf_failure(ValueError("Invalid PDF structure")))
        unknown = app._pdf_failure(ValueError("choked on \x00\xff and /Root 9 0 R"))
        self.assertIn("ValueError", unknown)
        self.assertNotIn("Root", unknown)
        self.assertNotIn("choked", unknown)


if __name__ == "__main__":
    unittest.main()


def _zip(parts: dict[str, str]) -> bytes:
    import io
    import zipfile

    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        for name, body in parts.items():
            archive.writestr(name, body)
    return buffer.getvalue()


def minimal_docx(text: str) -> bytes:
    """A real Word document carrying `text`: the three parts a reader needs and nothing else."""
    return _zip(
        {
            "[Content_Types].xml": (
                '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
                '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
                '<Default Extension="xml" ContentType="application/xml"/>'
                '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
                "</Types>"
            ),
            "_rels/.rels": (
                '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
                '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>'
                "</Relationships>"
            ),
            "word/document.xml": (
                '<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
                f"<w:body><w:p><w:r><w:t>{text}</w:t></w:r></w:p></w:body></w:document>"
            ),
        }
    )


def minimal_odt(text: str) -> bytes:
    """A real OpenDocument text: the mimetype entry and a content part."""
    return _zip(
        {
            "mimetype": "application/vnd.oasis.opendocument.text",
            "content.xml": (
                '<?xml version="1.0"?><office:document-content '
                'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" '
                'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0">'
                f"<office:body><office:text><text:p>{text}</text:p></office:text></office:body>"
                "</office:document-content>"
            ),
        }
    )


DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
ODT = "application/vnd.oasis.opendocument.text"


class ParseDocumentTests(unittest.TestCase):
    """The office formats, through `anydoc`, and the rules every one of them is held to."""

    def test_a_word_document_yields_its_text_and_names_its_format(self) -> None:
        parsed = app.parse_document(minimal_docx("The word deltaleave appears here."), DOCX)
        self.assertIn("deltaleave", parsed["text"])
        self.assertEqual(parsed["metadata"]["format"], "docx")
        self.assertEqual(parsed["blocks"], [])

    def test_an_opendocument_text_and_an_rtf_are_read_too(self) -> None:
        self.assertIn("epsilon", app.parse_document(minimal_odt("epsilon leave"), ODT)["text"])
        rtf = b"{\\rtf1\\ansi The word zetaleave is in this RTF.}"
        self.assertIn("zetaleave", app.parse_document(rtf, "application/rtf")["text"])
        # The spelling IANA registered first is the same format.
        self.assertIn("zetaleave", app.parse_document(rtf, "text/rtf")["text"])

    def test_pdf_still_goes_through_the_pdf_extractor(self) -> None:
        # One table dispatches both, and the PDF row keeps the promises
        # `parse_pdf` makes: the page count is one of them.
        parsed = app.parse_document(minimal_pdf("through the table"), "application/pdf")
        self.assertEqual(parsed["metadata"]["pages"], 1)

    def test_bytes_without_the_format_s_signature_are_refused_by_name(self) -> None:
        with self.assertRaises(app.ParseError) as caught:
            app.parse_document(minimal_pdf("a pdf"), DOCX)
        self.assertIn("docx", str(caught.exception))
        self.assertIn("signature", str(caught.exception))

    def test_a_declaration_the_archive_contradicts_is_refused_without_quoting_it(self) -> None:
        # An `.odt` archive declared as `.docx` has the ZIP signature, so the
        # edge cannot tell them apart; the extractor, told the format, can.
        with self.assertRaises(app.ParseError) as caught:
            app.parse_document(minimal_odt("not a word file"), DOCX)
        reason = str(caught.exception)
        self.assertIn("docx", reason)
        # The part name the extractor complained about must not travel.
        self.assertNotIn("word/document.xml", reason)

    def test_a_document_with_no_text_is_refused_rather_than_indexed_as_nothing(self) -> None:
        with self.assertRaises(app.ParseError) as caught:
            app.parse_document(minimal_docx(""), DOCX)
        self.assertIn("no text", str(caught.exception))

    def test_a_type_outside_the_table_is_refused(self) -> None:
        with self.assertRaises(app.ParseError):
            app.parse_document(b"PK\x03\x04", "application/zip")

    def test_the_extractor_is_never_asked_for_hosted_ocr(self) -> None:
        # `ocr="reject"` is the library's default and is passed anyway: the
        # other value sends the document to a hosted service, and the
        # `airgapped` profile rests on this process reaching nothing.
        import anydoc

        with mock.patch.object(anydoc, "to_markdown_bytes", return_value="x") as convert:
            app.parse_document(minimal_docx("x"), DOCX)
        self.assertEqual(convert.call_args.kwargs.get("ocr"), "reject")
        self.assertEqual(convert.call_args.kwargs.get("format"), "docx")
        self.assertNotIn("api_key", convert.call_args.kwargs)

    def test_the_table_is_the_core_s_table(self) -> None:
        """`FORMATS` against `packages/core/formats.ts`, both directions.

        Read from the TypeScript rather than restated: the edge admits what
        that file lists and the worker dispatches on it, so a row here the
        edge refuses is dead code and a row there this table lacks is a
        document accepted, queued and failed.
        """
        import pathlib
        import re

        source = pathlib.Path(__file__).resolve().parents[2] / "packages" / "core" / "formats.ts"
        rows = re.findall(
            r"\{ contentType: '([^']+)', format: '([^']+)', family: '([^']+)', extension: '[^']+' \}",
            source.read_text(encoding="utf-8"),
        )
        self.assertGreater(len(rows), 1, "the core's table could not be read; the row shape moved")
        core = {content_type: fmt for content_type, fmt, _family in rows}
        self.assertEqual({k: v[0] for k, v in app.FORMATS.items()}, core)
        families = {"pdf": b"%PDF-", "zip": b"PK\x03\x04", "rtf": b"{\\rtf"}
        for content_type, _fmt, family in rows:
            self.assertEqual(app.FORMATS[content_type][1], families[family], content_type)
        aliases = dict(re.findall(r"'([^']+)': '([^']+)',", source.read_text(encoding="utf-8").split("ALIASES")[1].split("}")[0]))
        self.assertEqual(app.FORMAT_ALIASES, aliases)
