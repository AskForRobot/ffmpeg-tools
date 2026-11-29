const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { URL } = require('node:url');

const root = __dirname;
const port = Number(process.env.PORT || 8765);
const mimeTypes = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  if (req.method === 'POST' && url.pathname === '/api/concat') {
    let body = '';
    for await (const chunk of req) {
      body += chunk;
      if (body.length > 2_000_000) {
        res.writeHead(413).end(JSON.stringify({ error: 'Request too large' }));
        return;
      }
    }
    let request;
    try { request = JSON.parse(body); } catch {
      res.writeHead(400).end(JSON.stringify({ error: 'Invalid JSON' }));
      return;
    }
    const { directory, files, output } = request;
    if (typeof directory !== 'string' || !path.isAbsolute(directory) || !(await fs.stat(directory).catch(() => null))?.isDirectory() || !Array.isArray(files) || files.length < 2 || files.length > 100 || files.some((name) => typeof name !== 'string' || path.basename(name) !== name || !name.toLowerCase().endsWith('.mp4')) || typeof output !== 'string' || path.basename(output) !== output || !output.toLowerCase().endsWith('.mp4')) {
      res.writeHead(400).end(JSON.stringify({ error: 'Invalid paths, filenames, or file count' }));
      return;
    }
    if (files.includes(output)) {
      res.writeHead(400).end(JSON.stringify({ error: 'Output filename must differ from all input filenames' }));
      return;
    }
    let listPath;
    try {
      for (const name of files) {
        const stat = await fs.stat(path.join(directory, name));
        if (!stat.isFile()) throw new Error(`Not a file: ${name}`);
      }
      listPath = path.join(directory, `.mp4-joiner-${process.pid}-${Date.now()}.txt`);
      const contents = files.map((name) => `file '${name.replaceAll("'", "'\\''")}'`).join('\n') + '\n';
      await fs.writeFile(listPath, contents, { flag: 'wx' });
    } catch (error) {
      if (listPath) await fs.rm(listPath, { force: true }).catch(() => {});
      res.writeHead(400).end(JSON.stringify({ error: `Unable to prepare input files: ${error.message}` }));
      return;
    }
    const args = ['-hide_banner', '-y', '-f', 'concat', '-safe', '0', '-i', path.basename(listPath), '-c', 'copy', '-movflags', '+faststart', output];
    const child = spawn('ffmpeg', args, { cwd: directory, shell: false });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr = (stderr + chunk).slice(-8000); });
    child.on('error', async (error) => {
      await fs.rm(listPath, { force: true }).catch(() => {});
      if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: `Unable to start FFmpeg: ${error.message}` }));
    });
    child.on('close', async (code) => {
      await fs.rm(listPath, { force: true }).catch(() => {});
      if (res.headersSent) return;
      res.writeHead(code === 0 ? 200 : 500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(code === 0 ? { ok: true, output } : { error: `FFmpeg failed (exit ${code}): ${stderr}` }));
    });
    return;
  }
  if (req.method !== 'GET' || (url.pathname !== '/' && url.pathname !== '/index.html')) {
    res.writeHead(404).end('Not found');
    return;
  }
  try {
    const html = await fs.readFile(path.join(root, 'index.html'));
    res.writeHead(200, { 'Content-Type': mimeTypes['.html'], 'Cache-Control': 'no-store' }).end(html);
  } catch (error) {
    res.writeHead(500).end(error.message);
  }
});

server.listen(port, '127.0.0.1', () => {
  console.log(`MP4 Joiner ready at http://127.0.0.1:${port}`);
  console.log('FFmpeg is invoked locally; selected videos are not uploaded.');
});
