import json
import math
import os
import queue
import re
import shutil
import subprocess
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor, as_completed

import ctypes
import requests
import tkinter as tk
from flask import Flask, jsonify, request
from flask_cors import CORS
from tkinter import filedialog

from render_concurrency import (
    MAX_RENDER_THREADS,
    MIN_RENDER_THREADS,
    RenderConcurrencyController,
    load_render_thread_count,
    parse_render_thread_count,
    save_render_thread_count,
)

try:
    import pystray
    from PIL import Image, ImageDraw
except Exception:  # pragma: no cover
    pystray = None
    Image = None
    ImageDraw = None

APP_HOST = '127.0.0.1'
APP_PORT = 5000
DEFAULT_SAVE_DIR = 'processed_videos'
BASE_FILENAME = '素材'
DOWNLOAD_TEMP_SUFFIX = '.download.part'
RENDER_TEMP_SUFFIX = '.render.part.mp4'
TARGET_SUFFIX = '_9_16.mp4'
RAW_SUFFIX = '_原片.mp4'
TARGET_ASPECT = 9 / 16
ASPECT_TOLERANCE = 0.01
MAX_OUTPUT_HEIGHT = 1920
MAX_OUTPUT_WIDTH = 1080
MAX_DOWNLOAD_THREADS = 16
MIN_CHUNK_SIZE = 4 * 1024 * 1024
STREAM_CHUNK_SIZE = 512 * 1024
REQUEST_TIMEOUT = (10, 120)
DOWNLOAD_RETRIES = 3
RETRY_BACKOFF_SECONDS = 1
DEFAULT_AUDIO_BITRATE = 128_000
MIN_VIDEO_BITRATE = 2_000_000  # 提升至2M高清及格线
SIZE_TARGET_RATIO = 0.96
CREATE_NO_WINDOW = 0x08000000 if sys.platform == 'win32' else 0


def get_app_directory() -> str:
    if getattr(sys, 'frozen', False):
        return os.path.dirname(sys.executable)
    return os.path.dirname(os.path.abspath(__file__))


SETTINGS_PATH = os.path.join(get_app_directory(), 'video_engine_settings.json')
render_controller = RenderConcurrencyController(
    load_render_thread_count(SETTINGS_PATH)
)

app = Flask(__name__)
CORS(app)

render_queue = queue.Queue()
task_progress = {}
progress_lock = threading.Lock()

# 注入任务调度锁与进程追踪字典，用于纳管并强制销毁活跃任务
task_locks = threading.Lock()
cancel_flags = set()
active_processes = {}


def get_resource_path(relative_path: str) -> str:
    if hasattr(sys, '_MEIPASS'):
        return os.path.join(sys._MEIPASS, relative_path)
    return os.path.join(os.path.dirname(os.path.abspath(__file__)), relative_path)


def update_progress(title: str, status: str) -> None:
    with progress_lock:
        task_progress[title] = status


def sanitize_name(value: str, fallback: str = '未命名') -> str:
    cleaned = re.sub(r'[\\/:*?"<>|]+', '_', (value or '').strip())
    cleaned = cleaned.strip(' ._')
    return cleaned or fallback


def normalize_video_url(video_url: str) -> str:
    url = (video_url or '').replace('\\u0026', '&').strip()
    if url.startswith('blob:') or url.startswith('https://blob:'):
        return ''
    if url and url.startswith('//'):
        return 'https:' + url
    if url and not url.startswith(('http://', 'https://')):
        return 'https://' + url
    return url


def fetch_douyin_direct_url(page_url: str, cookie: str, user_agent: str) -> str:
    import urllib.parse
    headers = {
        'User-Agent': user_agent or 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        'Cookie': cookie or '',
        'Referer': 'https://www.douyin.com/'
    }
    try:
        resp = None
        for retry_index in range(DOWNLOAD_RETRIES):
            try:
                resp = requests.get(page_url, headers=headers, timeout=REQUEST_TIMEOUT)
                break
            except (requests.ConnectionError, requests.Timeout):
                if retry_index + 1 >= DOWNLOAD_RETRIES:
                    raise
                time.sleep(RETRY_BACKOFF_SECONDS * (2 ** retry_index))
        if resp is None:
            return ''
        resp.raise_for_status()
        html = resp.text
        match = re.search(r'<script id="RENDER_DATA" type="application/json">(.*?)</script>', html)
        if not match:
            return ""
        
        data_str = urllib.parse.unquote(match.group(1))
        data = json.loads(data_str)
        
        video_id = None
        v_match = re.search(r'/video/(\d+)', page_url)
        if v_match: video_id = v_match.group(1)
        else:
            m_match = re.search(r'modal_id=(\d+)', page_url)
            if m_match: video_id = m_match.group(1)
            
        result_url = None
        fallback_url = None
        
        def search_for_video(obj):
            nonlocal result_url, fallback_url
            if result_url: return
            if isinstance(obj, list):
                for item in obj: search_for_video(item)
                return
            if not isinstance(obj, dict): return
            
            def pick_best_url(url_list):
                """从 url_list 中选择最佳URL，跳过第1个（易403），优先CDN直链"""
                if not url_list:
                    return ''
                # 优先第2个及之后的URL
                for u in url_list[1:]:
                    if u and u.startswith('http') and 'douyinvod.com' in u:
                        return u
                for u in url_list[1:]:
                    if u and u.startswith('http'):
                        return u
                # 兜底：第1个
                return url_list[0] if url_list[0] and url_list[0].startswith('http') else ''

            if 'aweme_id' in obj and 'video' in obj:
                video_obj = obj['video']
                target = ''
                # 方式1: bit_rate[0].play_addr.url_list
                if 'bit_rate' in video_obj:
                    bit_rates = video_obj['bit_rate']
                    if bit_rates and isinstance(bit_rates, list):
                        bit_rate = bit_rates[0]
                        if 'play_addr' in bit_rate and 'url_list' in bit_rate['play_addr']:
                            target = pick_best_url(bit_rate['play_addr']['url_list'])
                # 方式2: video.play_addr.url_list（备用路径）
                if not target and 'play_addr' in video_obj and 'url_list' in video_obj['play_addr']:
                    target = pick_best_url(video_obj['play_addr']['url_list'])
                
                if target:
                    if video_id and obj['aweme_id'] == video_id:
                        result_url = target
                    if not video_id:
                        fallback_url = target
            for k, v in obj.items():
                search_for_video(v)
                
        search_for_video(data)
        return result_url or fallback_url or ""
    except Exception as e:
        print(f"Backend parsing error: {e}")
        return ""


