const { spawn } = require('node:child_process');
const { performance } = require('node:perf_hooks');
const net = require('node:net');
const path = require('node:path');
const WebSocket = require('ws');

const projectDir = __dirname;
const durationMs = Number(process.argv[2] || 5000);
const frameSizeBytes = Number(process.argv[3] || 16384);

if (!Number.isInteger(durationMs) || durationMs <= 0) {
  throw new Error('Duration must be a positive integer in milliseconds.');
}
if (!Number.isInteger(frameSizeBytes) || frameSizeBytes < 4) {
  throw new Error('Frame size must be an integer of at least 4 bytes.');
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function findFreePort() {
  const probe = net.createServer();
  await new Promise((resolve, reject) => {
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', resolve);
  });
  const { port } = probe.address();
  await new Promise((resolve, reject) => {
    probe.close((error) => error ? reject(error) : resolve());
  });
  return port;
}

async function startRelay(port, child) {
  const baseUrl = `http://127.0.0.1:${port}`;
  for (let attempt = 0; attempt < 50; attempt++) {
    if (child.exitCode !== null) {
      throw new Error(`Relay exited with code ${child.exitCode}.`);
    }
    try {
      const response = await fetch(`${baseUrl}/health`);
      if (response.ok) return baseUrl;
    } catch (error) {
      await delay(100);
    }
  }
  throw new Error('Relay did not start in time.');
}

async function connectViewer(baseUrl) {
  const socketUrl = `${baseUrl.replace('http:', 'ws:')}/ws?type=viewer`;
  const socket = new WebSocket(socketUrl);
  await new Promise((resolve, reject) => {
    socket.once('open', resolve);
    socket.once('error', reject);
  });
  return socket;
}

async function stopChild(child) {
  if (child.exitCode !== null) return;
  const stopped = new Promise((resolve) => child.once('exit', resolve));
  child.kill();
  await stopped;
}

async function runBenchmark() {
  const port = await findFreePort();
  const child = spawn(process.execPath, [path.join(projectDir, 'server.js')], {
    cwd: projectDir,
    env: { ...process.env, PORT: String(port) },
    stdio: 'ignore'
  });
  let socket;

  try {
    const baseUrl = await startRelay(port, child);
    socket = await connectViewer(baseUrl);

    let receivedFrames = 0;
    socket.on('message', (_data, isBinary) => {
      if (isBinary) receivedFrames++;
    });

    const frame = Buffer.alloc(frameSizeBytes);
    frame[0] = 0xff;
    frame[1] = 0xd8;
    frame[frame.length - 2] = 0xff;
    frame[frame.length - 1] = 0xd9;

    let uploadedFrames = 0;
    const startedAt = performance.now();
    const deadline = startedAt + durationMs;
    while (performance.now() < deadline) {
      const response = await fetch(`${baseUrl}/camera/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'image/jpeg' },
        body: frame
      });
      if (!response.ok) {
        throw new Error(`Frame upload failed with HTTP ${response.status}.`);
      }
      uploadedFrames++;
    }
    const uploadElapsedSeconds = (performance.now() - startedAt) / 1000;
    await delay(100);

    const elapsedSeconds = (performance.now() - startedAt) / 1000;
    const deliveredFps = receivedFrames / elapsedSeconds;
    const uploadFps = uploadedFrames / uploadElapsedSeconds;
    const droppedFrames = Math.max(0, uploadedFrames - receivedFrames);
    console.log('Rat Cam relay FPS benchmark (synthetic frames, local relay)');
    console.log(`Duration: ${elapsedSeconds.toFixed(2)} s`);
    console.log(`Frame size: ${frameSizeBytes} bytes`);
    console.log(`Uploaded: ${uploadedFrames} (${uploadFps.toFixed(1)} FPS)`);
    console.log(`Delivered to viewer: ${receivedFrames} (${deliveredFps.toFixed(1)} FPS)`);
    console.log(`Not delivered: ${droppedFrames}`);
  } finally {
    if (socket && socket.readyState === WebSocket.OPEN) {
      socket.close();
    }
    await stopChild(child);
  }
}

runBenchmark().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});