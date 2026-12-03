const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const http = require('node:http');
const cp = require('node:child_process');

// 上传会话模式：文件先 PUT 到临时会话目录，处理结果再从同一路径下载。
test('upload session flow: concat, frame extraction and download', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ffmpeg-tools-http-'));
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
            req.headers.host = '127.0.0.1:0';
            return handler(req, res);
          });
          server.once('listening', () => { port = server.address().port; resolveListening(); });
          return server;
        } };
        return require(name);
      },
    };
    vm.runInNewContext(source, sandbox, { filename: 'server.js' });
    await listening;
    const base = `http://127.0.0.1:${port}`;

    assert.equal((await fetch(base)).status, 200);
    const page = await fs.readFile(path.join(__dirname, 'index.html'), 'utf8');
    assert.equal(/choose-directory/.test(page), false, '页面不应再依赖本机选择文件夹');
    assert.match(page, /\/api\/session/);

    const { sessionId } = await (await fetch(`${base}/api/session`, { method: 'POST' })).json();
    assert.match(sessionId, /^[a-f0-9]{32}$/);

    const upload = async (name) => {
      const response = await fetch(`${base}/api/session/${sessionId}/${encodeURIComponent(name)}`, {
        method: 'PUT', body: await fs.readFile(path.join(directory, name)),
      });
      return { status: response.status, body: await response.json() };
    };
    assert.equal((await upload('red.mp4')).status, 200);
    assert.equal((await upload('blue.mp4')).status, 200);
    assert.equal((await upload('red.mp4')).status, 409, '同名文件应拒绝覆盖');
    const traversal = await fetch(`${base}/api/session/${sessionId}/${encodeURIComponent('../escape.mp4')}`, {
      method: 'PUT', body: Buffer.from('x'),
    });
    assert.equal(traversal.status, 400);

    const merge = async (overrides) => {
      const response = await fetch(`${base}/api/concat`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId, files: ['red.mp4', 'blue.mp4'], output: 'fade.mp4', transition: 'fade', fadeDuration: 0.3, ...overrides }),
      });
      return { status: response.status, body: await response.json() };
    };
    const result = await merge({});
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.ok, true);
    assert.match(result.body.downloadUrl, /\/api\/session\/[a-f0-9]{32}\/fade\.mp4$/);
    const download = await fetch(`${base}${result.body.downloadUrl}`);
    assert.equal(download.status, 200);
    assert.equal(download.headers.get('content-disposition'), 'attachment; filename="fade.mp4"');
    const fadeFile = path.join(directory, 'fade.mp4');
    await fs.writeFile(fadeFile, Buffer.from(await download.arrayBuffer()));
    const duration = Number(cp.execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', fadeFile], { encoding: 'utf8' }).trim());
    assert.ok(Math.abs(duration - 1.7) < 0.12, `unexpected duration ${duration}`);
    assert.equal((await merge({ fadeDuration: 2 })).status, 400, '淡化时长超过片段应拒绝');
    assert.equal((await merge({ transition: 'copy', output: 'copy.mp4' })).status, 200);

    const extract = async (position, output) => {
      const response = await fetch(`${base}/api/extract-frame`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId, file: 'copy.mp4', position, output }),
      });
      return { status: response.status, body: await response.json() };
    };
    for (const position of ['first', 'last']) {
      const output = `${position}.png`;
      const image = await extract(position, output);
      assert.equal(image.status, 200, JSON.stringify(image.body));
      const downloaded = await fetch(`${base}${image.body.downloadUrl}`);
      assert.equal(downloaded.status, 200);
      assert.equal(downloaded.headers.get('content-type'), 'image/png');
      const file = path.join(directory, output);
      await fs.writeFile(file, Buffer.from(await downloaded.arrayBuffer()));
      const pixels = cp.execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1']);
      assert.equal(pixels.length, 160 * 120 * 3);
      if (position === 'first') assert.ok(pixels[0] > 200 && pixels[2] < 50, 'first frame should be red');
      else assert.ok(pixels[2] > 200 && pixels[0] < 50, 'last frame should be blue');
    }
    const existing = await fs.readFile(path.join(directory, 'first.png'));
    assert.equal((await extract('first', 'first.png')).status, 400);
    assert.deepEqual(await fs.readFile(path.join(directory, 'first.png')), existing, '同名结果不应被覆盖');
    assert.equal((await extract('first', '../escape.png')).status, 400);
    assert.equal((await fetch(`${base}/api/session/deadbeefdeadbeefdeadbeefdeadbeef/copy.mp4`)).status, 404);
  } finally {
    if (server) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
    await fs.rm(directory, { recursive: true, force: true });
  }
});
