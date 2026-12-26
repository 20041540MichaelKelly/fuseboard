// The report is drawn with the board's own page, so the two can never look different.
import fs from 'node:fs';
fs.mkdirSync('dist/ui', { recursive: true });
for (const f of ['board.js', 'board.css', 'report.html']) fs.copyFileSync(`../board/internal/web/${f}`, `dist/ui/${f}`);
fs.chmodSync('dist/cli.js', 0o755);
