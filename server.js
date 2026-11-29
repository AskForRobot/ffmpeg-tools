const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { URL } = require('node:url');
const os = require('node:os');

const root = __dirname;
const port = Number(process.env.PORT || 8765);
const authorizedDirectories = new Map();
let lastDirectory = path.join(require('node:os').homedir(), 'Downloads');
const buildFadeFilter = (count, duration, durations) => {
  if (durations.length !== count || durations.some((value) => !Number.isFinite(value) || value <= 0)) {
    throw new Error('视频时长数据无效，无法计算转场。');
  }
  const parts = [];
  const width = '1920';
  const height = '1080';
  for (let index = 0; index < count; index++) {
    parts.push(`[${index}:v:0]settb=AVTB,setpts=PTS-STARTPTS,scale=w=${width}:h=${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30,format=yuv420p[v${index}]`);
    parts.push(`[${index}:a:0]asetpts=PTS-STARTPTS,aresample=async=1:first_pts=0[a${index}]`);
  }
  let video = '[v0]';
  let audio = '[a0]';
  let elapsed = durations[0];
  for (let index = 1; index < count; index++) {
    const nextVideo = `[vx${index}]`;
    const nextAudio = `[ax${index}]`;
    const offset = Math.max(0, elapsed - duration).toFixed(3);
    parts.push(`${video}[v${index}]xfade=transition=fade:duration=${duration.toFixed(3)}:offset=${offset}${nextVideo}`);
    parts.push(`${audio}[a${index}]acrossfade=d=${duration.toFixed(3)}:c1=tri:c2=tri${nextAudio}`);
    elapsed += durations[index] - duration;
    video = nextVideo;
    audio = nextAudio;
  }
  parts.push(`${video}format=yuv420p[vout]`);
  parts.push(`${audio}anull[aout]`);
  return parts.join(';');
};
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

