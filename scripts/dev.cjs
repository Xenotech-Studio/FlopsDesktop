'use strict';
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const { setTimeout: delay } = require('node:timers/promises');
const { launchDevApp } = require('./dev-app.cjs');

function waitForExit(child) {
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => resolve(code ?? (signal ? 1 : 0)));
  });
}

async function waitForWebpack(signal, request = fetch) {
  // webpack holds the HEAD request until compilation finishes. Only retry a completed attempt.
  while (!signal.aborted) {
    try {
      const response = await request('http://localhost:4000', { method: 'HEAD', signal });
      if (response.ok) return;
    } catch (error) {
      if (signal.aborted) return;
      if (error.name !== 'TypeError') throw error;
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
  const webpack = start('yarn', args, { detached: true, stdio: ['ignore', 'inherit', 'inherit'] });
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
    await waitForReady(readiness.signal);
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