def build_request_headers(cookie: str = '', user_agent: str = '', referer: str = '') -> dict:
    headers = {
        'User-Agent': user_agent or (
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) '
            'AppleWebKit/537.36 (KHTML, like Gecko) '
            'Chrome/131.0.0.0 Safari/537.36'
        ),
        'Accept': '*/*',
        'Accept-Encoding': 'identity',
        'Connection': 'keep-alive',
    }
    if referer:
        headers['Referer'] = referer
        headers['Origin'] = referer.rstrip('/')
    else:
        headers['Referer'] = 'https://www.douyin.com/'
        headers['Origin'] = 'https://www.douyin.com'
    if cookie:
        headers['Cookie'] = cookie
    return headers


def short_error_message(error: Exception) -> str:
    message = str(error).strip().replace('\n', ' | ')
    if len(message) > 180:
        return message[:177] + '...'
    return message or error.__class__.__name__


def cleanup_file(path: str) -> None:
    if path and os.path.exists(path):
        try:
            os.remove(path)
        except OSError:
            pass


def make_even(value: float) -> int:
    value = max(2, int(value))
    return value if value % 2 == 0 else value - 1


def is_target_ratio(width: int, height: int) -> bool:
    if width <= 0 or height <= 0:
        return False
    return abs((width / height) - TARGET_ASPECT) <= ASPECT_TOLERANCE


def select_folder_impl():
    root = tk.Tk()
    root.withdraw()

    icon_path = get_resource_path('app.ico')
    if os.path.exists(icon_path):
        try:
            root.iconbitmap(icon_path)
        except Exception:
            pass

    root.attributes('-topmost', True)
    selected_path = filedialog.askdirectory(title='选择视频保存文件夹')
    root.destroy()
    return selected_path


@app.route('/select_folder', methods=['GET'])
def select_folder():
    try:
        return jsonify({'path': select_folder_impl()})
    except Exception as error:
        return jsonify({'path': '', 'error': short_error_message(error)}), 500


@app.route('/progress', methods=['GET'])
def get_progress():
    with progress_lock:
        return jsonify(dict(task_progress))


@app.route('/settings', methods=['GET', 'POST'])
def render_settings():
    if request.method == 'GET':
        return jsonify({
            'render_threads': render_controller.get_limit(),
            'min_render_threads': MIN_RENDER_THREADS,
            'max_render_threads': MAX_RENDER_THREADS,
        })

    data = request.get_json(silent=True) or {}
    try:
        render_threads = parse_render_thread_count(data.get('render_threads'))
        save_render_thread_count(SETTINGS_PATH, render_threads)
        render_controller.set_limit(render_threads)
    except ValueError as error:
        return jsonify({'status': 'error', 'message': str(error)}), 400
    except OSError as error:
        return jsonify({
            'status': 'error',
            'message': short_error_message(error),
        }), 500

    return jsonify({
        'status': 'success',
        'render_threads': render_threads,
    })


# 接收前端的急停信标，并定点猎杀底层进程
@app.route('/cancel', methods=['POST'])
def cancel_task():
    title = request.json.get('title')
    if not title:
        return jsonify({'status': 'error', 'message': '未提供有效标识'}), 400

    with task_locks:
        cancel_flags.add(title)
        proc = active_processes.get(title)
        if proc:
            try:
                proc.kill()
            except Exception:
                pass

    update_progress(title, '🚫 正在撤回...')
    return jsonify({'status': 'success'})


@app.route('/download', methods=['POST'])
def receive_download_signal():
    data = request.json
    tasks = data if isinstance(data, list) else [data]

    for task in tasks:
        task = task or {}
        title = task.get('title', '视频素材')
        print(f"\n📥 [雷达捕获] 新任务入队：{title}")
        threading.Thread(
            target=download_video_task,
            args=(
                task.get('url', ''),
                title,
                task.get('save_path', '').strip(),
                task.get('subfolder_name', '').strip(),
                task.get('titles_text', '').strip(),
                task.get('cookie', ''),
                task.get('user_agent', ''),
                task.get('page_url', ''),
            ),
            daemon=True,
        ).start()

    return jsonify({'status': 'success', 'message': f'成功发射 {len(tasks)} 条下载指令'})


