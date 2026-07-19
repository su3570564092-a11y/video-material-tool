# 浏览器插件与剪辑并发 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 为识别列表增加限量错峰开页和标题复制，为抖音下载增加可靠按钮与成功关页，并让本地剪辑软件支持持久化的 1-10 动态并发。

**Architecture:** Manifest V3 后台 service worker 负责按队列创建和关闭标签页，内容脚本负责 UI、视频选择和本地 API 交互。Python 端以可独立测试的并发控制器管理活动渲染数，由单一调度器从现有队列取任务并在许可范围内启动任务线程。

**Tech Stack:** Chrome Extension Manifest V3、原生 JavaScript、Node.js 内置测试、Python 3、unittest、Flask、FFmpeg、PyInstaller。

---

当前目录没有 `.git`，因此本计划不包含无法执行的 commit 步骤。所有修改保留在工作区并通过测试、语法检查和产物检查验证。

### Task 1: 可测试的剪辑并发控制器

**Files:**
- Create: `1/tests/test_render_concurrency.py`
- Create: `1/render_concurrency.py`

- [ ] **Step 1: 写线程范围、配置回退和活动许可的失败测试**

```python
import json
import os
import tempfile
import threading
import unittest

from render_concurrency import (
    DEFAULT_RENDER_THREADS,
    MAX_RENDER_THREADS,
    RenderConcurrencyController,
    load_render_thread_count,
    parse_render_thread_count,
    save_render_thread_count,
)


class RenderConcurrencyTests(unittest.TestCase):
    def test_parse_accepts_integer_range_one_to_ten(self):
        self.assertEqual(parse_render_thread_count(1), 1)
        self.assertEqual(parse_render_thread_count(10), 10)
        for value in (0, 11, True, 3.5, '3', None):
            with self.subTest(value=value):
                with self.assertRaises(ValueError):
                    parse_render_thread_count(value)

    def test_load_missing_or_invalid_config_uses_default(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            path = os.path.join(temp_dir, 'settings.json')
            self.assertEqual(load_render_thread_count(path), DEFAULT_RENDER_THREADS)
            with open(path, 'w', encoding='utf-8') as file_obj:
                file_obj.write('{broken')
            self.assertEqual(load_render_thread_count(path), DEFAULT_RENDER_THREADS)

    def test_save_round_trips_maximum_value(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            path = os.path.join(temp_dir, 'settings.json')
            save_render_thread_count(path, MAX_RENDER_THREADS)
            self.assertEqual(load_render_thread_count(path), 10)
            with open(path, encoding='utf-8') as file_obj:
                self.assertEqual(json.load(file_obj), {'render_threads': 10})

    def test_controller_blocks_until_dynamic_limit_increases(self):
        controller = RenderConcurrencyController(1)
        controller.acquire()
        acquired = threading.Event()

        def wait_for_slot():
            controller.acquire()
            acquired.set()
            controller.release()

        waiter = threading.Thread(target=wait_for_slot)
        waiter.start()
        self.assertFalse(acquired.wait(0.05))
        controller.set_limit(2)
        self.assertTrue(acquired.wait(0.5))
        controller.release()
        waiter.join(0.5)


if __name__ == '__main__':
    unittest.main()
```

- [ ] **Step 2: 运行测试并确认因模块不存在而失败**

Run: `python -m unittest discover -s 1/tests -p "test_render_concurrency.py" -v`

Expected: FAIL，错误包含 `ModuleNotFoundError: No module named 'render_concurrency'`。

- [ ] **Step 3: 实现最小并发控制器和原子配置写入**

`1/render_concurrency.py` 提供以下完整接口：

