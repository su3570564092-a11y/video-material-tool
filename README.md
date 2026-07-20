# video-material-tool

一个面向短视频素材采集与本地处理的工具集。项目由 Chrome 浏览器扩展和本地 Python 服务组成：扩展负责在支持的网站页面中识别素材、提交下载任务和展示进度；本地服务负责接收任务、下载视频、调用 FFmpeg 转成 9:16 成片，并将结果保存到指定目录。

> 请只下载、处理你有权使用的素材。使用本项目时需要遵守目标网站规则、版权要求和当地法律法规。

## 功能特性

- Chrome Manifest V3 扩展，支持在 `compass.jinritemai.com`、`buyin.jinritemai.com`、`douyin.com` 页面注入采集面板。
- 本地 Flask 服务监听 `127.0.0.1:5000`，提供下载、进度、取消、保存路径选择和剪辑线程设置接口。
- 支持批量提交下载任务，并在页面浮层中轮询展示任务进度。
- 自动优先使用同目录下的 `ffmpeg.exe` / `ffprobe.exe`，找不到时回退到系统 `PATH`。
- 下载后自动生成 1080x1920 的 9:16 视频，包含裁剪、缩放、补边、轻微调色和 1.1 倍速处理。
- 支持剪辑线程数配置，范围为 1-10，配置写入 `video_engine_settings.json`。
- 下载与渲染过程包含重试、临时文件隔离、成片完整性校验和任务取消逻辑。
- 可用 PyInstaller 打包为 Windows 后台托盘程序。

## 目录结构

```text
video-material-tool/
├── browser-extension/
│   ├── manifest.json
│   ├── background.js
│   ├── content.js
│   ├── interceptor.js
│   ├── popup.html
│   ├── popup.js
│   ├── offscreen.html
│   ├── offscreen.js
│   └── ui-utils.js
├── docs/
├── tests/
├── app.ico
├── render_concurrency.py
├── server.py
├── server.spec
├── requirements.txt
├── .gitignore
└── README.md
```

运行或打包时，项目根目录还可以放置：

- `ffmpeg.exe` / `ffprobe.exe`：Windows 下推荐放在项目根目录，服务会优先使用。
- `processed_videos/`：默认输出目录。
- `build/` / `dist/`：PyInstaller 构建产物。
- `video_engine_settings.json`：剪辑线程配置文件。

这些运行产物已在 `.gitignore` 中忽略。

## 环境要求

- Windows 10/11
- Python 3.10+
- Chrome 或其他 Chromium 内核浏览器
- FFmpeg 与 FFprobe

Python 依赖：

```bash
pip install -r requirements.txt
```

如果不需要托盘图标，`pystray` 和 `pillow` 可以缺省，服务会以前台阻塞模式运行。

## 本地运行

1. 克隆项目并进入目录：

```bash
git clone git@github.com:su3570564092-a11y/video-material-tool.git
cd video-material-tool
```

2. 安装 Python 依赖：

```bash
pip install -r requirements.txt
```

3. 确认 `ffmpeg.exe` 和 `ffprobe.exe` 位于项目根目录，或已经加入系统 `PATH`。

4. 启动本地服务：

```bash
python server.py
```

服务启动后会监听：

```text
http://127.0.0.1:5000
```

## 加载浏览器扩展

1. 打开 Chrome，进入 `chrome://extensions/`。
2. 打开右上角“开发者模式”。
3. 点击“加载已解压的扩展程序”。
4. 选择项目里的 `browser-extension/` 文件夹。
5. 确认本地服务 `python server.py` 已经运行。
6. 打开支持的网站页面，使用页面内浮层或扩展弹窗设置保存路径并提交素材任务。

## 常用接口

本地服务默认只监听 `127.0.0.1:5000`：

- `GET /select_folder`：弹出系统目录选择框，返回保存路径。
- `GET /progress`：返回当前任务进度。
- `GET /settings`：读取剪辑线程配置。
- `POST /settings`：更新剪辑线程配置。
- `POST /download`：接收单个或批量下载任务。
- `POST /cancel`：取消指定任务。

## 打包 Windows 程序

项目已提供 `server.spec`，会把 `server.py`、`app.ico`、`ffmpeg.exe` 和 `ffprobe.exe` 一起纳入构建配置。

```bash
pyinstaller server.spec
```

打包完成后，程序会输出到 `dist/`。如果需要分发浏览器扩展，可以单独压缩 `browser-extension/`，或在 Chrome 扩展页面中直接加载该目录。

## 测试

项目包含基础可靠性测试，覆盖路径并发预留、网络重试、Range 下载校验、编码器选择和渲染结果校验等逻辑。

```bash
python -m unittest discover -s tests
```

## 使用注意

- 必须先启动本地服务，再使用浏览器扩展提交下载任务。
- 扩展只允许访问 `manifest.json` 中声明的网站和本地服务地址。
- 下载目录为空时，服务默认保存到项目根目录下的 `processed_videos/`。
- 任务执行期间会生成 `.download.part` 和 `.render.part.mp4` 临时文件，异常中断后可手动清理。
- 如果成片失败，优先检查 FFmpeg 是否可执行、磁盘空间是否充足、源视频链接是否过期。

## 免责声明

本项目仅用于合法素材管理、个人学习和本地自动化处理。请勿用于下载、传播或二次分发未获授权的内容。由于目标网站页面结构、接口和访问策略可能变化，素材识别和下载能力不保证长期稳定。