def prepare_target_paths(custom_path: str, subfolder_name: str):
    base_dir = custom_path or DEFAULT_SAVE_DIR
    safe_subfolder = sanitize_name(subfolder_name, '') if subfolder_name else ''
    target_dir = os.path.join(base_dir, safe_subfolder) if safe_subfolder else base_dir
    os.makedirs(target_dir, exist_ok=True)

    sequence = 1
    while True:
        base_path = os.path.join(target_dir, f'{BASE_FILENAME}{sequence}')
        download_tmp = base_path + DOWNLOAD_TEMP_SUFFIX
        render_tmp = base_path + RENDER_TEMP_SUFFIX
        final_filepath = base_path + TARGET_SUFFIX
        raw_filepath = base_path + RAW_SUFFIX
        if any(os.path.exists(path) for path in (render_tmp, final_filepath, raw_filepath)):
            sequence += 1
            continue

        # Exclusive creation reserves this sequence atomically across download
        # threads and even across multiple running engine processes.
        try:
            with open(download_tmp, 'xb'):
                pass
        except FileExistsError:
            sequence += 1
            continue

        return {
            'target_dir': target_dir,
            'sequence': sequence,
            'download_tmp': download_tmp,
            'render_tmp': render_tmp,
            'final_filepath': final_filepath,
            'raw_filepath': raw_filepath,
        }


def write_titles_file_if_needed(target_dir: str, titles_text: str) -> None:
    if not titles_text:
        return
    txt_filepath = os.path.join(target_dir, '00_文案标题.txt')
    with open(txt_filepath, 'w', encoding='utf-8') as file_obj:
        file_obj.write(titles_text)


def probe_remote_file(video_url: str, headers: dict):
    total_size = 0
    supports_range = False

    try:
        head_response = requests.head(
            video_url,
            headers=headers,
            allow_redirects=True,
            timeout=REQUEST_TIMEOUT,
        )
        total_size = int(head_response.headers.get('content-length') or 0)
        supports_range = 'bytes' in (head_response.headers.get('accept-ranges', '').lower())
        if total_size > 0 and supports_range:
            return total_size, True
    except Exception:
        pass

    try:
        probe_headers = dict(headers)
        probe_headers['Range'] = 'bytes=0-0'
        probe_response = requests.get(
            video_url,
            headers=probe_headers,
            stream=True,
            allow_redirects=True,
            timeout=REQUEST_TIMEOUT,
        )
        try:
            if probe_response.status_code == 206:
                supports_range = True
                content_range = probe_response.headers.get('content-range', '')
                matched = re.search(r'/(\d+)$', content_range)
                if matched:
                    total_size = int(matched.group(1))
            elif total_size == 0:
                total_size = int(probe_response.headers.get('content-length') or 0)
        finally:
            probe_response.close()
    except Exception:
        pass

    return total_size, supports_range


def choose_thread_count(total_size: int, supports_range: bool) -> int:
    if not supports_range or total_size <= 0:
        return 1
    suggested = math.ceil(total_size / MIN_CHUNK_SIZE)
    return max(1, min(MAX_DOWNLOAD_THREADS, suggested))


def download_single_stream(video_url: str, temp_filepath: str, headers: dict, video_title: str, total_size: int) -> None:
    bytes_downloaded = 0
    last_percent = -1
    update_progress(video_title, '单通道拉取中...')

    with requests.get(
        video_url,
        headers=headers,
        stream=True,
        allow_redirects=True,
        timeout=REQUEST_TIMEOUT,
    ) as response:
        response.raise_for_status()
        with open(temp_filepath, 'wb') as file_obj:
            for chunk in response.iter_content(STREAM_CHUNK_SIZE):
                with task_locks:
                    if video_title in cancel_flags:
                        raise RuntimeError('手动取消')
                if not chunk:
                    continue
                file_obj.write(chunk)
                if total_size > 0:
                    bytes_downloaded += len(chunk)
                    percent = min(99, int(bytes_downloaded * 100 / total_size))
                    if percent != last_percent:
                        last_percent = percent
                        update_progress(video_title, f'单通道拉取中: {percent}%')

    if total_size > 0:
        update_progress(video_title, '单通道拉取中: 100%')


