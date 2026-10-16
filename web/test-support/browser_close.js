// Browser CLIENT close constraints, not constraints on incoming server events.
// Native close is asynchronous: only the fixture's real close-event step may
// change CLOSING to CLOSED. Invalid codes must leave readyState unchanged.
export function beginBrowserClose(socket, code = 1000) {
  if (code !== 1000 && (!Number.isInteger(code) || code < 3000 || code > 4999)) {
    throw new DOMException('Invalid client WebSocket close code', 'InvalidAccessError');
  }
  if (socket.readyState < 2) socket.readyState = 2;
}
