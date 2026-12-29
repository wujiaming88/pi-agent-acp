#!/usr/bin/env node
import {ndJsonStream} from '@agentclientprotocol/sdk';
import {createPiAgent} from './adapter.js';

function outputStream() {
  return new WritableStream({
    write(chunk) {
      return new Promise(resolve => {
        if (process.stdout.write(chunk)) resolve();
        else process.stdout.once('drain', resolve);
      });
    },
  });
}

function inputStream() {
  return new ReadableStream({
    start(controller) {
      process.stdin.on('data', chunk => controller.enqueue(new Uint8Array(chunk)));
      process.stdin.on('end', () => controller.close());
      process.stdin.on('error', error => controller.error(error));
      process.stdin.resume();
    },
  });
}

const pi = createPiAgent({bin: process.env.PI_ACP_PI_BIN || 'pi',
  requestTimeoutMs: Number(process.env.PI_ACP_REQUEST_TIMEOUT_MS) > 0 ? Number(process.env.PI_ACP_REQUEST_TIMEOUT_MS) : 30000});
const connection = pi.router.connect(ndJsonStream(outputStream(), inputStream()));
let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  try { await pi.close(); } catch {}
  try { connection.close?.(); } catch {}
  try { process.stdin.destroy(); } catch {}
  process.exitCode = 0;
  setTimeout(() => process.exit(0), 50).unref();
}
process.on('SIGTERM', () => void stop());
process.on('SIGINT', () => void stop());
connection.closed.then(() => void stop()).catch(() => void stop());
