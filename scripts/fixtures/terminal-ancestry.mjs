// Keep terminal launch tests independent of the actual test runner's host.
import child from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';

const original = child.execFileSync;
child.execFileSync = (file, ...args) => file === '/bin/ps' && args[0].includes('ppid=,comm=')
  ? '1 /usr/bin/login' : original(file, ...args);
syncBuiltinESMExports();