def download_with_ranges(video_url: str, temp_filepath: str, total_size: int, headers: dict, thread_count: int, video_title: str) -> None:
    with open(temp_filepath, 'wb') as file_obj:
        file_obj.truncate(total_size)

    bytes_downloaded = 0
    bytes_lock = threading.Lock()
    last_percent = {'value': -1}
    chunk_size = math.ceil(total_size / thread_count)

    def update_downloaded(delta: int) -> None:
        nonlocal bytes_downloaded
        with bytes_lock:
            bytes_downloaded += delta
            percent = min(99, int(bytes_downloaded * 100 / total_size)) if total_size else 0
            if percent != last_percent['value']:
                last_percent['value'] = percent
                update_progress(video_title, f'极速拉取中: {percent}%')

    def worker(start_byte: int, end_byte: int) -> None:
        range_headers = dict(headers)
        range_headers['Range'] = f'bytes={start_byte}-{end_byte}'
        with requests.get(
            video_url,
            headers=range_headers,
            stream=True,
            allow_redirects=True,
            timeout=REQUEST_TIMEOUT,
        ) as response:
            if response.status_code != 206:
                raise RuntimeError('服务端不支持稳定分片下载')

            content_range = response.headers.get('content-range', '')
            matched = re.match(r'bytes\s+(\d+)-(\d+)/(\d+|\*)$', content_range, re.IGNORECASE)
            if not matched or int(matched.group(1)) != start_byte or int(matched.group(2)) != end_byte:
                raise RuntimeError(
                    f'分片响应范围错误: 请求 {start_byte}-{end_byte}，收到 {content_range or "空"}'
                )

            offset = start_byte
            with open(temp_filepath, 'r+b') as file_obj:
                for chunk in response.iter_content(STREAM_CHUNK_SIZE):
                    with task_locks:
                        if video_title in cancel_flags:
                            raise RuntimeError('手动取消')
                    if not chunk:
                        continue
                    remaining = end_byte - offset + 1
                    if len(chunk) > remaining:
                        raise RuntimeError(f'分片数据超出范围: {start_byte}-{end_byte}')
                    file_obj.seek(offset)
                    file_obj.write(chunk)
                    offset += len(chunk)
                    update_downloaded(len(chunk))

            if offset != end_byte + 1:
                received = offset - start_byte
                expected = end_byte - start_byte + 1
                raise RuntimeError(f'分片下载不完整: 期望 {expected} 字节，实际 {received} 字节')

    futures = []
    with ThreadPoolExecutor(max_workers=thread_count) as executor:
        for index in range(thread_count):
            start_byte = index * chunk_size
            end_byte = min(total_size - 1, start_byte + chunk_size - 1)
            if start_byte > end_byte:
                continue
            futures.append(executor.submit(worker, start_byte, end_byte))

        for future in as_completed(futures):
            future.result()

    update_progress(video_title, '极速拉取中: 100%')


def find_executable(*candidate_names: str) -> str:
    search_dirs = [
        os.path.dirname(os.path.abspath(__file__)),
        get_resource_path(''),
    ]
    seen = set()
    normalized_names = []
    for name in candidate_names:
        normalized_names.append(name)
        if sys.platform == 'win32' and not name.lower().endswith('.exe'):
            normalized_names.append(f'{name}.exe')

    for directory in search_dirs:
        for name in normalized_names:
            full_path = os.path.join(directory, name)
            if full_path not in seen and os.path.isfile(full_path):
                return full_path
            seen.add(full_path)

    for name in normalized_names:
        located = shutil.which(name)
        if located:
            return located

    raise FileNotFoundError(f'未找到可执行文件: {candidate_names[0]}')


# 使用 Popen 接管底层进程以便于实时斩杀
def run_process(command: list[str], video_title: str = ''):
    proc = subprocess.Popen(
        command,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding='utf-8',
        errors='replace',
        creationflags=CREATE_NO_WINDOW,
    )
    
    if video_title:
        with task_locks:
            active_processes[video_title] = proc
            
    stdout, stderr = proc.communicate()
    
    if video_title:
        with task_locks:
            active_processes.pop(video_title, None)

    class ProcessResult:
        def __init__(self, returncode, stdout, stderr):
            self.returncode = returncode
            self.stdout = stdout
            self.stderr = stderr
            
    return ProcessResult(proc.returncode, stdout, stderr)


def get_available_encoders(ffmpeg_path: str) -> set[str]:
    result = run_process([ffmpeg_path, '-hide_banner', '-encoders'])
    encoders = set()
    for line in result.stdout.splitlines():
        line = line.strip()
        if not line or line.startswith('------'):
            continue
        parts = line.split()
        if len(parts) >= 2 and parts[1].startswith(('h264_', 'hevc_')):
            encoders.add(parts[1])
        elif len(parts) >= 2 and parts[1] in ('libx264', 'libopenh264', 'libx265'):
            encoders.add(parts[1])
    return encoders


def detect_gpu_name() -> str:
    if sys.platform != 'win32':
        return ''
    try:
        result = subprocess.check_output(
            'powershell -Command "Get-CimInstance Win32_VideoController | Select-Object -ExpandProperty Name"',
            shell=True,
            text=True,
            creationflags=CREATE_NO_WINDOW,
        )
        return result.strip().lower()
    except Exception:
        return ''


def choose_video_encoder(ffmpeg_path: str):
    available = get_available_encoders(ffmpeg_path)
    gpu_name = detect_gpu_name()

    preferred = []
    if 'nvidia' in gpu_name:
        preferred.append('h264_nvenc')
    if 'intel' in gpu_name:
        preferred.append('h264_qsv')
    if 'amd' in gpu_name or 'radeon' in gpu_name:
        preferred.append('h264_amf')
    preferred.extend(['h264_nvenc', 'h264_qsv', 'h264_amf', 'libx264', 'libopenh264'])

    for codec in preferred:
        if codec in available:
            if codec == 'h264_nvenc':
                return codec, ['-preset', 'p4']
            if codec == 'libx264':
                return codec, ['-preset', 'faster']
            return codec, []

    return 'libx265', ['-preset', 'faster']


