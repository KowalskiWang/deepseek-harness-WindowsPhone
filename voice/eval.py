#!/usr/bin/env python3
"""用电脑上的验证程序比较模型。用法: eval.py <voice-test 程序> <音频目录（含 ref.txt: 编号|原文）>"""
import re, subprocess, sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

DL = Path(__file__).resolve().parent / 'downloads'
MODELS = ['model-zh-en-small', 'model-zh-14m']


def units(s):  # 汉字按字、英文按词，忽略标点和大小写
    return re.findall(r'[a-z0-9]+|[\u4e00-\u9fff]', s.lower())


def distance(a, b):
    row = list(range(len(b) + 1))
    for i, x in enumerate(a, 1):
        prev, row[0] = row[0], i
        for j, y in enumerate(b, 1):
            prev, row[j] = row[j], min(row[j] + 1, row[j - 1] + 1, prev + (x != y))
    return row[-1]


def run(exe, model, wav, method):
    d = DL / model
    files = ['tokens.txt'] + [f'{n}_jit_trace-pnnx.ncnn.{e}' for n in ('encoder', 'decoder', 'joiner') for e in ('param', 'bin')]
    r = subprocess.run([exe] + [str(d / f) for f in files] + [str(wav), '2', method], capture_output=True, text=True, timeout=60)
    text = re.search(r'^text: ?(.*)$', r.stdout, re.M)
    rtf = re.search(r'RTF\).*= ([\d.]+)', r.stderr)
    return (text.group(1).strip() if text else f'失败({r.returncode}) {r.stderr[-200:]}'), float(rtf.group(1)) if rtf else -1


def main():
    exe, folder = sys.argv[1], Path(sys.argv[2])
    refs = [l.split('|', 1) for l in (folder / 'ref.txt').read_text(encoding='utf8').splitlines() if '|' in l]
    for model in MODELS:
        for method in ('greedy_search', 'modified_beam_search'):
            with ThreadPoolExecutor(3) as pool:
                got = list(pool.map(lambda r: run(exe, model, folder / f'{r[0]}.wav', method), refs))
            err = sum(distance(units(r[1]), units(g[0])) for r, g in zip(refs, got))
            total = sum(len(units(r[1])) for r in refs)
            print(f'\n== {model} / {method}: 错误 {err}/{total} = {err / total:.1%}')
            for (n, ref), (text, rtf) in zip(refs, got):
                print(f'{n} 原文 {ref}\n  识别 {text}   (RTF {rtf})')


main()
