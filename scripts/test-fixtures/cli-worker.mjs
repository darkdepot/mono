// Keep a real executable on PATH for every gh/vercel request. Only the mock
// response generator is reused. It runs off the test thread because the code
// under test blocks that thread in execFileSync. No TCP listener or network.
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { MessageChannel, Worker, parentPort, receiveMessageOnPort, workerData } from 'node:worker_threads';
import { deployReply } from './deploy-cli.mjs';
import { shipReply } from './ship-cli.mjs';

if (workerData?.fixtureSocket) {
  // Only the test thread can register fixture files. Drain the port before
  // each synchronous CLI call, independent of socket vs message event order.
  const files = new Map();
  function registeredFile(key) {
    let entry;
    while ((entry = receiveMessageOnPort(workerData.registration))) {
      const file = entry.message;
      files.set(file, file);
    }
    if (!files.has(key)) throw new Error('unregistered deploy fixture');
    return files.get(key);
  }
  const server = net.createServer({ allowHalfOpen: true }, client => {
    let request = '';
    client.setEncoding('utf8');
    client.on('data', chunk => { request += chunk; });
    client.on('error', () => client.destroy());
    client.on('end', () => {
      const [key, script, ...args] = request.split('\0');
      try {
        const { status, out, err } = workerData.shipFile
          ? shipReply(workerData.shipFile, args)
          : deployReply(registeredFile(key), process.cwd(), path.basename(script), args);
        client.end([status, out, err].join('\0'));
      } catch (error) {
        client.end(['2', '', error.stack].join('\0'));
      }
    });
  });
  server.listen(workerData.fixtureSocket, () => parentPort.postMessage('ready'));
}

// Restricted local verification can lack a Unix socket or a Perl interpreter.
// In that case each command starts Node with the very same response generator.
function standaloneCli(shipFile) {
  const handler = shipFile ? 'shipReply' : 'deployReply';
  const module = new URL(shipFile ? './ship-cli.mjs' : './deploy-cli.mjs', import.meta.url);
  const params = shipFile ? JSON.stringify(shipFile) : 'process.env.MONO_DEPLOY_FIXTURE, process.cwd(), path.basename(process.argv[1])';
  return {
    script: `#!/usr/bin/env node
const path = require('node:path');
import(${JSON.stringify(module.href)}).then(({ ${handler} }) => {
  const { status, out, err } = ${handler}(${params}, process.argv.slice(2));
  process.stdout.write(out);
  process.stderr.write(err);
  process.exitCode = status;
});
`,
    close() {},
    register() {},
  };
}

export const standalone = standaloneCli();
export const startDeployCli = () => startCli();
export const startShipCli = file => startCli(file);

async function startCli(shipFile) {
  const fallback = shipFile ? standaloneCli(shipFile) : standalone;
  if (!fs.existsSync('/usr/bin/perl')) return fallback;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-deploy-cli-'));
  const socket = path.join(dir, 'cli.sock');
  if (Buffer.byteLength(socket) >= 100) {
    fs.rmdirSync(dir);
    return fallback;
  }
  // Ask the host Perl for its native constants and sockaddr once per server.
  // Every client still gets a separate process, without reloading Socket.
  const address = spawnSync('/usr/bin/perl', ['-MSocket', '-e',
    'print join(" ", AF_UNIX, SOCK_STREAM, unpack("H*", sockaddr_un($ARGV[0])))', '--', socket],
    { encoding: 'utf8' });
  const packed = address.status === 0 && /^(\d+) (\d+) ((?:[0-9a-f]{2})+)$/.exec(address.stdout);
  if (!packed) {
    fs.rmdirSync(dir);
    return fallback;
  }
  const [, family, type, hex] = packed;
  const { port1, port2 } = new MessageChannel();
  const worker = new Worker(new URL(import.meta.url), {
    workerData: { fixtureSocket: socket, shipFile, registration: port2 }, transferList: [port2],
  });
  const close = async () => {
    port1.close();
    await worker.terminate();
    fs.rmSync(dir, { recursive: true, force: true });
  };
  try {
    await once(worker, 'message');
  } catch (error) {
    await close();
    if (['EPERM', 'EACCES'].includes(error.code)) return fallback;
    throw error;
  }
  // NUL separates arguments without shell parsing or losing empty strings.
  // The socket lives in this process's private (0700) temp directory.
  const script = `#!/usr/bin/perl
socket(my $s, ${family}, ${type}, 0) or die $!;
connect($s, pack("H*", "${hex}")) or die $!;
my $input = join("\\0", $ENV{MONO_DEPLOY_FIXTURE}, $0, @ARGV);
while (length($input)) {
  my $n = syswrite($s, $input) or die $!;
  substr($input, 0, $n, "");
}
shutdown($s, 1) or die $!;
local $/;
my ($status, $out, $err) = split /\\0/, <$s>, 3;
die "invalid fixture CLI reply" unless defined $err;
print STDOUT $out;
print STDERR $err;
exit $status;
`;
  return { script, close, register: file => port1.postMessage(file) };
}
