#!/usr/bin/env python3
"""
THIRD-PARTY-LICENSES.txt — лицензии всего, что вкомпоновано в сервер.

    LIBAV_DIR=<папка FFmpeg> python3 tools/third-party.py

Список библиотек — из cargo metadata для всех систем, тексты — из их исходников.
Запускать после смены зависимостей в rust/app/Cargo.toml.
"""
import glob
import json
import os
import re
import subprocess

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TARGETS = ['x86_64-pc-windows-msvc', 'x86_64-unknown-linux-musl', 'aarch64-unknown-linux-musl',
           'armv7-unknown-linux-musleabihf', 'aarch64-apple-darwin', 'x86_64-apple-darwin',
           'aarch64-linux-android', 'armv7-linux-androideabi']
FF = os.environ['LIBAV_DIR']


def read(path):
    with open(path, encoding='utf-8', errors='replace') as f:
        return '\n'.join(l.rstrip() for l in f.read().replace('\r\n', '\n').split('\n')).strip()


packages = {}
for t in TARGETS:
    meta = json.loads(subprocess.run(
        ['cargo', 'metadata', '--format-version', '1', '--locked', '--filter-platform', t],
        cwd=os.path.join(ROOT, 'rust', 'app'), check=True, capture_output=True).stdout)
    info = {p['id']: p for p in meta['packages']}
    nodes = {n['id']: n for n in meta['resolve']['nodes']}
    # Только то, что попадает в сборку: без build- и dev-зависимостей
    stack, seen = [meta['resolve']['root']], set()
    while stack:
        i = stack.pop()
        if i in seen:
            continue
        seen.add(i)
        stack += [d['pkg'] for d in nodes[i]['deps'] if any(k['kind'] is None for k in d['dep_kinds'])]
    for i in seen - {meta['resolve']['root']}:
        packages[i] = info[i]

texts, missing = {}, []
for p in sorted(packages.values(), key=lambda p: (p['name'], p['version'])):
    folder = os.path.dirname(p['manifest_path'])
    title = f"{p['name']} {p['version']} ({p['license'] or 'см. текст'})"
    files = sorted(f for f in glob.glob(folder + '/*') if os.path.isfile(f)
                   and re.match(r'(licen[sc]e|copying|copyright|notice|unlicense)', os.path.basename(f), re.I))
    if not files:
        missing.append(f"{title}, {p['repository'] or ''}")
    for f in files:
        texts.setdefault(read(f), []).append(title)

out = ['TorrStream — лицензии сторонних частей', '',
       'Код самого TorrStream распространяется по лицензии MIT (файл LICENSE).',
       'Ниже — библиотеки, вкомпонованные в сборки сервера, и тексты их лицензий.', '']
line = '=' * 78
out += [line, 'FFmpeg 7.1.3 (LGPL 2.1 или новее)', 'https://ffmpeg.org',
        'Собран без частей GPL (rust/libav/build.sh). Исходники лежат в каждом релизе рядом со сборками.',
        line, '', read(os.path.join(FF, 'COPYING.LGPLv2.1')), '']
inter = os.path.join(ROOT, 'tools', 'OFL.txt')
out += [line, 'Шрифт Inter (SIL Open Font License 1.1), https://github.com/rsms/inter', line, '', read(inter), '']
quick = glob.glob(os.path.join(os.path.dirname(next(p for p in packages.values() if p['name'] == 'rquickjs-sys')['manifest_path']), 'quickjs', 'LICENSE'))
if quick:
    texts.setdefault(read(quick[0]), []).append('QuickJS (MIT)')
for text, names in sorted(texts.items(), key=lambda x: x[1][0].lower()):
    out += [line, *sorted(set(names), key=str.lower), line, '', text, '']
if missing:
    out += [line, 'Библиотеки, в пакетах которых нет текста лицензии (лицензия указана в скобках):', line, '', *missing, '']
with open(os.path.join(ROOT, 'THIRD-PARTY-LICENSES.txt'), 'w', encoding='utf-8', newline='\n') as f:
    f.write('\n'.join(out).rstrip() + '\n')
print(f'библиотек {len(packages)}, текстов {len(texts)}, без текста {len(missing)}')
