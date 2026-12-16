// Лёгкий zero-dependency оптимизатор веб-ассетов для сборок Android / iOS / Desktop.
// Полностью безопасен для ES-модулей (сохраняет переводы строк для ASI, не трогает строки/шаблоны/регулярки)
// и существенно уменьшает размер CSS, JS, JSON, SVG и HTML без потери качества и функциональности.
import fs from 'node:fs';
import path from 'node:path';

// Ключевые слова, после которых `/` в JS означает начало регулярного выражения, а не деление
const REGEX_PREV_KW = new Set([
  'return', 'throw', 'case', 'in', 'instanceof', 'typeof', 'void', 'delete',
  'new', 'yield', 'await', 'of', 'do', 'else',
]);
const REGEX_PREV_CH = new Set(['(', '[', '{', ',', ';', ':', '=', '!', '?', '&', '|', '^', '~', '+', '-', '*', '%', '<', '>']);

function isIdentChar(ch) {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') || ch === '_' || ch === '$';
}

export function minifyJS(src) {
  const n = src.length;
  let out = '';
  let i = 0;
  let prevSig = ';'; // последний значимый непробельный символ
  let prevWord = ''; // последнее ключевое слово / идентификатор
  const tplBraces = []; // стек вложенных ${...} внутри шаблонных строк

  const canStartRegex = () => {
    if (prevWord) return REGEX_PREV_KW.has(prevWord);
    return prevSig === '' || REGEX_PREV_CH.has(prevSig);
  };

  while (i < n) {
    const c = src[i];
    const next = i + 1 < n ? src[i + 1] : '';

    // Строковые литералы '...' и "..."
    if (c === '\'' || c === '"') {
      const q = c;
      let j = i + 1;
      while (j < n) {
        if (src[j] === '\\') { j += 2; continue; }
        if (src[j] === q) { j++; break; }
        j++;
      }
      out += src.slice(i, j);
      prevSig = q;
      prevWord = '';
      i = j;
      continue;
    }

    // Шаблонная строка `...`
    if (c === '`') {
      let j = i + 1;
      while (j < n) {
        if (src[j] === '\\') { j += 2; continue; }
        if (src[j] === '$' && src[j + 1] === '{') {
          j += 2;
          tplBraces.push(0);
          prevSig = '{';
          prevWord = '';
          break;
        }
        if (src[j] === '`') {
          j++;
          prevSig = '`';
          prevWord = '';
          break;
        }
        j++;
      }
      out += src.slice(i, j);
      i = j;
      continue;
    }

    // Продолжение шаблонной строки после закрывающей `}` из `${...}`
    if (c === '}' && tplBraces.length > 0 && tplBraces[tplBraces.length - 1] === 0) {
      tplBraces.pop();
      let j = i + 1;
      while (j < n) {
        if (src[j] === '\\') { j += 2; continue; }
        if (src[j] === '$' && src[j + 1] === '{') {
          j += 2;
          tplBraces.push(0);
          prevSig = '{';
          prevWord = '';
          break;
        }
        if (src[j] === '`') {
          j++;
          prevSig = '`';
          prevWord = '';
          break;
        }
        j++;
      }
      out += src.slice(i, j);
      i = j;
      continue;
    }

    // Отслеживаем вложенные `{` / `}` внутри `${...}`
    if (c === '{' && tplBraces.length > 0) {
      tplBraces[tplBraces.length - 1]++;
      out += c;
      prevSig = '{';
      prevWord = '';
      i++;
      continue;
    }
    if (c === '}' && tplBraces.length > 0) {
      tplBraces[tplBraces.length - 1]--;
      out += c;
      prevSig = '}';
      prevWord = '';
      i++;
      continue;
    }

    // Однострочный комментарий // ...
    if (c === '/' && next === '/') {
      i += 2;
      while (i < n && src[i] !== '\n' && src[i] !== '\r') i++;
      continue;
    }

    // Многострочный комментарий /* ... */ (сохраняем маркеры /*! ... */)
    if (c === '/' && next === '*') {
      const keep = src[i + 2] === '!';
      const start = i;
      let hasNewline = false;
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] === '\n') hasNewline = true;
        i++;
      }
      i += 2;
      out += keep ? src.slice(start, i) : (hasNewline ? '\n' : ' ');
      continue;
    }

    // Регулярное выражение /.../flags
    if (c === '/' && canStartRegex()) {
      let j = i + 1;
      let inClass = false;
      while (j < n) {
        if (src[j] === '\\') { j += 2; continue; }
        if (src[j] === '[') inClass = true;
        else if (src[j] === ']') inClass = false;
        else if (src[j] === '/' && !inClass) { j++; break; }
        else if (src[j] === '\n' || src[j] === '\r') break;
        j++;
      }
      while (j < n && /[a-z]/i.test(src[j])) j++;
      out += src.slice(i, j);
      prevSig = '/';
      prevWord = '';
      i = j;
      continue;
    }

    // Идентификатор / ключевое слово
    if (isIdentChar(c)) {
      let j = i + 1;
      while (j < n && isIdentChar(src[j])) j++;
      const word = src.slice(i, j);
      out += word;
      prevWord = word;
      prevSig = word[word.length - 1];
      i = j;
      continue;
    }

    out += c;
    if (c !== ' ' && c !== '\t' && c !== '\r' && c !== '\n') {
      prevSig = c;
      prevWord = '';
    }
    i++;
  }

  // Безопасная очистка отступов и пустых строк без нарушения шаблонных строк
  // (удаляем только строки вне шаблонов: убираем хвостовые пробелы и сжимаем множественные пустые строки)
  const lines = out.split(/\r?\n/);
  const clean = [];
  let inTpl = false;
  for (let li = 0; li < lines.length; li++) {
    const line = lines[li];
    if (!inTpl) {
      const trimmed = line.trim();
      if (trimmed) clean.push(trimmed);
    } else {
      clean.push(line);
    }
    // Быстрая проверка, остались ли мы внутри многострочной шаблонной строки
    let escaped = false;
    let q = null;
    for (let k = 0; k < line.length; k++) {
      const ch = line[k];
      if (escaped) { escaped = false; continue; }
      if (ch === '\\') { escaped = true; continue; }
      if (inTpl) {
        if (ch === '`') inTpl = false;
      } else if (q) {
        if (ch === q) q = null;
      } else {
        if (ch === '\'' || ch === '"') q = ch;
        else if (ch === '`') inTpl = true;
      }
    }
  }
  return clean.join('\n');
}