def probe_local_video(video_path: str) -> dict:
    ffprobe_path = find_executable('ffprobe')
    result = run_process([
        ffprobe_path,
        '-v', 'error',
        '-show_entries', 'format=duration,bit_rate:stream=index,codec_type,codec_name,width,height,bit_rate',
        '-of', 'json',
        video_path,
    ])
    if result.returncode != 0:
        raise RuntimeError(result.stderr.strip() or 'ffprobe 解析失败')

    payload = json.loads(result.stdout or '{}')
    streams = payload.get('streams', [])
    format_info = payload.get('format', {})
    video_stream = next((stream for stream in streams if stream.get('codec_type') == 'video'), None)
    audio_stream = next((stream for stream in streams if stream.get('codec_type') == 'audio'), None)

    if not video_stream:
        raise RuntimeError('未找到视频流')

    width = int(video_stream.get('width') or 0)
    height = int(video_stream.get('height') or 0)
    duration = float(format_info.get('duration') or 0)
    format_bitrate = int(float(format_info.get('bit_rate') or 0)) if format_info.get('bit_rate') else 0

    return {
        'width': width,
        'height': height,
        'duration': duration,
        'format_bitrate': format_bitrate,
        'video_stream': video_stream,
        'audio_stream': audio_stream,
    }


def build_render_filter(width: int, height: int):
    out_w = 1080
    out_h = 1920

    # 深度洗稿复合滤镜链
    filter_text = (
        'crop=iw*0.95:ih*0.95,'
        'hue=s=1.05,'
        f'scale=\'trunc(iw*min({out_w}/iw,{out_h}/ih)/2)*2\':\'trunc(ih*min({out_w}/iw,{out_h}/ih)/2)*2\','
        f'pad={out_w}:{out_h}:(ow-iw)/2:(oh-ih)/2:black,'
        'setpts=PTS/1.1,'
        'setsar=1,'
        'format=yuv420p'
    )
    return out_w, out_h, filter_text


def estimate_bitrates(source_size: int, metadata: dict):
    duration = metadata.get('duration') or 0
    format_bitrate = metadata.get('format_bitrate') or 0
    audio_stream = metadata.get('audio_stream')

    if duration > 0:
        total_bitrate = max(500_000, int(source_size * 8 / duration * SIZE_TARGET_RATIO))
    elif format_bitrate > 0:
        total_bitrate = max(500_000, int(format_bitrate * SIZE_TARGET_RATIO))
    else:
        total_bitrate = 2_000_000

    audio_bitrate = 0
    if audio_stream:
        raw_audio_bitrate = audio_stream.get('bit_rate')
        audio_bitrate = int(float(raw_audio_bitrate)) if raw_audio_bitrate else DEFAULT_AUDIO_BITRATE
        audio_bitrate = min(max(audio_bitrate, 64_000), 192_000)

    video_bitrate = max(MIN_VIDEO_BITRATE, total_bitrate - audio_bitrate - 32_000)
    maxrate = max(video_bitrate, int(video_bitrate * 1.10))
    bufsize = max(1_000_000, video_bitrate * 2)
    return audio_bitrate, video_bitrate, maxrate, bufsize


def build_ffmpeg_command(
    ffmpeg_path: str,
    input_path: str,
    output_path: str,
    filter_text: str,
    video_codec: str,
    codec_args: list[str],
    video_bitrate: int,
    maxrate: int,
    bufsize: int,
    audio_stream: dict | None,
    audio_mode: str,
    audio_bitrate: int,
):
    command = [
        ffmpeg_path,
        '-y',
        '-hide_banner',
        '-loglevel', 'error',
        '-i', input_path,
        '-map', '0:v:0',
        '-map', '0:a?',
        '-vf', filter_text,
        '-c:v', video_codec,
    ]
    command.extend(codec_args)
    command.extend([
        '-b:v', str(video_bitrate),
        '-minrate', str(video_bitrate),
        '-maxrate', str(maxrate),
        '-bufsize', str(bufsize),
        '-movflags', '+faststart',
    ])

    if audio_stream:
        # 音频同步1.1倍速处理
        command.extend([
            '-c:a', 'aac',
            '-b:a', str(audio_bitrate or DEFAULT_AUDIO_BITRATE),
            '-af', 'atempo=1.1'
        ])
    else:
        command.append('-an')

    command.append(output_path)
    return command


def try_render_once(
    ffmpeg_path: str,
    input_path: str,
    output_path: str,
    filter_text: str,
    video_codec: str,
    codec_args: list[str],
    video_bitrate: int,
    maxrate: int,
    bufsize: int,
    audio_stream: dict | None,
    audio_mode: str,
    audio_bitrate: int,
    video_title: str = '',
):
    cleanup_file(output_path)
    command = build_ffmpeg_command(
        ffmpeg_path,
        input_path,
        output_path,
        filter_text,
        video_codec,
        codec_args,
        video_bitrate,
        maxrate,
        bufsize,
        audio_stream,
        audio_mode,
        audio_bitrate,
    )
    result = run_process(command, video_title)
    
    with task_locks:
        if video_title in cancel_flags:
            raise RuntimeError('手动取消')
            
    if result.returncode != 0 or not os.path.exists(output_path) or os.path.getsize(output_path) == 0:
        stderr = result.stderr.strip() or result.stdout.strip() or 'ffmpeg 执行失败'
        cleanup_file(output_path)
        raise RuntimeError(stderr)


