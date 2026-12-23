#!/usr/bin/env python3
"""下载本地语音识别所需的模型、引擎源码和编译工具到 voice/downloads/。

大文件分段并行下载，可反复运行续传；完成后逐个校验 SHA-256（或大小）。
用法: python3 voice/fetch.py            下载并校验
      python3 voice/fetch.py --check    只校验已有文件
"""
import hashlib, json, os, sys, time, urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

ROOT = Path(__file__).resolve().parent / 'downloads'
CHUNK = 2 << 20
WORKERS = 16
HF = 'https://huggingface.co/'
MODELS = {
    'model-zh-en-small': ('csukuangfj/sherpa-ncnn-streaming-zipformer-small-bilingual-zh-en-2023-02-16', '5fb2fb06fe78a776dbda78226c42d435359064f7', 6),
    'model-zh-14m': ('marcoyang/sherpa-ncnn-streaming-zipformer-zh-14M-2023-02-23', 'caf018c3b4ab7fabb313cbf89066283d38324682', 3),
}
GH = 'https://github.com/'
ARCHIVES = [  # 路径, 地址, SHA-256（取自官方发布页或 sherpa-ncnn 的 cmake 文件；
    # sherpa-ncnn 自身没有公布哈希，记录的是首次下载时的值）
    ('toolchain/llvm-mingw-20261215-ucrt-macos-universal.tar.xz', GH + 'mstorsjo/llvm-mingw/releases/download/20261215/llvm-mingw-20261215-ucrt-macos-universal.tar.xz', 'b4351e7d29b9b0a706802a29e9006b0c617e06608d8d781d521d463c783bf46c'),
    ('engine/ncnn-c4193aadbbb56582aa87b1850dd3d98fb8fd936d.zip', GH + 'Tencent/ncnn/archive/c4193aadbbb56582aa87b1850dd3d98fb8fd936d.zip', 'da5563a86045d66ecf34820f82edec67906f988c61ecd3787f7e5df8bdfb43c0'),
    ('engine/sherpa-ncnn-2.1.15.tar.gz', GH + 'k2-fsa/sherpa-ncnn/archive/refs/tags/v2.1.15.tar.gz', 'f4bb8bdd3cea20049cff97aa90dec1cee048b7fdac9a92464ca64df7efe5f27b'),
    ('engine/kissfft-febd4caeed32e33ad8b2e0bb5ea77542c40f18ec.zip', GH + 'mborgerding/kissfft/archive/febd4caeed32e33ad8b2e0bb5ea77542c40f18ec.zip', '497103e664168ebe39580b757adbe616f6cf85a16572af581ca7bc42d0ab13fd'),
    ('engine/kaldi-native-fbank-1.21.5.tar.gz', GH + 'csukuangfj/kaldi-native-fbank/archive/refs/tags/v1.21.5.tar.gz', '499966d4cdeb05060df2b26a0c171f92a6a2a119e7747b69e621e62c7fad0e9c'),
]


def request(url, headers=None, timeout=30):
    return urllib.request.urlopen(urllib.request.Request(url, headers=dict({'User-Agent': 'curl/8'}, **(headers or {}))), timeout=timeout)


def sha256(path):
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for b in iter(lambda: f.read(1 << 20), b''):
            h.update(b)
    return h.hexdigest()


def items():
    out = []
    for folder, (repo, rev, wavs) in MODELS.items():
        want = {f'{n}_jit_trace-pnnx.ncnn.{e}' for n in ('encoder', 'decoder', 'joiner') for e in ('param', 'bin')}
        want |= {'tokens.txt', 'README.md'} | {f'test_wavs/{i}.wav' for i in range(wavs)}
        with request(f'{HF}api/models/{repo}/tree/{rev}?recursive=true') as r:
            for x in json.load(r):
                if x['path'] in want:
                    out.append((f"{folder}/{x['path']}", f"{HF}{repo}/resolve/{rev}/{x['path']}", x['size'], (x.get('lfs') or {}).get('oid')))
    for path, url, digest in ARCHIVES:
        try:
            with request(url, {'Range': 'bytes=0-0'}) as r:
                size = int(r.headers['Content-Range'].split('/')[1]) if r.status == 206 else None
        except (KeyError, TypeError):
            size = None
        out.append((path, url, size, digest))
    return out


def good(path, size, digest):
    if not path.exists() or (size is not None and path.stat().st_size != size):
        return False
    return not digest or sha256(path) == digest


def piece(url, part, start, end):
    """下载 [start, end]；end 为 None 时下载整个文件。已完成的分段直接跳过。"""
    n = None if end is None else end - start + 1
    if part.exists() and (n is None or part.stat().st_size == n):
        return 0
    for attempt in range(8):
        try:
            with request(url, {} if n is None else {'Range': f'bytes={start}-{end}'}) as r:
                if n is not None and r.status != 206 and start:
                    raise OSError('服务器不支持分段')
                data = r.read()
            if n is not None and len(data) != n:
                raise OSError(f'分段不完整 {len(data)}/{n}')
            tmp = part.with_name(part.name + '.tmp')
            tmp.write_bytes(data)
            tmp.replace(part)
            return len(data)
        except Exception as e:
            err = e
            time.sleep(min(2 ** attempt, 15))
    raise RuntimeError(f'{url} {start}: {err}')


def main():
    todo, bad = [], []
    listing = items()
    for path, url, size, digest in listing:
        if not good(ROOT / path, size, digest):
            todo.append((path, url, size, digest))
    if '--check' in sys.argv:
        for p, *_ in todo:
            print('缺失或损坏', p)
        print(f'{len(listing) - len(todo)}/{len(listing)} 个文件完好')
        return 1 if todo else 0
    parts = {}
    with ThreadPoolExecutor(WORKERS) as pool:
        jobs = []
        for path, url, size, digest in todo:
            dest = ROOT / path
            dest.parent.mkdir(parents=True, exist_ok=True)
            tmp = ROOT / '.parts'
            tmp.mkdir(exist_ok=True)
            base = path.replace('/', '__')
            ranges = [(0, None)] if not size else [(a, min(a + CHUNK, size) - 1) for a in range(0, size, CHUNK)]
            parts[path] = [tmp / f'{base}.{a}' for a, _ in ranges]
            jobs += [pool.submit(piece, url, p, a, b) for p, (a, b) in zip(parts[path], ranges)]
        t0, got, done = time.time(), 0, 0
        for j in as_completed(jobs):
            try:
                got += j.result()
            except Exception as e:
                bad.append(str(e))
            done += 1
            if done % 5 == 0 or done == len(jobs):
                print(f'{done}/{len(jobs)} 段 {got >> 20} MB {got / 1024 / max(time.time() - t0, 1):.0f} KB/s', flush=True)
    for path, url, size, digest in todo:
        dest = ROOT / path
        if not all(p.exists() for p in parts[path]):
            bad.append('未下完 ' + path)
            continue
        with open(dest, 'wb') as f:
            for p in parts[path]:
                f.write(p.read_bytes())
        if good(dest, size, digest):
            for p in parts[path]:
                p.unlink()
        else:
            bad.append('校验失败 ' + path)
    print('\n'.join(bad) if bad else f'全部 {len(listing)} 个文件下载并校验完成', flush=True)
    return 1 if bad else 0


if __name__ == '__main__':
    sys.exit(main())
