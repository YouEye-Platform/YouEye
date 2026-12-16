import { connect } from 'node:tls';

/**
 * When the certificate a TLS server serves for `servername` expires: a TLS connect to `address`:`port` that reads the
 * peer certificate and sends nothing. null when the server can't be reached, offers no certificate, or doesn't
 * finish the handshake within `timeoutMs`. The chain is not checked here: an expired or self-issued certificate is
 * what this reads, not a reason to fail.
 */
export function certificateExpiry(address: string, servername: string, timeoutMs = 10_000, port = 443): Promise<Date | null> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (value: Date | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(value);
    };
    const socket = connect({ host: address, port, servername, rejectUnauthorized: false }, () => {
      const validTo = socket.getPeerCertificate()?.valid_to;
      const expiry = validTo ? new Date(validTo) : null;
      finish(expiry && Number.isFinite(expiry.getTime()) ? expiry : null);
    });
    const timer = setTimeout(() => finish(null), timeoutMs);
    socket.on('error', () => finish(null));
  });
}
