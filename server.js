const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { URL } = require('node:url');

const root = __dirname;
const port = Number(process.env.PORT || 8765);
const authorizedDirectories = new Map();
let lastDirectory = path.join(require('node:os').homedir(), 'Downloads');
const tokenFor = (directory) => {
  let token = authorizedDirectories.get(directory);
  if (!token) {
    token = crypto.randomBytes(32).toString('hex');
    authorizedDirectories.set(directory, token);
  }
  return token;
};
const sendJson = (res, status, value) => {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value));
};
const readJson = async (req, maxBytes) => {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > maxBytes) throw new Error('Request too large');
  }
  return JSON.parse(body);
};
const runAppleScript = (script) => new Promise((resolve, reject) => {
  const child = spawn('osascript', ['-e', script], { shell: false });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
  child.once('error', reject);
  child.once('close', (code) => {
    if (code === 0) resolve(stdout.trim());
    else reject(new Error(stderr.trim() || 'Folder selection cancelled'));
  });
});

const server = http.createServer(async (req, res) => {
  const host = req.headers.host;
  if (host !== `127.0.0.1:${port}`) {
    res.writeHead(403).end('Forbidden');
    return;
  }
  const origin = req.headers.origin;
  if (origin && origin !== `http://127.0.0.1:${port}`) {
    res.writeHead(403).end('Forbidden');
    return;
  }
  const url = new URL(req.url, `http://${host}`);
  if (req.method === 'GET' && url.pathname === '/api/choose-directory') {
    try {
      const selected = await runAppleScript(`POSIX path of (choose folder with prompt "选择包含待合并 MP4 的文件夹" default location (POSIX file "${lastDirectory.replaceAll('"', '\\"')}"))`);
      const directory = path.resolve(selected);
      lastDirectory = directory;
      const stat = await fs.stat(directory);
      if (!stat.isDirectory()) throw new Error('所选路径不是文件夹。');
      return sendJson(res, 200, { directory, token: tokenFor(directory) });
    } catch (error) {
      if (error.message.includes('User canceled') || error.message.includes('Folder selection cancelled')) return sendJson(res, 200, { cancelled: true });
      return sendJson(res, 400, { error: error.message });
    }
  }
  if (req.method === 'POST' && url.pathname === '/api/concat') {
    let request;
    try { request = await readJson(req, 2_000_000); } catch (error) {
      return sendJson(res, error.message === 'Request too large' ? 413 : 400, { error: error.message });
    }
    const { directory, directoryToken, files, output } = request;
    if (typeof directory !== 'string' || !path.isAbsolute(directory) || !Array.isArray(files) || files.length < 2 || files.length > 100 || files.some((name) => typeof name !== 'string' || path.basename(name) !== name || !name.toLowerCase().endsWith('.mp4')) || typeof output !== 'string' || path.basename(output) !== output || !output.toLowerCase().endsWith('.mp4')) {
      return sendJson(res, 400, { error: 'Invalid paths, filenames, or file count' });
    }
    const resolvedDirectory = path.resolve(directory);
    if (!directoryToken || authorizedDirectories.get(resolvedDirectory) !== directoryToken) {
      return sendJson(res, 403, { error: '目录授权已失效，请重新选择视频文件夹。' });
    }
    if (files.includes(output)) return sendJson(res, 400, { error: '输出文件名不能与任何输入视频相同。' });

    let listPath;
    try {
      const directoryStat = await fs.stat(resolvedDirectory);
      if (!directoryStat.isDirectory()) throw new Error('所选路径不是文件夹。');
      for (const name of files) {
        const stat = await fs.stat(path.join(resolvedDirectory, name));
        if (!stat.isFile()) throw new Error(`不是文件：${name}`);
      }
      listPath = path.join(resolvedDirectory, `.mp4-joiner-${process.pid}-${Date.now()}.txt`);
      const contents = files.map((name) => `file '${name.replaceAll("'", "'\\''")}'`).join('\n') + '\n';
      await fs.writeFile(listPath, contents, { flag: 'wx' });
    } catch (error) {
      if (listPath) await fs.rm(listPath, { force: true }).catch(() => {});
      return sendJson(res, 400, { error: `无法准备输入视频：${error.message}` });
    }
    const args = ['-hide_banner', '-y', '-f', 'concat', '-safe', '0', '-i', path.basename(listPath), '-c', 'copy', '-movflags', '+faststart', output];
    const child = spawn('ffmpeg', args, { cwd: resolvedDirectory, shell: false });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr = (stderr + chunk).slice(-8000); });
    child.once('error', async (error) => {
      await fs.rm(listPath, { force: true }).catch(() => {});
      if (!res.headersSent) sendJson(res, 500, { error: `无法启动 FFmpeg：${error.message}` });
    });
    child.once('close', async (code) => {
      await fs.rm(listPath, { force: true }).catch(() => {});
      if (res.headersSent) return;
      sendJson(res, code === 0 ? 200 : 500, code === 0 ? { ok: true, output } : { error: `FFmpeg 合并失败（退出码 ${code}）：${stderr}` });
    });
    return;
  }
  if (req.method !== 'GET' || (url.pathname !== '/' && url.pathname !== '/index.html')) {
    res.writeHead(404).end('Not found');
    return;
  }
  try {
    const html = await fs.readFile(path.join(root, 'index.html'));
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }).end(html);
  } catch (error) {
    res.writeHead(500).end(error.message);
  }
});

server.listen(port, '127.0.0.1', () => {
  console.log(`MP4 Joiner ready at http://127.0.0.1:${port}`);
  console.log('FFmpeg is invoked locally; selected videos are not uploaded.');
});
