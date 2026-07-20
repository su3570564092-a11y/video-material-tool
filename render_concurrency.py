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
        raise ValueError(
            f'剪辑线程数必须在 {MIN_RENDER_THREADS}-{MAX_RENDER_THREADS} 之间'
        )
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
            self._active = max(0, self._active - 1)
            self._condition.notify_all()