const runFFmpeg = (args) => new Promise((resolve, reject) => {
  const child = spawn('ffmpeg', ['-hide_banner', '-nostdin', ...args], { shell: false });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr = (stderr + chunk).slice(-8000); });
  child.once('error', reject);
  child.once('close', (code) => {
    if (code === 0) resolve();
    else reject(new Error(`FFmpeg 失败（退出码 ${code}）：${stderr}`));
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
      const stat = await fs.stat(directory);
      if (!stat.isDirectory()) throw new Error('所选路径不是文件夹。');
      lastDirectory = directory;
      const token = tokenFor(directory);
      authorizedDirectories.set(directory, token);
      return sendJson(res, 200, { directory, token });
    } catch (error) {
      if (error.message.includes('User canceled') || error.message.includes('Folder selection cancelled')) return sendJson(res, 200, { cancelled: true });
      return sendJson(res, 400, { error: error.message });
    }
  }
  if (req.method === 'POST' && url.pathname === '/api/extract-frame') {
    let tempDirectory;
    try {
      const { directory, directoryToken, file, position, output } = await readJson(req, 16384);
      if (typeof directory !== 'string' || !path.isAbsolute(directory) ||
          typeof file !== 'string' || path.basename(file) !== file || !file.toLowerCase().endsWith('.mp4') ||
          !['first', 'last'].includes(position) || typeof output !== 'string' ||
          path.basename(output) !== output || /[\\\\\r\n\0]/.test(output) || !output.toLowerCase().endsWith('.png')) {
        return sendJson(res, 400, { error: '请选择 MP4、首帧或尾帧，以及不含路径的 PNG 输出文件名。' });
      }
      const resolvedDirectory = path.resolve(directory);
      if (!directoryToken || authorizedDirectories.get(resolvedDirectory) !== directoryToken) {
        return sendJson(res, 403, { error: '目录授权已失效，请重新选择视频文件夹。' });
      }
      const input = path.join(resolvedDirectory, file);
      if (!(await fs.stat(input)).isFile()) throw new Error('所选视频不是文件。');
      tempDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'ffmpge-frame-'));
      const image = path.join(tempDirectory, 'frame.png');
      // Decode in display order; update=1 retains the actual final decoded frame.
      // This is slower than approximate end seeking, but works for VFR and short clips.
      const args = ['-y', '-i', input, '-map', '0:v:0', '-an', '-sn', '-dn'];
      if (position === 'first') args.push('-frames:v', '1');
      args.push('-fps_mode', 'passthrough', '-update', '1', image);
      await runFFmpeg(args);
      await fs.copyFile(image, path.join(resolvedDirectory, output), require('node:fs').constants.COPYFILE_EXCL);
      return sendJson(res, 200, { ok: true, output });
    } catch (error) {
      console.error('Frame extraction failed:', error.message);
      return sendJson(res, 400, { error: error.code === 'EEXIST' ? '输出图片已存在，请换一个文件名，原文件未覆盖。' : error.message });
    } finally {
      if (tempDirectory) await fs.rm(tempDirectory, { recursive: true, force: true }).catch(() => {});
    }
  }
  if (req.method === 'POST' && url.pathname === '/api/concat') {
    let request;
    try { request = await readJson(req, 2_000_000); } catch (error) {
      return sendJson(res, error.message === 'Request too large' ? 413 : 400, { error: error.message });
    }
    const { directory, directoryToken, files, output, transition = 'copy', fadeDuration = 0.6 } = request;
    if (typeof directory !== 'string' || !path.isAbsolute(directory) || !Array.isArray(files) || files.length < 2 || files.length > 100 || files.some((name) => typeof name !== 'string' || path.basename(name) !== name || !name.toLowerCase().endsWith('.mp4')) || typeof output !== 'string' || path.basename(output) !== output || !output.toLowerCase().endsWith('.mp4')) {
      return sendJson(res, 400, { error: 'Invalid paths, filenames, or file count' });
    }
    const resolvedDirectory = path.resolve(directory);
    if (!directoryToken || authorizedDirectories.get(resolvedDirectory) !== directoryToken) {
      return sendJson(res, 403, { error: '目录授权已失效，请重新选择视频文件夹。' });
    }
    if (files.includes(output)) return sendJson(res, 400, { error: '输出文件名不能与任何输入视频相同。' });
    if (!['copy', 'fade'].includes(transition) || (transition === 'fade' && (!Number.isFinite(fadeDuration) || fadeDuration < 0.1 || fadeDuration > 3))) return sendJson(res, 400, { error: '无效的拼接模式或淡化时长（须为 0.1–3 秒）。' });

    let listPath;
    let metadata = [];
    try {
      const directoryStat = await fs.stat(resolvedDirectory);
      if (!directoryStat.isDirectory()) throw new Error('所选路径不是文件夹。');
      metadata = await Promise.all(files.map(async (name) => {
        const duration = await new Promise((resolve, reject) => {
          const probe = spawn('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', path.join(resolvedDirectory, name)], { shell: false });
          let stdout = '';
          let stderr = '';
          probe.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
          probe.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
          probe.once('error', reject);
          probe.once('close', (code) => {
            const value = Number(stdout.trim());
            if (code !== 0 || !Number.isFinite(value) || value <= 0) reject(new Error(stderr.trim() || `无法读取视频时长：${name}`));
            else resolve(value);
          });
        });
        return duration;
      }));
      if (transition === 'fade' && metadata.some((duration) => duration <= fadeDuration)) throw new Error('淡化时长必须短于每个视频片段；请缩短淡化时长或选择快速无损模式。');
      for (const name of files) {
        const stat = await fs.stat(path.join(resolvedDirectory, name));
        if (!stat.isFile()) throw new Error(`不是文件：${name}`);
      }
      if (transition === 'copy') {
        listPath = path.join(resolvedDirectory, `.mp4-joiner-${process.pid}-${Date.now()}.txt`);
        const contents = files.map((name) => `file '${name.replaceAll("'", "'\\''")}'`).join('\n') + '\n';
        await fs.writeFile(listPath, contents, { flag: 'wx' });
      }
    } catch (error) {
      if (listPath) await fs.rm(listPath, { force: true }).catch(() => {});
      return sendJson(res, 400, { error: `无法准备输入视频：${error.message}` });
    }
    const args = transition === 'copy'
      ? ['-hide_banner', '-y', '-f', 'concat', '-safe', '0', '-i', path.basename(listPath), '-c', 'copy', '-movflags', '+faststart', output]
      : ['-hide_banner', '-y', ...files.flatMap((name) => ['-i', path.join(resolvedDirectory, name)]), '-filter_complex', buildFadeFilter(files.length, fadeDuration, metadata), '-map', '[vout]', '-map', '[aout]', '-c:v', 'libx264', '-preset', 'medium', '-crf', '18', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', output];
    const child = spawn('ffmpeg', args, { cwd: resolvedDirectory, shell: false });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr = (stderr + chunk).slice(-8000); });
    child.once('error', async (error) => {
      if (listPath) await fs.rm(listPath, { force: true }).catch(() => {});
      if (!res.headersSent) sendJson(res, 500, { error: `无法启动 FFmpeg：${error.message}` });
    });
    child.once('close', async (code) => {
      if (listPath) await fs.rm(listPath, { force: true }).catch(() => {});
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
  console.log(`FFmpge tools ready at http://127.0.0.1:${port}`);
  console.log('FFmpeg is invoked locally; selected videos are not uploaded.');
});