```python
import json
import os
import threading

DEFAULT_RENDER_THREADS = 3
MIN_RENDER_THREADS = 1
MAX_RENDER_THREADS = 10


def parse_render_thread_count(value):
    if isinstance(value, bool) or not isinstance(value, int):
        raise ValueError('剪辑线程数必须是整数')
    if not MIN_RENDER_THREADS <= value <= MAX_RENDER_THREADS:
        raise ValueError(f'剪辑线程数必须在 {MIN_RENDER_THREADS}-{MAX_RENDER_THREADS} 之间')
    return value


def load_render_thread_count(path):
    try:
        with open(path, encoding='utf-8') as file_obj:
            data = json.load(file_obj)
        return parse_render_thread_count(data.get('render_threads'))
    except (OSError, ValueError, TypeError, json.JSONDecodeError):
        return DEFAULT_RENDER_THREADS


def save_render_thread_count(path, value):
    value = parse_render_thread_count(value)
    directory = os.path.dirname(os.path.abspath(path))
    os.makedirs(directory, exist_ok=True)
    temp_path = path + '.tmp'
    with open(temp_path, 'w', encoding='utf-8') as file_obj:
        json.dump({'render_threads': value}, file_obj, ensure_ascii=False, indent=2)
        file_obj.flush()
        os.fsync(file_obj.fileno())
    os.replace(temp_path, path)


class RenderConcurrencyController:
    def __init__(self, limit):
        self._condition = threading.Condition()
        self._limit = parse_render_thread_count(limit)
        self._active = 0

    def get_limit(self):
        with self._condition:
            return self._limit

    def set_limit(self, value):
        value = parse_render_thread_count(value)
        with self._condition:
            self._limit = value
            self._condition.notify_all()

    def acquire(self):
        with self._condition:
            while self._active >= self._limit:
                self._condition.wait()
            self._active += 1

    def release(self):
        with self._condition:
            self._active -= 1
            self._condition.notify_all()
```

- [ ] **Step 4: 运行测试确认通过**

Run: `python -m unittest discover -s 1/tests -p "test_render_concurrency.py" -v`

Expected: 4 tests PASS。

### Task 2: Flask 设置接口与动态渲染调度器

**Files:**
- Create: `1/tests/test_server_settings.py`
- Modify: `1/server.py`

- [ ] **Step 1: 写设置接口失败测试**

测试使用 Flask `test_client()`，临时替换 `server.SETTINGS_PATH` 和 `server.render_controller`。断言 `GET /settings` 返回默认值、最小值和最大值；`POST /settings` 接受 `10`、写入配置并更新控制器；`0`、`11`、字符串和布尔值返回 400 且不改变原值。

- [ ] **Step 2: 运行接口测试确认 404 失败**

Run: `python -m unittest discover -s 1/tests -p "test_server_settings.py" -v`

Expected: FAIL，`GET /settings` 返回 404。

- [ ] **Step 3: 接入配置常量和接口**

在 `server.py` 导入 `render_concurrency` 的常量、控制器和读写函数。以源码目录或冻结 EXE 目录构造 `video_engine_settings.json`，创建全局 `render_controller`。新增：

```python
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
        value = parse_render_thread_count(data.get('render_threads'))
        save_render_thread_count(SETTINGS_PATH, value)
        render_controller.set_limit(value)
    except ValueError as error:
        return jsonify({'status': 'error', 'message': str(error)}), 400
    except OSError as error:
        return jsonify({'status': 'error', 'message': short_error_message(error)}), 500
    return jsonify({'status': 'success', 'render_threads': value})
```

- [ ] **Step 4: 将无限 worker 改为许可调度**

把现有单个任务处理体提取为 `process_render_task(task)`。新增 `render_dispatcher()`：先从 `render_queue` 取任务，再调用 `render_controller.acquire()`，随后启动守护任务线程；任务函数的 `finally` 中依次调用 `render_controller.release()` 和 `render_queue.task_done()`。程序入口只启动一个 `render_dispatcher` 线程，不再按固定常量启动无限 worker。

- [ ] **Step 5: 运行所有 Python 测试和语法检查**

Run: `python -m unittest discover -s 1/tests -v`

Expected: all tests PASS。

Run: `python -m py_compile 1/server.py 1/render_concurrency.py`

Expected: exit 0。

### Task 3: 插件纯逻辑工具与测试

**Files:**
- Create: `1/chrome-sc2.5/ui-utils.js`
- Create: `1/chrome-sc2.5/tests/ui-utils.test.js`
- Modify: `1/chrome-sc2.5/manifest.json`

