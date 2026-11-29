const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const http = require('node:http');
const cp = require('node:child_process');

// Only the native folder dialog is mocked. HTTP, ffprobe, and FFmpeg are real.
test('HTTP merge uses probed durations for crossfade and keeps serving after errors', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'mp4-joiner-http-'));
  let server;
  try {
    for (const color of ['red', 'blue']) {
      cp.execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', `color=c=${color}:s=160x120:r=30:d=1`, '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-c:v', 'libx264', '-c:a', 'aac', '-shortest', path.join(directory, `${color}.mp4`)]);
    }
    const source = await fs.readFile(path.join(__dirname, 'server.js'), 'utf8');
    let port;
    let resolveListening;
    const listening = new Promise((resolve) => { resolveListening = resolve; });
    const sandbox = {
      __dirname,
      console: { log() {}, error() {} },
      process: { env: { PORT: '0' }, pid: process.pid },
      require(name) {
        if (name === 'node:http') return { ...http, createServer(handler) {
          server = http.createServer((req, res) => {
            // The source's expected Host is 127.0.0.1:0; preserve its validation.
            req.headers.host = '127.0.0.1:0';
            return handler(req, res);
          });
          server.once('listening', () => { port = server.address().port; resolveListening(); });
          return server;
        } };
        if (name === 'node:child_process') return { ...cp, spawn(command, args, options) {
          if (command === 'osascript') return cp.spawn(process.execPath, ['-e', `console.log(${JSON.stringify(directory)})`], options);
          return cp.spawn(command, args, options);
        } };
        return require(name);
      },
    };
    vm.runInNewContext(source, sandbox, { filename: 'server.js' });
    await listening;
    const base = `http://127.0.0.1:${port}`;
    const selection = await (await fetch(`${base}/api/choose-directory`)).json();
    assert.equal(selection.directory, directory);
    const merge = async (overrides) => {
      const response = await fetch(`${base}/api/concat`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ directory, directoryToken: selection.token, files: ['red.mp4', 'blue.mp4'], output: 'fade.mp4', transition: 'fade', fadeDuration: 0.3, ...overrides }),
      });
      return { status: response.status, body: await response.json() };
    };
    const result = await merge({});
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.ok, true);
    const duration = Number(cp.execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', path.join(directory, 'fade.mp4')], { encoding: 'utf8' }).trim());
    assert.ok(Math.abs(duration - 1.7) < 0.12, `unexpected duration ${duration}`);
    const invalid = await merge({ fadeDuration: 2 });
    assert.equal(invalid.status, 400);
    const copy = await merge({ transition: 'copy', output: 'copy.mp4' });
    assert.equal(copy.status, 200, JSON.stringify(copy.body));
    const extract = async (position, output) => {
      const response = await fetch(`${base}/api/extract-frame`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ directory, directoryToken: selection.token, file: 'copy.mp4', position, output }),
      });
      return { status: response.status, body: await response.json() };
    };
    for (const position of ['first', 'last']) {
      const output = `${position}.png`;
      const image = await extract(position, output);
      assert.equal(image.status, 200, JSON.stringify(image.body));
      const pixels = cp.execFileSync('ffmpeg', ['-v', 'error', '-i', path.join(directory, output), '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1']);
      assert.equal(pixels.length, 160 * 120 * 3);
      if (position === 'first') assert.ok(pixels[0] > 200 && pixels[2] < 50, 'first frame should be red');
      else assert.ok(pixels[2] > 200 && pixels[0] < 50, 'last frame should be blue');
    }
    const existing = await fs.readFile(path.join(directory, 'first.png'));
    assert.equal((await extract('last', 'first.png')).status, 400);
    assert.deepEqual(await fs.readFile(path.join(directory, 'first.png')), existing, 'existing image must not be overwritten');
    assert.equal((await extract('first', '../escape.png')).status, 400);
    assert.equal((await fetch(base)).status, 200);
  } finally {
    if (server) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
    await fs.rm(directory, { recursive: true, force: true });
  }
});
