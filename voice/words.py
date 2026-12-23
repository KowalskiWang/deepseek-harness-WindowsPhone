#!/usr/bin/env python3
"""把 words.txt 里的词拆成模型的单位，写成引擎用的热词文件（每行一个词，单位之间空格）。
用法: words.py [模型目录] [输出文件]      省略时用中英模型，只检查不写文件"""
import re, sys
from functools import lru_cache
from pathlib import Path

HERE = Path(__file__).resolve().parent
CJK = re.compile(r'[\u4e00-\u9fff]')
DIGITS = dict(zip('0123456789', '零一二三四五六七八九'))


def spell(word, tokens):
    """→ 单位列表；有模型写不出来的字时返回 None"""
    out = []
    for part in re.findall(r'[\u4e00-\u9fff]|[A-Za-z]+|[0-9]', word):
        if part.isdigit(): part = DIGITS[part]  # 模型把数字写成汉字
        if CJK.match(part):
            if part not in tokens: return None
            out.append(part)
            continue
        text = '▁' + part.upper()

        @lru_cache(None)
        def best(i):  # 从 i 开始最少用几个字母块
            if i == len(text): return ()
            ways = [(text[i:j],) + rest for j in range(i + 1, len(text) + 1) if text[i:j] in tokens for rest in [best(j)] if rest is not None]
            return min(ways, key=lambda w: (len(w), -len(w[0]))) if ways else None
        pieces = best(0)
        if pieces is None: return None
        out += pieces
    return out


def build(model, words=HERE / 'words.txt'):
    tokens = {l.rsplit(' ', 1)[0] for l in (Path(model) / 'tokens.txt').read_text(encoding='utf8').splitlines() if ' ' in l}
    lines, bad = [], []
    for w in words.read_text(encoding='utf8').splitlines():
        w = w.strip()
        if not w or w.startswith('#'): continue
        s = spell(w, tokens)
        if s and len(s) > 1: lines.append(' '.join(s))
        elif not s: bad.append(w)
    return list(dict.fromkeys(lines)), bad


if __name__ == '__main__':
    model = sys.argv[1] if len(sys.argv) > 1 else HERE / 'downloads/model-zh-en-small'
    lines, bad = build(model)
    if len(sys.argv) > 2: Path(sys.argv[2]).write_text('\n'.join(lines) + '\n', encoding='utf8')
    print(f'{len(lines)} 个词' + (f'；模型没有其中的字，跳过: {"、".join(bad)}' if bad else ''))