- [ ] **Step 1: 写数量、截取、关页和视频选择的失败测试**

使用 `node:test` 和 `node:assert/strict` 测试：数量 `10/15` 返回 10，超过总数限制为总数，空值和 0 抛错；视频列表按顺序只取前 N 个有效 ID；只有抖音域名、接口成功、开关开启时返回应关页；视频选择优先面积最大的可见元素并能在没有播放事件时工作。

- [ ] **Step 2: 运行测试确认模块不存在而失败**

Run: `node --test 1/chrome-sc2.5/tests/ui-utils.test.js`

Expected: FAIL，错误包含 `Cannot find module '../ui-utils.js'`。

- [ ] **Step 3: 实现浏览器和 Node 双环境工具模块**

`ui-utils.js` 以 IIFE 暴露 `globalThis.DoramiUtils`，并在 Node 下赋给 `module.exports`。实现 `normalizeOpenCount(raw, total)`、`takeVideoIds(videos, count)`、`shouldCloseTab(hostname, enabled, responseOk)` 和 `selectBestVisibleVideo(videos, viewportWidth, viewportHeight)`。

- [ ] **Step 4: 运行 Node 测试确认通过**

Run: `node --test 1/chrome-sc2.5/tests/ui-utils.test.js`

Expected: all tests PASS。

- [ ] **Step 5: 在 manifest 的 content script 中先加载工具模块**

将第二组 `js` 调整为 `['ui-utils.js', 'content.js']`，并增加：

```json
"background": {
  "service_worker": "background.js"
}
```

### Task 4: 后台错峰开页和可靠关页

**Files:**
- Modify: `1/chrome-sc2.5/background.js`
- Modify: `1/chrome-sc2.5/content.js`

- [ ] **Step 1: 在后台实现消息调度**

为 `background.js` 增加 `open_video_tabs` 和 `close_current_tab` 分支。开页分支验证 URL 数组后，以 1500ms 间隔执行 `chrome.tabs.create({url, active: false})`，收集失败数量并异步响应。关页分支只删除 `sender.tab.id` 对应标签页。

- [ ] **Step 2: 在识别列表增加数量输入和动态范围**

在 `injectVideoListPanel()` 增加 `dorami-open-count` 数值输入。`refreshVideoList()` 每次更新总数时同步 `max`，且仅在当前值为空或超出范围时使用总数。打开按钮用 `normalizeOpenCount` 和 `takeVideoIds` 生成 URL，并发送 `open_video_tabs` 消息。

- [ ] **Step 3: 增加标题单击复制**

标题元素使用 `.dorami-copy-title`、`data-video-id` 定位，不把原始标题直接放入未转义属性。列表点击事件根据 ID 从 `state.recognizedVideos` 读取标题，调用 `navigator.clipboard.writeText`，显示短暂成功或失败反馈。

- [ ] **Step 4: 增加自动关页开关**

极速控制台增加 checkbox `dorami-auto-close`。初始从 `chrome.storage.local` 读取，缺失时为 `true`；变化时持久化。`sendDownloadRequest()` 收到成功响应后，根据 `shouldCloseTab` 判断并发送 `close_current_tab`，失败路径不发送。

- [ ] **Step 5: 运行插件工具测试和语法检查**

Run: `node --test 1/chrome-sc2.5/tests/ui-utils.test.js`

Expected: all tests PASS。

Run: `node --check 1/chrome-sc2.5/content.js`

Run: `node --check 1/chrome-sc2.5/background.js`

Run: `node --check 1/chrome-sc2.5/ui-utils.js`

Expected: all exit 0。

### Task 5: 下载按钮自动初始化与后台节流

**Files:**
- Modify: `1/chrome-sc2.5/content.js`

- [ ] **Step 1: 让视频发现立即触发选择**

`ensureTrackedVideos()` 为新视频绑定一次性的 `loadedmetadata`、`canplay` 和 `emptied` 监听，并在扫描结束调用 `selectCurrentVideo()`。该函数使用 `selectBestVisibleVideo`，选中项改变时恢复按钮状态。

- [ ] **Step 2: 监听影响播放器的 DOM 属性变化**

