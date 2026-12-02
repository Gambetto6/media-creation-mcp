#!/usr/bin/env python3
"""生成含纯 JS 依赖的离线候选包；只读源码，不收集用户配置或数据。"""
import hashlib
import json
import sys
import zipfile
from pathlib import Path


def main():
    root = Path(__file__).resolve().parent.parent
    destination = Path(sys.argv[1]).resolve()
    destination.parent.mkdir(parents=True, exist_ok=True)
    files = [root / name for name in [
        'README.md', 'AGENT-INSTALL.md', 'package.json', 'package-lock.json', 'media-creation-mcp.mjs',
    ]]
    for directory in ['lib', 'deploy', 'test', 'scripts', 'node_modules']:
        files.extend(path for path in (root / directory).rglob('*') if path.is_file())
    files = [path for path in files if '.cache' not in path.parts and '.bin' not in path.parts]
    if any(path.name == 'key.txt' or path.name.startswith('.env') or path.suffix == '.node' for path in files):
        raise RuntimeError('候选包文件不符合预期')
    for path in files:
        if root not in path.resolve().parents:
            raise RuntimeError('文件路径越界')
    with zipfile.ZipFile(destination, 'w', compression=zipfile.ZIP_DEFLATED, compresslevel=6) as archive:
        for path in sorted(set(files)):
            archive.write(path, 'media-creation-mcp/' + str(path.relative_to(root)))
    result = {
        'file': destination.name,
        'version': json.loads((root / 'package.json').read_text())['version'],
        'bytes': destination.stat().st_size,
        'sha256': hashlib.sha256(destination.read_bytes()).hexdigest(),
        'file_count': len(set(files)),
    }
    destination.with_suffix('.manifest.json').write_text(json.dumps(result, ensure_ascii=False, indent=2) + '\n')
    print(json.dumps(result, ensure_ascii=False))


if __name__ == '__main__':
    main()
