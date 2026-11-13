#!/usr/bin/env python3
"""
Архивы релиза и TorrStream-version.json для обновления из админки (services/updater.js).

    python3 tools/release-manifest.py --dist dist --out release \
        --version TorrStream.1.0.60 --notes-file notes.txt [--date 2026-11-13]

В dist — сборки под именами из ASSETS и pssuspend.exe (едет в архив Windows).
В out появятся три архива и манифест: для каждой системы — архив, имя сборки
в нём, их sha256 и размеры. Updater качает архив своей системы и сверяет обе
суммы, поэтому манифест выкладывается последним, когда архивы уже на месте.

notes.txt — текст тега: строки «- …» становятся пунктами «что нового»; если
таких нет — каждый абзац отдельным пунктом.
"""
import argparse
import datetime
import hashlib
import json
import os
import sys
import zipfile

# система (как в updater.js) → (архив, сборка)
ASSETS = {
    'windows-x64': ('TorrStream-windows.zip', 'TorrStream-windows-x64.exe'),
    'linux-x64': ('TorrStream-linux.zip', 'TorrStream-linux-amd64'),
    'linux-arm64': ('TorrStream-linux.zip', 'TorrStream-linux-arm64'),
    'linux-arm': ('TorrStream-linux.zip', 'TorrStream-linux-armv7'),
    'darwin-x64': ('TorrStream-macos.zip', 'TorrStream-macos-x64'),
    'darwin-arm64': ('TorrStream-macos.zip', 'TorrStream-macos-arm64'),
}
# Что ещё кладётся в архив, кроме сборок
EXTRA = {
    'TorrStream-windows.zip': ['pssuspend.exe'],
}


def sha256(path):
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for chunk in iter(lambda: f.read(1 << 20), b''):
            h.update(chunk)
    return h.hexdigest()


def parse_notes(text):
    lines = [l.rstrip() for l in text.splitlines()]
    bullets = [l.lstrip()[2:].strip() for l in lines if l.lstrip().startswith(('- ', '* ', '• '))]
    if bullets:
        return [b for b in bullets if b]
    paragraphs, cur = [], []
    for l in lines + ['']:
        if l.strip():
            cur.append(l.strip())
        elif cur:
            paragraphs.append(' '.join(cur))
            cur = []
    return paragraphs


def write_zip(path, files, dist):
    # Права 755 внутри архива: после распаковки на Linux/macOS сборка сразу запускается
    with zipfile.ZipFile(path, 'w', zipfile.ZIP_DEFLATED, compresslevel=9) as z:
        for name in files:
            src = os.path.join(dist, name)
            info = zipfile.ZipInfo(name, date_time=datetime.datetime.now().timetuple()[:6])
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = (0o100755 << 16)
            with open(src, 'rb') as f:
                z.writestr(info, f.read(), compresslevel=9)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--dist', required=True)
    ap.add_argument('--out', required=True)
    ap.add_argument('--version', required=True)
    ap.add_argument('--notes-file')
    ap.add_argument('--date', default=datetime.date.today().isoformat())
    a = ap.parse_args()

    os.makedirs(a.out, exist_ok=True)
    zips = {}
    for zip_name, file_name in ASSETS.values():
        zips.setdefault(zip_name, []).append(file_name)
    for zip_name, files in zips.items():
        files = files + EXTRA.get(zip_name, [])
        missing = [f for f in files if not os.path.isfile(os.path.join(a.dist, f))]
        if missing:
            sys.exit(f'Нет файлов для {zip_name}: {", ".join(missing)}')
        write_zip(os.path.join(a.out, zip_name), files, a.dist)

    notes = []
    if a.notes_file and os.path.isfile(a.notes_file):
        with open(a.notes_file, encoding='utf-8') as f:
            notes = parse_notes(f.read())

    manifest = {'version': a.version, 'date': a.date, 'notes': notes, 'assets': {}}
    for system, (zip_name, file_name) in ASSETS.items():
        zip_path = os.path.join(a.out, zip_name)
        file_path = os.path.join(a.dist, file_name)
        manifest['assets'][system] = {
            'zip': zip_name,
            'zipSha256': sha256(zip_path),
            'zipSize': os.path.getsize(zip_path),
            'file': file_name,
            'sha256': sha256(file_path),
            'size': os.path.getsize(file_path),
        }
    with open(os.path.join(a.out, 'TorrStream-version.json'), 'w', encoding='utf-8') as f:
        json.dump(manifest, f, ensure_ascii=False, indent=2)
        f.write('\n')
    print(json.dumps(manifest, ensure_ascii=False, indent=2))


if __name__ == '__main__':
    main()