MutationObserver 增加 `attributes: true` 和 `attributeFilter: ['src', 'style', 'class']`，继续使用 debounce，确保抖音播放器延迟挂载或 SPA 切换后重新选择。

- [ ] **Step 3: 页面不可见时停止位置动画循环**

新增 `visibilitychange` 处理：隐藏时取消 `requestAnimationFrame` 并清空 ID；恢复时调用 `ensureTrackedVideos()` 和 `startSyncLoop()`。`startSyncLoop()` 防止重复启动。

- [ ] **Step 4: 运行 Node 测试和语法检查**

Run: `node --test 1/chrome-sc2.5/tests/ui-utils.test.js`

Run: `node --check 1/chrome-sc2.5/content.js`

Expected: all PASS / exit 0。

### Task 6: 极速控制台线程设置

**Files:**
- Modify: `1/chrome-sc2.5/content.js`

- [ ] **Step 1: 增加线程数控件和状态**

在标题文案区域下方增加数值输入 `dorami-render-threads`（min 1、max 10、默认 3）、保存按钮 `dorami-save-render-threads` 和状态文本。控件布局保持控制台 280px 宽度内不溢出。

- [ ] **Step 2: 从软件读取当前设置**

控制台挂载后调用 `GET http://127.0.0.1:5000/settings`，用响应中的当前值和上下限更新控件。本地软件离线时显示“引擎离线”，保留默认值但不声称已生效。

- [ ] **Step 3: 保存并只采用服务端确认值**

保存按钮先验证整数 1-10，再 `POST /settings`。成功后用响应的 `render_threads` 更新输入和“已生效”状态；400/500 或网络失败时显示返回错误且不写入插件本地假状态。

- [ ] **Step 4: 再次运行全部测试和静态检查**

Run: `python -m unittest discover -s 1/tests -v`

Run: `node --test 1/chrome-sc2.5/tests/ui-utils.test.js`

Run: `python -m py_compile 1/server.py 1/render_concurrency.py`

Run: `node --check 1/chrome-sc2.5/content.js 1/chrome-sc2.5/background.js 1/chrome-sc2.5/ui-utils.js`

Expected: all PASS / exit 0。

### Task 7: 打包与产物验证

**Files:**
- Modify: `1/server.spec`
- Replace: `1/dist/素材下载v2.5.exe`
- Replace: `1/chrome-sc2.5.zip`

- [ ] **Step 1: 把并发模块加入 PyInstaller 分析输入**

确认 `server.spec` 能自动收集同目录 `render_concurrency.py`；若分析未收集，则在 `hiddenimports` 增加 `'render_concurrency'`。

- [ ] **Step 2: 构建软件**

Run from `1`: `pyinstaller --clean --noconfirm server.spec`

Expected: exit 0，生成 `1/dist/server.exe`。

- [ ] **Step 3: 运行新 EXE 并验证设置接口**

启动新 EXE 后请求 `GET /settings`，预期返回当前线程数、最小值 1、最大值 10；POST 10 后再次 GET 返回 10，POST 11 返回 400。完成后从托盘安全退出测试进程。

- [ ] **Step 4: 生成插件 ZIP**

使用 PowerShell `Compress-Archive` 从 `1/chrome-sc2.5` 的父目录打包，确保 ZIP 根目录是 `chrome-sc2.5/` 且包含 `ui-utils.js`、修改后的 `background.js`、`content.js` 和 `manifest.json`。

- [ ] **Step 5: 验证产物内容与最终测试**

Run: `tar -tf 1/chrome-sc2.5.zip`

Expected: 新文件齐全且无 `tests/`（测试目录不装入发布包）。

Run: `python -m unittest discover -s 1/tests -v`

Run: `node --test 1/chrome-sc2.5/tests/ui-utils.test.js`

Expected: all tests PASS。

- [ ] **Step 6: 记录生效步骤**

交付说明必须包含：从托盘退出旧软件、以新 EXE 替换并启动、Chrome 扩展管理页点击“重新加载”、刷新已打开的罗盘/抖音页面。线程设置保存后立即影响尚未开始的剪辑，正在剪辑的任务保持不变。
