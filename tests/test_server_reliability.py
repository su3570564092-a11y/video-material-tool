import os
import sys
import tempfile
import threading
import unittest
from unittest import mock


SERVER_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if SERVER_DIR not in sys.path:
    sys.path.insert(0, SERVER_DIR)

import server


class Result:
    def __init__(self, returncode=0, stdout='', stderr=''):
        self.returncode = returncode
        self.stdout = stdout
        self.stderr = stderr


class FakeRangeResponse:
    status_code = 206
    headers = {'content-range': 'bytes 0-99/100'}

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc_value, traceback):
        return False

    def iter_content(self, _chunk_size):
        yield b'x' * 50


class ServerReliabilityTests(unittest.TestCase):
    def test_target_paths_are_reserved_atomically(self):
        worker_count = 24
        barrier = threading.Barrier(worker_count)
        paths = []
        paths_lock = threading.Lock()

        with tempfile.TemporaryDirectory() as temp_dir:
            def reserve_path():
                barrier.wait()
                reserved = server.prepare_target_paths(temp_dir, '')
                with paths_lock:
                    paths.append(reserved)

            workers = [threading.Thread(target=reserve_path) for _ in range(worker_count)]
            for worker in workers:
                worker.start()
            for worker in workers:
                worker.join(5)

            self.assertEqual(len(paths), worker_count)
            self.assertEqual(len({item['sequence'] for item in paths}), worker_count)
            self.assertEqual(len({item['download_tmp'] for item in paths}), worker_count)
            self.assertTrue(all(os.path.exists(item['download_tmp']) for item in paths))

    def test_network_connection_failures_are_retried(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            target = os.path.join(temp_dir, 'download.part')
            calls = {'count': 0}

            def download(_url, filepath, _headers, _title, _total_size):
                calls['count'] += 1
                if calls['count'] < 3:
                    raise server.requests.ConnectionError('HTTPSConnectionPool failed')
                with open(filepath, 'wb') as file_obj:
                    file_obj.write(b'video-data' * 2048)

            with mock.patch.object(server, 'probe_remote_file', return_value=(0, False)), \
                    mock.patch.object(server, 'download_single_stream', side_effect=download), \
                    mock.patch.object(server, 'validate_downloaded_video'), \
                    mock.patch.object(server.time, 'sleep') as sleep, \
                    mock.patch('builtins.print'):
                server.attempt_download('https://cdn.example/video', target, 'task', '', '')

            self.assertEqual(calls['count'], 3)
            self.assertEqual(sleep.call_count, 2)

    def test_exhausted_network_retries_return_clear_message(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            target = os.path.join(temp_dir, 'download.part')
            failure = server.requests.ConnectionError('HTTPSConnectionPool failed')
            with mock.patch.object(server, 'probe_remote_file', return_value=(0, False)), \
                    mock.patch.object(server, 'download_single_stream', side_effect=failure), \
                    mock.patch.object(server.time, 'sleep'), \
                    mock.patch('builtins.print'):
                with self.assertRaisesRegex(RuntimeError, '网络连接失败，已重试 3 次'):
                    server.attempt_download('https://cdn.example/video', target, 'task', '', '')

    def test_incomplete_range_is_rejected(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            target = os.path.join(temp_dir, 'download.part')
            with mock.patch.object(server.requests, 'get', return_value=FakeRangeResponse()):
                with self.assertRaisesRegex(RuntimeError, '分片下载不完整'):
                    server.download_with_ranges(
                        'https://cdn.example/video', target, 100, {}, 1, 'task'
                    )

    def test_h264_is_preferred_for_editor_compatibility(self):
        with mock.patch.object(server, 'get_available_encoders', return_value={'h264_nvenc'}), \
                mock.patch.object(server, 'detect_gpu_name', return_value='nvidia geforce'):
            codec, _args = server.choose_video_encoder('ffmpeg')
        self.assertEqual(codec, 'h264_nvenc')

    def test_render_validation_rejects_decode_errors(self):
        metadata = {'width': 1080, 'height': 1920, 'duration': 10}
        with mock.patch.object(server, 'probe_local_video', return_value=metadata), \
                mock.patch.object(
                    server,
                    'run_process',
                    return_value=Result(returncode=1, stderr='Invalid NAL unit size'),
                ):
            with self.assertRaisesRegex(RuntimeError, '成片完整性校验失败'):
                server.validate_rendered_video('broken.mp4', 'ffmpeg')


if __name__ == '__main__':
    unittest.main()