export function minifyCSS(css) {
  const n = css.length;
  let out = '';
  let i = 0;
  let lastCh = '';
  let pendingSpace = false;

  let inAtRule = false;
  let parenDepth = 0;

  while (i < n) {
    const c = css[i];
    const next = i + 1 < n ? css[i + 1] : '';

    // Комментарии /* ... */
    if (c === '/' && next === '*') {
      i += 2;
      while (i < n && !(css[i] === '*' && css[i + 1] === '/')) i++;
      i += 2;
      continue;
    }

    // Строки '...' и "..." (включая data:image/svg+xml)
    if (c === '\'' || c === '"') {
      if (pendingSpace) { out += ' '; pendingSpace = false; }
      const q = c;
      let j = i + 1;
      while (j < n) {
        if (css[j] === '\\') { j += 2; continue; }
        if (css[j] === q) { j++; break; }
        j++;
      }
      out += css.slice(i, j);
      lastCh = q;
      i = j;
      continue;
    }

    // Пробелы и переносы строк
    if (c === ' ' || c === '\t' || c === '\r' || c === '\n' || c === '\f') {
      pendingSpace = true;
      i++;
      continue;
    }

    // Убираем лишние пробелы вокруг структурных разделителей, сохраняя пробелы внутри calc()/медиазапросов
    if (pendingSpace) {
      const keepMediaColonSpace = inAtRule && parenDepth > 0 && lastCh === ':';
      const noSpaceBefore = c === '{' || c === '}' || c === ';' || c === ',' || c === '>' || c === '~';
      const noSpaceAfter = lastCh === '' || lastCh === '{' || lastCh === '}' || lastCh === ';' || lastCh === ',' || (lastCh === ':' && !keepMediaColonSpace) || lastCh === '>' || lastCh === '~' || lastCh === '(';
      if (!noSpaceBefore && !noSpaceAfter) out += ' ';
      pendingSpace = false;
    }

    // Убираем последнюю `;` перед `}`
    if (c === '}' && out.endsWith(';')) out = out.slice(0, -1);

    if (c === '@') inAtRule = true;
    else if (c === '{' || c === ';') inAtRule = false;
    if (c === '(') parenDepth++;
    else if (c === ')' && parenDepth > 0) parenDepth--;

    out += c;
    lastCh = c;
    i++;
  }
  return out.trim();
}

export function minifySVG(svg) {
  return svg
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<\?xml[\s\S]*?\?>/gi, '')
    .replace(/>\s+</g, '><')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

export function minifyHTML(html) {
  return html
    .replace(/<!--[\s\S]*?-->/g, '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .join('\n');
}

export function optimizeWebDir(dir) {
  let before = 0;
  let after = 0;
  const walk = (d) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, ent.name);
      if (ent.isDirectory()) { walk(full); continue; }
      const ext = path.extname(ent.name).toLowerCase();
      // Уже сжатые vendor/*.min.js не трогаем
      if (ent.name.endsWith('.min.js') || ent.name.endsWith('.min.css')) continue;
      if (!['.js', '.css', '.json', '.svg', '.html'].includes(ext)) continue;
      const raw = fs.readFileSync(full, 'utf8');
      before += Buffer.byteLength(raw);
      let next = raw;
      try {
        if (ext === '.css') next = minifyCSS(raw);
        else if (ext === '.js') next = minifyJS(raw);
        else if (ext === '.json') next = JSON.stringify(JSON.parse(raw));
        else if (ext === '.svg') next = minifySVG(raw);
        else if (ext === '.html') next = minifyHTML(raw);
      } catch {
        next = raw; // В случае нестандартного файла оставляем исходник нетронутым
      }
      if (next.length < raw.length) fs.writeFileSync(full, next);
      after += Buffer.byteLength(next.length < raw.length ? next : raw);
    }
  };
  walk(dir);
  return { before, after, saved: before - after };
}