def validate_rendered_video(filepath: str, ffmpeg_path: str) -> None:
    """Reject container/bitstream corruption before exposing a finished file."""
    metadata = probe_local_video(filepath)
    if metadata['width'] != MAX_OUTPUT_WIDTH or metadata['height'] != MAX_OUTPUT_HEIGHT:
        raise RuntimeError(
            f'成片分辨率异常: {metadata["width"]}x{metadata["height"]}'
        )
    if metadata['duration'] <= 0:
        raise RuntimeError('成片时长异常')

    result = run_process([
        ffmpeg_path,
        '-hide_banner',
        '-v', 'error',
        '-xerror',
        '-i', filepath,
        '-map', '0:v:0',
        '-an',
        '-f', 'null',
        os.devnull,
    ])
    if result.returncode != 0:
        error_text = result.stderr.strip() or result.stdout.strip() or '视频解码失败'
        raise RuntimeError(f'成片完整性校验失败: {error_text}')


def render_video(download_tmp: str, render_tmp: str, final_filepath: str, source_size: int, video_title: str) -> str:
    ffmpeg_path = find_executable('ffmpeg')
    metadata = probe_local_video(download_tmp)
    width = metadata['width']
    height = metadata['height']
    duration = metadata.get('duration') or 0

    _, _, filter_text = build_render_filter(width, height)
    audio_bitrate, video_bitrate, maxrate, bufsize = estimate_bitrates(source_size, metadata)
    audio_stream = metadata['audio_stream']

    preferred_codec, preferred_args = choose_video_encoder(ffmpeg_path)
    available_encoders = get_available_encoders(ffmpeg_path)
    if 'libx264' in available_encoders:
        fallback_codec, fallback_args = 'libx264', ['-preset', 'faster']
    elif 'libopenh264' in available_encoders:
        fallback_codec, fallback_args = 'libopenh264', []
    else:
        fallback_codec, fallback_args = 'libx265', ['-preset', 'faster']
    
    time_args = ['-t', '300'] if duration > 300 else []
    
    attempts = []
    for codec, args in ((preferred_codec, preferred_args), (fallback_codec, fallback_args)):
        if codec in available_encoders or codec == preferred_codec:
            full_args = args + time_args
            if (codec, tuple(full_args)) not in {(c, tuple(a)) for c, a in attempts}:
                attempts.append((codec, full_args))

    errors = []
    for codec, codec_args in attempts:
        for audio_mode in ('aac',) if audio_stream else ('none',):
            try:
                update_progress(video_title, f'深度洗稿中({codec})...')
                try_render_once(
                    ffmpeg_path,
                    download_tmp,
                    render_tmp,
                    filter_text,
                    codec,
                    codec_args,
                    video_bitrate,
                    maxrate,
                    bufsize,
                    audio_stream,
                    audio_mode,
                    audio_bitrate,
                    video_title,
                )

                rendered_size = os.path.getsize(render_tmp)
                if source_size > 0 and rendered_size > int(source_size * 1.05) and video_bitrate > MIN_VIDEO_BITRATE:
                    tuned_video_bitrate = max(MIN_VIDEO_BITRATE, int(video_bitrate * source_size / rendered_size * 0.92))
                    tuned_maxrate = max(tuned_video_bitrate, int(tuned_video_bitrate * 1.10))
                    tuned_bufsize = max(1_000_000, tuned_video_bitrate * 2)
                    try_render_once(
                        ffmpeg_path,
                        download_tmp,
                        render_tmp,
                        filter_text,
                        codec,
                        codec_args,
                        tuned_video_bitrate,
                        tuned_maxrate,
                        tuned_bufsize,
                        audio_stream,
                        audio_mode,
                        audio_bitrate,
                        video_title,
                    )

                update_progress(video_title, '校验成片完整性...')
                validate_rendered_video(render_tmp, ffmpeg_path)
                os.replace(render_tmp, final_filepath)
                cleanup_file(download_tmp)
                return codec
            except Exception as error:
                errors.append(f'{codec}/{audio_mode}: {short_error_message(error)}')
                cleanup_file(render_tmp)
                with task_locks:
                    if video_title in cancel_flags:
                        raise RuntimeError('手动取消')
                continue

    raise RuntimeError(' | '.join(errors) or '所有渲染方案均失败')


def preserve_raw_download(download_tmp: str, raw_filepath: str) -> None:
    if download_tmp and os.path.exists(download_tmp):
        cleanup_file(raw_filepath)
        os.replace(download_tmp, raw_filepath)


def queue_render_task(paths: dict, video_title: str, source_size: int) -> None:
    render_queue.put({
        'download_tmp': paths['download_tmp'],
        'render_tmp': paths['render_tmp'],
        'final_filepath': paths['final_filepath'],
        'raw_filepath': paths['raw_filepath'],
        'video_title': video_title,
        'source_size': source_size,
    })


