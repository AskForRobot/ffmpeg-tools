# MP4 拼接小工具

轻量本地网页应用：选择多个 MP4、调整拼接顺序，点击确认即可直接调用本机 FFmpeg。视频不上传。

## 本地运行（macOS）

需要 Node.js 20+、npm 和 FFmpeg。确认 `ffmpeg -version` 在终端中可运行。

```bash
cd ~/github/mp4-joiner
npm start
```

然后用最新版 Chrome 或 Edge 打开终端显示的 `http://127.0.0.1:8765`。网页里选择视频、调整顺序，点击“确认并合并”，并授权访问视频所在文件夹。完成后输出 MP4 保存在该文件夹。

服务只监听本机回环地址 `127.0.0.1`。网页通过目录选择器取得文件夹访问授权，本地 Node 服务根据文件名在该目录调用 FFmpeg；不会上传视频。关闭运行 `npm start` 的终端即可退出服务。

## 兼容性

使用 FFmpeg concat demuxer 和 `-c copy`，不重新编码，速度快且无损；输入视频的视频/音频编码参数需兼容（编码格式、分辨率、帧率、采样率及声道等），不兼容时需先统一转码。输出文件名需以 `.mp4` 结尾，且不能和输入视频同名。

## 其他浏览器

目录授权使用 File System Access API，目前建议使用最新版 Chrome 或 Edge。Safari/Firefox 若不支持该 API，可将视频目录路径提供给本地服务的后续 CLI 版本，或使用 Chrome/Edge。
