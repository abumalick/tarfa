import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** The CA boxes trust for the hosts the egress proxy brokers; its certificate permits no other names. */
export interface BoxCa {
  cert: string;
  /** A key and certificate for `host`, signed by the CA, made on first use and kept in memory. */
  leaf(host: string): { key: string; cert: string };
}

const HOST = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/;
// What the CA can sign at all, checked by every client: github.com and the names under it. A stolen
// key impersonates nothing else to a box.
const CA_PERMITTED = 'github.com';

function openssl(args: string[], input?: string): string {
  return execFileSync('openssl', args, { input, stdio: ['pipe', 'pipe', 'pipe'] }).toString('utf8');
}

/**
 * `<dir>/ca.key` (0600) and `<dir>/ca.crt`, made once. Two processes making it at once both build
 * one in a dir of their own and rename it into place: the first wins, the other reads the winner's.
 */
export function ensureBoxCa(dir: string): BoxCa {
  if (!existsSync(join(dir, 'ca.crt'))) {
    const part = `${dir}.${randomBytes(4).toString('hex')}.part`;
    mkdirSync(part, { recursive: true, mode: 0o700 });
    try {
      const key = openssl(['genpkey', '-algorithm', 'EC', '-pkeyopt', 'ec_paramgen_curve:P-256']);
      writeFileSync(join(part, 'ca.key'), key, { mode: 0o600 });
      const cert = openssl(
        ['req', '-x509', '-new', '-key', join(part, 'ca.key'), '-days', '3650', '-subj', '/CN=tarfa-box broker CA', '-addext', 'basicConstraints=critical,CA:TRUE,pathlen:0', '-addext', 'keyUsage=critical,keyCertSign,cRLSign', '-addext', `nameConstraints=critical,permitted;DNS:${CA_PERMITTED}`],
      );
      writeFileSync(join(part, 'ca.crt'), cert, { mode: 0o644 });
      try {
        renameSync(part, dir);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'EEXIST' && code !== 'ENOTEMPTY') throw error;
      }
    } finally {
      rmSync(part, { recursive: true, force: true });
    }
  }
  const caKey = join(dir, 'ca.key');
  const caCert = join(dir, 'ca.crt');
  const cert = readFileSync(caCert, 'utf8');
  const leaves = new Map<string, { key: string; cert: string }>();
  return {
    cert,
    leaf(host) {
      if (!HOST.test(host)) throw new Error(`not a host name: ${JSON.stringify(host)}`);
      const known = leaves.get(host);
      if (known) return known;
      const key = openssl(['genpkey', '-algorithm', 'EC', '-pkeyopt', 'ec_paramgen_curve:P-256']);
      const work = join(dir, `.leaf.${randomBytes(4).toString('hex')}`);
      mkdirSync(work, { mode: 0o700 });
      const keyFile = join(work, 'key.pem');
      const extFile = join(work, 'ext.cnf');
      writeFileSync(keyFile, key, { mode: 0o600 });
      writeFileSync(extFile, `subjectAltName=DNS:${host}\nbasicConstraints=CA:FALSE\nkeyUsage=digitalSignature\nextendedKeyUsage=serverAuth\n`, { mode: 0o600 });
      try {
        const csr = openssl(['req', '-new', '-key', keyFile, '-subj', `/CN=${host}`]);
        const signed = openssl(['x509', '-req', '-CA', caCert, '-CAkey', caKey, '-set_serial', `0x${randomBytes(16).toString('hex')}`, '-days', '825', '-extfile', extFile], csr);
        const made = { key, cert: signed };
        leaves.set(host, made);
        return made;
      } finally {
        rmSync(work, { recursive: true, force: true });
      }
    },
  };
}
