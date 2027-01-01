'use strict';
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { createInterface } = require('node:readline');
const { setTimeout: delay } = require('node:timers/promises');
const { launchDevApp } = require('./dev-app.cjs');

function waitForExit(child) {
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => resolve(code ?? (signal ? 1 : 0)));
  });
}

async function waitForWebpack(signal, serverId, request = fetch) {
  // macOS can have different listeners on the two loopback addresses.
  // Keep just one HEAD pending while webpack compiles.
  const addresses = ['http://[::1]:4000', 'http://127.0.0.1:4000'];
  const started = Date.now();
  let nextReport = started + 10000;
  while (!signal.aborted) {
    const failures = [];
    for (const address of addresses) {
      const pending = setTimeout(() => {
        console.warn(`[dev] Still waiting for webpack HEAD ${address} after 30 seconds`);
      }, 30000);
      try {
        const response = await request(address, { method: 'HEAD', signal, redirect: 'manual' });
        if (response.ok && response.headers.get('X-Flops-Dev-Server') === serverId) {
          console.log(`[dev] webpack ready at ${address} after ${Date.now() - started} ms`);
          return;
        }
        const reason = response.ok ? 'wrong server' : `HTTP ${response.status}`;
        failures.push(`${address} ${reason}`);
      } catch (error) {
        if (signal.aborted) return;
        if (error.name !== 'TypeError') throw error;
        failures.push(`${address} ${error.cause?.code || error.message}`);
      } finally {
        clearTimeout(pending);
      }
    }
    if (Date.now() >= nextReport) {
      console.warn(`[dev] Waiting for webpack. ${failures.join(', ')}`);
      nextReport = Date.now() + 30000;
    }
    await delay(250);
  }
}

async function runMacDev({ start = spawn, launch = launchDevApp, waitForReady = waitForWebpack,
  signals = process, stopWebpack = pid => process.kill(-pid, 'SIGTERM') } = {}) {
  const readiness = new AbortController();
  let stopping = false;
  let electron;
  // Keep the terminal's Ctrl+C out of Electron and the detached Core.
  const args = ['start'];
  // Webpack refreshes its status in place on a TTY, but appends a line per update in pipes.
  if (process.stderr.isTTY && process.env.TERM !== 'dumb') args.push('--progress');
  const serverId = randomUUID();
  const webpack = start('yarn', args, {
    detached: true,
    stdio: ['ignore', 'inherit', 'inherit'],
    env: { ...process.env, FLOPS_DEV_SERVER_ID: serverId },
  });
  function stop() {
    if (stopping) return;
    stopping = true;
    readiness.abort();
    electron?.stdin.end();
    if (webpack.pid && webpack.exitCode === null && webpack.signalCode === null) {
      try {
        stopWebpack(webpack.pid);
      } catch (error) {
        if (error.code !== 'ESRCH') throw error;
      }
    }
  }
  const events = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  for (const event of events) signals.on(event, stop);
  const webpackExit = waitForExit(webpack).then(code => {
    if (!stopping) {
      process.exitCode = code || 1;
      stop();
    }
  }, error => {
    console.error(error.message);
    process.exitCode = 1;
    stop();
  });
  try {
    await waitForReady(readiness.signal, serverId);
    while (!stopping) {
      electron = await launch({ supervised: true, isStopping: () => stopping });
      if (!electron) break;
      let relaunch = false;
      const output = createInterface({ input: electron.stdout });
      output.on('line', line => {
        if (line === '[flops-dev] relaunch requested') relaunch = true;
        else console.log(line);
      });
      const code = await waitForExit(electron);
      electron = undefined;
      if (stopping) break;
      if (code || !relaunch) {
        process.exitCode = code;
        break;
      }
    }
  } finally {
    stop();
    await webpackExit;
    for (const event of events) signals.off(event, stop);
  }
}

async function main() {
  if (process.platform === 'darwin') return runMacDev();
  const { result } = require('concurrently')([
    'yarn start',
    'wait-on http://localhost:4000 && node scripts/dev-app.cjs',
  ]);
  await result;
}

module.exports = { runMacDev, waitForWebpack };
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
