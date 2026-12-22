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
import { packReply } from './pack-cli.mjs';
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
      try {
        let reply;
        if (workerData.mode === 'pack') {
          const [key, script, ppid, cwd, claudeConfigDir, home, codexHome, listFault, ...args] = request.split('\0');
          reply = packReply({
            tmp: registeredFile(key), cwd, tool: path.basename(script), ppid, claudeConfigDir, home, codexHome, listFault,
          }, args);
        } else {
          const [key, script, ...args] = request.split('\0');
          reply = workerData.shipFile
            ? shipReply(workerData.shipFile, args)
            : deployReply(registeredFile(key), process.cwd(), path.basename(script), args);
        }
        const { status, out, err } = reply;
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
function standaloneCli(shipFile, mode = 'deploy') {
  if (mode === 'pack') {
    const module = new URL('./pack-cli.mjs', import.meta.url);
    return {
      script: `#!${process.execPath}
const path = require('node:path');
import(${JSON.stringify(module.href)}).then(({ packReply }) => {
  const { status, out, err } = packReply({
    tmp: process.env.PACK_FIXTURE,
    cwd: process.cwd(),
    tool: path.basename(process.argv[1]),
    ppid: process.ppid,
    claudeConfigDir: process.env.CLAUDE_CONFIG_DIR ?? '',
    home: process.env.HOME ?? '',
    codexHome: process.env.CODEX_HOME ?? '',
    listFault: process.env.PACK_CODEX_LIST_FAULT ?? '',
  }, process.argv.slice(2));
  process.stdout.write(out);
  process.stderr.write(err);
  process.exitCode = status;
});
`,
      close() {},
      register() {},
    };
  }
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
export const startPackCli = () => startCli(undefined, 'pack');

async function startCli(shipFile, mode = 'deploy') {
  const fallback = mode === 'pack' ? standaloneCli(undefined, 'pack') : shipFile ? standaloneCli(shipFile) : standalone;
  if (!fs.existsSync('/usr/bin/perl')) return fallback;
  const makeDir = base => fs.mkdtempSync(path.join(base, 'mc-'));
  let dir = makeDir(os.tmpdir());
  let socket = path.join(dir, 's');
  if (Buffer.byteLength(socket) >= 100) {
    fs.rmdirSync(dir);
    try {
      dir = makeDir('/tmp');
      socket = path.join(dir, 's');
    } catch {
      return fallback;
    }
    if (Buffer.byteLength(socket) >= 100) {
      fs.rmdirSync(dir);
      return fallback;
    }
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
    workerData: { fixtureSocket: socket, shipFile, mode, registration: port2 }, transferList: [port2],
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
  const payload = mode === 'pack'
    ? 'my $cwd = (@ARGV && $ARGV[-1] eq "project") ? do { require Cwd; Cwd::getcwd() } : "";\nmy $input = join("\\0", $ENV{PACK_FIXTURE} // "", $0, getppid, $cwd, $ENV{CLAUDE_CONFIG_DIR} // "", $ENV{HOME} // "", $ENV{CODEX_HOME} // "", $ENV{PACK_CODEX_LIST_FAULT} // "", @ARGV);'
    : 'my $input = join("\\0", $ENV{MONO_DEPLOY_FIXTURE}, $0, @ARGV);';
  const script = `#!/usr/bin/perl
socket(my $s, ${family}, ${type}, 0) or die $!;
connect($s, pack("H*", "${hex}")) or die $!;
${payload}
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
