#!/usr/bin/env node
// A box's ssh: a box reaches no SSH port, so this asks the host, through the egress proxy, to run
// the command under one of the box's grants. The host picks the key, the options and the target;
// only the words after `user@host` are sent on. Exit 255, like ssh, when nothing ran.
'use strict';
const http = require('node:http');

const GRANT_HOST = 'grant.tarfa-box.internal';

function fail(message) {
  process.stderr.write(`ssh (tarfa box): ${message}\n`);
  process.exit(255);
}

async function readStdin() {
  // -n: ssh's own "stdin from /dev/null", for a caller whose stdin never closes.
  if (process.stdin.isTTY || process.argv.slice(2).some((a) => /^-[46AaCfGgKkMNnqsTtVvXxYy]*n[46AaCfGgKkMNnqsTtVvXxYy]*$/.test(a))) return Buffer.alloc(0);
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks);
}

async function main() {
  let proxy;
  try {
    proxy = new URL(process.env.HTTP_PROXY || process.env.http_proxy || '');
  } catch {
    fail('no HTTP_PROXY: this box cannot ask the host');
  }
  const stdin = await readStdin();
  const body = JSON.stringify({ argv: process.argv.slice(2), stdin: stdin.toString('base64') });
  const headers = { host: GRANT_HOST, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) };
  if (proxy.password) headers['proxy-authorization'] = `Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString('base64')}`;
  const req = http.request(
    {
      host: proxy.hostname,
      port: proxy.port || 80,
      method: 'POST',
      path: `http://${GRANT_HOST}/run`,
      headers,
    },
    (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        if (res.statusCode !== 200) fail(text.trim() || `refused (${res.statusCode})`);
        let reply;
        try {
          reply = JSON.parse(text);
        } catch {
          fail('malformed reply from the host');
        }
        process.stdout.write(Buffer.from(reply.stdout, 'base64'), () => {
          process.stderr.write(Buffer.from(reply.stderr, 'base64'), () => {
            // A cut result must not pass for a whole one.
            if (reply.truncated) fail('the output was cut at the host\'s limit');
            process.exit(reply.code);
          });
        });
      });
    },
  );
  req.on('error', (error) => fail(`cannot reach the host: ${error.message}`));
  req.end(body);
}

main();
