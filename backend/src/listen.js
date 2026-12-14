'use strict';
/**
 * Listens on `host`. The default host "::" takes IPv6 and IPv4 together (IPv4 visitors show up as
 * ::ffff:a.b.c.d), so a browser that reaches the node over IPv6 is answered instead of getting
 * ERR_CONNECTION_REFUSED. On a system with IPv6 switched off, "::" fails: fall back to IPv4 only.
 */
function listenAll(server, port, host, onListening) {
  if (host !== '::') return server.listen(port, host, onListening);
  const fallback = (err) => {
    if (!['EAFNOSUPPORT', 'EADDRNOTAVAIL', 'EINVAL'].includes(err.code)) throw err;
    console.warn(`[http] IPv6 is not available here (${err.code}); listening on IPv4 only`);
    server.listen(port, '0.0.0.0', onListening);
  };
  server.once('error', fallback);
  server.listen(port, '::', () => {
    server.removeListener('error', fallback);
    if (onListening) onListening();
  });
  return server;
}

module.exports = { listenAll };
