"""Pause only the exact resume page's PostgreSQL Bind in an owned smoke."""
import contextlib
import socket
import socketserver
import struct
import threading
import uuid


def read_exact(connection, size):
    data = bytearray()
    while len(data) < size:
        chunk = connection.recv(size - len(data))
        if not chunk:
            raise EOFError
        data.extend(chunk)
    return bytes(data)


def target_binding(tail):
    format_count = struct.unpack_from('!H', tail)[0]
    formats = struct.unpack_from(f'!{format_count}H', tail, 2)
    offset = 2 + 2 * format_count
    count = struct.unpack_from('!H', tail, offset)[0]
    if count != 3:
        return None
    offset += 2
    values = []
    for _ in range(count):
        length = struct.unpack_from('!i', tail, offset)[0]
        offset += 4
        if length < 0:
            return None
        values.append(tail[offset:offset + length])
        offset += length
    if formats not in ((1,), (1, 1, 1)):
        return None
    room, after, limit = values
    if (len(room), len(after), len(limit)) != (16, 8, 8):
        return None
    return room, *struct.unpack('!qq', after + limit)


class PgReplayGate:
    def __init__(self):
        self.target = None
        self.lock = threading.Lock()
        self.arrived = threading.Event()
        self.released = threading.Event()

    def arm(self, room, after, limit):
        with self.lock:
            if self.target or self.arrived.is_set():
                raise RuntimeError('the owned replay gate can pause only one query')
            self.target = (uuid.UUID(room).bytes, after, limit)

    def wait(self, timeout):
        if not self.arrived.wait(timeout):
            raise RuntimeError('expected exact PostgreSQL replay Bind did not arrive')

    def release(self):
        self.released.set()

    def check(self, binding):
        with self.lock:
            if binding is None or binding != self.target:
                return
            self.target = None
            self.arrived.set()
        if not self.released.wait(20):
            raise TimeoutError('owned replay gate was never released')

    @contextlib.contextmanager
    def serve(self, upstream_port):
        gate = self

        class Server(socketserver.ThreadingTCPServer):
            daemon_threads = True

        class Handler(socketserver.BaseRequestHandler):
            def handle(self):
                try:
                    with socket.create_connection(('127.0.0.1', upstream_port)) as upstream:
                        self.forward_connection(upstream)
                except (OSError, EOFError):
                    return

            def forward_connection(self, upstream):
                def responses():
                    try:
                        while chunk := upstream.recv(65536):
                            self.request.sendall(chunk)
                    except OSError:
                        pass

                # The owned fixture explicitly disables PostgreSQL TLS. The
                # initial startup packet has a length but no message tag.
                start = read_exact(self.request, 4)
                size = struct.unpack('!I', start)[0]
                if not 8 <= size <= 8192:
                    raise OSError('invalid startup packet in owned PostgreSQL smoke')
                upstream.sendall(start + read_exact(self.request, size - 4))
                relay = threading.Thread(target=responses, daemon=True)
                relay.start()
                replay_statements = set()
                try:
                    while True:
                        header = read_exact(self.request, 5)
                        length = struct.unpack_from('!I', header, 1)[0]
                        if not 4 <= length <= 32 * 1024 * 1024:
                            raise OSError('invalid frame in owned PostgreSQL smoke')
                        payload = read_exact(self.request, length - 4)
                        tag = header[:1]
                        if tag == b'P':
                            name, query, _ = payload.split(b'\0', 2)
                            if b'delivery_ordinal > $2' in query and b'ORDER BY delivery_ordinal\n' in query:
                                replay_statements.add(name)
                            else:
                                replay_statements.discard(name)
                        elif tag == b'B':
                            _, statement, tail = payload.split(b'\0', 2)
                            if statement in replay_statements:
                                gate.check(target_binding(tail))
                        elif tag == b'C' and payload.startswith(b'S'):
                            replay_statements.discard(payload[1:-1])
                        upstream.sendall(header + payload)
                finally:
                    with contextlib.suppress(OSError):
                        upstream.shutdown(socket.SHUT_RDWR)
                    with contextlib.suppress(OSError):
                        self.request.shutdown(socket.SHUT_RDWR)
                    relay.join(2)

        with Server(('127.0.0.1', 0), Handler) as listener:
            thread = threading.Thread(target=listener.serve_forever, daemon=True)
            thread.start()
            try:
                yield listener.server_address[1]
            finally:
                self.release()
                listener.shutdown()
                thread.join(2)