def validate_downloaded_video(filepath: str) -> None:
    """校验下载文件是否为有效视频，防止把 HTML 错误页当作视频处理。"""
    file_size = os.path.getsize(filepath)
    if file_size < 10240:  # 小于 10KB 基本不可能是视频
        raise RuntimeError(f'下载文件异常: 仅 {file_size} 字节，疑似 CDN 返回了错误页面')
    with open(filepath, 'rb') as f:
        head = f.read(32)
    # 检测 HTML 错误页面
    if head.lstrip()[:5].lower() in (b'<!doc', b'<html', b'<head', b'<?xml'):
        cleanup_file(filepath)
        raise RuntimeError('下载文件为 HTML 页面而非视频（CDN 可能返回了 403/404 错误页）')


def is_retryable_network_error(error: Exception) -> bool:
    if isinstance(error, (requests.ConnectionError, requests.Timeout)):
        return True
    message = str(error).lower()
    return any(marker in message for marker in (
        'httpsconnectionpool',
        'connection reset',
        'connection aborted',
        'remote end closed',
        'read timed out',
        'connect timeout',
        'name resolution',
        'temporary failure',
    ))


def attempt_download(video_url: str, temp_filepath: str, video_title: str,
                     cookie: str, user_agent: str, referer: str = '') -> None:
    """Download with Referer fallbacks and bounded retries for transient failures."""
    referer_strategies = [
        referer or 'https://www.douyin.com/',
        '',                            # 无 Referer
        'https://www.douyin.com/',
        'https://www.iesdouyin.com/',
    ]
    # 去重并保留顺序
    seen = set()
    unique_strategies = []
    for r in referer_strategies:
        if r not in seen:
            seen.add(r)
            unique_strategies.append(r)

    last_error = None
    for strategy_idx, ref in enumerate(unique_strategies):
        headers = build_request_headers(cookie, user_agent, referer=ref)
        for retry_index in range(DOWNLOAD_RETRIES):
            with task_locks:
                if video_title in cancel_flags:
                    raise RuntimeError('手动取消')

            try:
                total_size, supports_range = probe_remote_file(video_url, headers)
                thread_count = choose_thread_count(total_size, supports_range)

                if strategy_idx > 0:
                    print(f"   ↳ 重试策略 #{strategy_idx + 1} Referer={ref or '(空)'}")

                if thread_count > 1:
                    print(f'   ↳ 已启用 {thread_count} 路高速拉取通道')
                    try:
                        download_with_ranges(video_url, temp_filepath, total_size, headers, thread_count, video_title)
                    except Exception as range_error:
                        cleanup_file(temp_filepath)
                        if '手动取消' in str(range_error):
                            raise
                        print(f'   ↳ 分片下载失败，自动切回单通道: {short_error_message(range_error)}')
                        download_single_stream(video_url, temp_filepath, headers, video_title, total_size)
                else:
                    print('   ↳ 已切换为单通道直存模式')
                    download_single_stream(video_url, temp_filepath, headers, video_title, total_size)

                actual_size = os.path.getsize(temp_filepath)
                if total_size > 0 and actual_size != total_size:
                    raise RuntimeError(f'文件大小校验失败: 期望 {total_size}，实际 {actual_size}')

                validate_downloaded_video(temp_filepath)
                return

            except Exception as error:
                cleanup_file(temp_filepath)
                error_text = str(error)
                if '手动取消' in error_text:
                    raise
                last_error = error

                forbidden = any(marker in error_text for marker in ('403', 'Forbidden', 'HTML 页面'))
                if forbidden:
                    print(f'   ↳ 策略 #{strategy_idx + 1} 遭遇 403/无效响应，尝试下一策略...')
                    break

                if is_retryable_network_error(error):
                    if retry_index + 1 < DOWNLOAD_RETRIES:
                        delay = RETRY_BACKOFF_SECONDS * (2 ** retry_index)
                        update_progress(
                            video_title,
                            f'网络波动，{delay} 秒后重试 ({retry_index + 2}/{DOWNLOAD_RETRIES})',
                        )
                        print(f'   ↳ 网络请求失败，{delay} 秒后重试: {short_error_message(error)}')
                        time.sleep(delay)
                        continue
                    raise RuntimeError(
                        f'网络连接失败，已重试 {DOWNLOAD_RETRIES} 次；请检查网络后重新下载'
                    ) from error

                raise

    raise last_error or RuntimeError('所有下载策略均已耗尽')


