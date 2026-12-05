"""Chép js/lunar.js + js/tide.js vào khối `const LUNAR = (() => { ... })` của worker/worker.js.

Worker là một file nên giữ bản sao; sửa lunar.js / tide.js xong thì chạy:
    python3 tools/sync-worker-lunar.py
"""
from pathlib import Path

root = Path(__file__).resolve().parent.parent
worker = root / 'worker' / 'worker.js'
lun = (root / 'js' / 'lunar.js').read_text()
lun = lun[lun.index('const TZ = 7;'):lun.index('export function dayName')]
tide = (root / 'js' / 'tide.js').read_text()
tide = tide[tide.index('export const TIDE_DEFAULT'):]

body = (lun + '\n' + tide).replace('export ', '')
body = body.replace("const pad = (n) => String(n).padStart(2, '0');", "const pad2 = (n) => String(n).padStart(2, '0');").replace('${pad(', '${pad2(')
# tide.js có pad/addDay riêng: dùng chung bản của lunar.js
i = body.index('const pad2', body.index('TIDE_DEFAULT'))
j = body.index('/** Cấu hình đã lưu')
body = body[:i] + body[j:]
indented = '\n'.join(('  ' + l if l.strip() else '') for l in body.rstrip().split('\n'))

s = worker.read_text()
a = s.index('const LUNAR = (() => {')
b = s.index('  return { toLunar, nextLunar', a)
worker.write_text(s[:a] + 'const LUNAR = (() => {\n' + indented + '\n\n' + s[b:])
print('Đã chép lunar.js + tide.js vào worker/worker.js')