def download_video_task(video_url: str, video_title: str, save_path: str, subfolder_name: str, titles_text: str,
                        cookie: str = '', user_agent: str = '', page_url: str = '') -> None:
    update_progress(video_title, '准备中...')

    paths = None
    try:
        video_url = normalize_video_url(video_url)
        page_url = normalize_video_url(page_url)
        if not video_url:
            raise ValueError('未提供可下载的视频地址')

        # 终极后端保底解析
        if 'douyin.com/video/' in video_url or 'douyin.com/discover' in video_url or 'modal_id=' in video_url:
            page_url = video_url
            update_progress(video_title, '后端解析网页源码中...')
            parsed_url = fetch_douyin_direct_url(video_url, cookie, user_agent)
            video_url = normalize_video_url(parsed_url)
            if not video_url:
                raise ValueError('后端网页源码解析失败，未能提取直链')

        paths = prepare_target_paths(save_path, subfolder_name)
        write_titles_file_if_needed(paths['target_dir'], titles_text)

        print(f"   ↳ 最终目录: {paths['target_dir']}")
        print(f"   ↳ 文件序号: {paths['sequence']}")

        try:
            attempt_download(video_url, paths['download_tmp'], video_title, cookie, user_agent)
        except Exception as first_error:
            if not page_url or 'douyin.com' not in page_url or '手动取消' in str(first_error):
                raise
            update_progress(video_title, '直链失效，正在刷新地址...')
            refreshed_url = normalize_video_url(fetch_douyin_direct_url(page_url, cookie, user_agent))
            if not refreshed_url or refreshed_url == video_url:
                raise first_error
            print('   ↳ 已从页面刷新视频直链，重新下载')
            attempt_download(refreshed_url, paths['download_tmp'], video_title, cookie, user_agent)

        update_progress(video_title, '排队等待剪辑')
        actual_size = os.path.getsize(paths['download_tmp'])
        queue_render_task(paths, video_title, actual_size)
    except Exception as error:
        if paths:
            cleanup_file(paths['download_tmp'])
            cleanup_file(paths['render_tmp'])
        error_text = str(error)
        if '手动取消' in error_text:
            update_progress(video_title, '🚫 已手动取消')
            print(f'🚫 任务已被掐断 [{video_title}]')
        else:
            update_progress(video_title, f'失败: {short_error_message(error)}')
            print(f'❌ 下载失败 [{video_title}] -> {error}')
    finally:
        with task_locks:
            cancel_flags.discard(video_title)


def process_render_task(task: dict) -> None:
    title = task['video_title']

    try:
        with task_locks:
            is_canceled = title in cancel_flags

        if is_canceled:
            cleanup_file(task['download_tmp'])
            update_progress(title, '🚫 已手动取消')
            return

        try:
            codec = render_video(
                task['download_tmp'],
                task['render_tmp'],
                task['final_filepath'],
                task['source_size'],
                title,
            )
            update_progress(title, '✅ 已完成落盘')
            print(f"🎉 [{title}] 剪辑完成，编码器: {codec} -> {task['final_filepath']}")
        except Exception as error:
            error_text = str(error)
            cleanup_file(task['render_tmp'])
            if '手动取消' in error_text:
                update_progress(title, '🚫 已手动取消')
                cleanup_file(task['download_tmp'])
                cleanup_file(task['raw_filepath'])
            else:
                error_text = short_error_message(error)
                # 「未找到视频流」说明下载的文件本身就是损坏/空白的，保留原片也看不了
                if '未找到视频流' in error_text:
                    cleanup_file(task['download_tmp'])
                    cleanup_file(task['raw_filepath'])
                    update_progress(title, f'渲染失败(无效视频): {error_text}')
                    print(f"❌ 下载的文件无有效视频流，已清理: {error}")
                else:
                    preserve_raw_download(task['download_tmp'], task['raw_filepath'])
                    update_progress(title, f'渲染失败，已保留原片: {error_text}')
                    print(f"❌ 渲染核心遭遇异常: {error}")
    finally:
        with task_locks:
            cancel_flags.discard(title)
        render_controller.release()
        render_queue.task_done()


def render_dispatcher() -> None:
    while True:
        task = render_queue.get()
        render_controller.acquire()
        try:
            threading.Thread(
                target=process_render_task,
                args=(task,),
                daemon=True,
            ).start()
        except Exception as error:
            render_controller.release()
            render_queue.task_done()
            update_progress(task['video_title'], f'调度失败: {short_error_message(error)}')


def create_tray_icon():
    if Image is None or ImageDraw is None:
        return None
    image = Image.new('RGB', (64, 64), color=(255, 42, 77))
    draw = ImageDraw.Draw(image)
    draw.ellipse((16, 16, 48, 48), fill=(255, 255, 255))
    return image


def show_status_dialog():
    message = (
        '高速下载与9:16剪辑引擎正在后台运行。\n'
        'API 监听端口: 5000\n'
        f'当前剪辑线程数: {render_controller.get_limit()}\n'
        '渲染器会优先寻找同目录 ffmpeg/ffprobe，找不到时自动回退系统 PATH。'
    )
    ctypes.windll.user32.MessageBoxW(0, message, '运行状态', 0)


def on_status_click(icon, item):
    threading.Thread(target=show_status_dialog, daemon=True).start()


def on_exit_click(icon, item):
    icon.stop()
    os._exit(0)


def run_server():
    import logging
    logging.getLogger('werkzeug').setLevel(logging.ERROR)
    app.run(host=APP_HOST, port=APP_PORT, threaded=True, use_reloader=False)


if __name__ == '__main__':
    threading.Thread(target=render_dispatcher, daemon=True).start()
    threading.Thread(target=run_server, daemon=True).start()

    if pystray is None:
        print('⚠️ pystray 未安装，已以前台模式运行服务端。')
        threading.Event().wait()
    else:
        menu = pystray.Menu(
            pystray.MenuItem('查看状态', on_status_click),
            pystray.MenuItem('安全退出程序', on_exit_click),
        )
        tray_icon = pystray.Icon('VideoEngine', create_tray_icon(), '极速落盘引擎', menu)
        tray_icon.run()
