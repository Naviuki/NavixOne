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
  const parts = [];
  let i = 0;
  let prevSig = ';'; // последний значимый непробельный символ
  let prevWord = ''; // последнее ключевое слово / идентификатор
  let prevKind = 'start'; // 'start' | 'nl' | 'word' | 'num' | 'str' | 'tpl' | 'regex' | 'punct' | 'keep'
  let prevText = '';
  let pendingSpace = false;
  let pendingNl = false;
  const tplBraces = []; // стек вложенных ${...} внутри шаблонных строк

  const canStartRegex = () => {
    if (prevWord) return REGEX_PREV_KW.has(prevWord);
    return prevSig === '' || REGEX_PREV_CH.has(prevSig);
  };

  const needsSpace = (pk, pt, nk, nt) => {
    if (pk === 'start' || pk === 'nl') return false;
    if (pk === 'keep') return false;
    const pLast = pt[pt.length - 1] || '';
    const nFirst = nt[0] || '';
    if (isIdentChar(pLast) && isIdentChar(nFirst)) return true;
    // Избегаем слияния `1 .toString()` → `1.toString()`
    if (pk === 'num' && nFirst === '.' && !pt.includes('.') && !pt.includes('e') && !pt.includes('E') && !pt.includes('x') && !pt.includes('X')) return true;
    // Избегаем слияния операторов `+ +`, `- -`, `/ /`, `/ *`, `< !`, `- >`, `. .`
    if (pLast === '+' && nFirst === '+') return true;
    if (pLast === '-' && nFirst === '-') return true;
    if (pLast === '/' && (nFirst === '/' || nFirst === '*')) return true;
    if (pLast === '<' && nFirst === '!') return true;
    if (pLast === '-' && nFirst === '>') return true;
    if (pLast === '.' && nFirst === '.') return true;
    // Безопасный пробел после ключевого слова перед regex / генератором / private field
    if (pk === 'word' && (nk === 'regex' || nFirst === '/' || nFirst === '*' || nFirst === '#')) return true;
    // Избегаем `return\n` и подобных: перенос строки обрабатывается отдельно через pendingNl
    return false;
  };

  const emit = (kind, text) => {
    if (kind === 'nl') {
      if (prevKind !== 'start' && prevKind !== 'nl') pendingNl = true;
      pendingSpace = false;
      return;
    }
    if (pendingNl) {
      // Не вставляем лишние пустые строки; внутри шаблонных строк переносы сохраняются в самом токене
      parts.push('\n');
      pendingNl = false;
      pendingSpace = false;
    } else if (pendingSpace) {
      if (needsSpace(prevKind, prevText, kind, text)) parts.push(' ');
      pendingSpace = false;
    }
    parts.push(text);
    prevKind = kind;
    prevText = text;
  };

  while (i < n) {
    const c = src[i];
    const next = i + 1 < n ? src[i + 1] : '';

    // Перенос строки (сохраняем для 100% безопасности ASI)
    if (c === '\n' || c === '\r') {
      if (c === '\r' && next === '\n') i += 2;
      else i++;
      emit('nl', '\n');
      continue;
    }

    // Горизонтальные пробелы
    if (c === ' ' || c === '\t' || c === '\f' || c === '\v') {
      pendingSpace = true;
      i++;
      continue;
    }

    // Строковые литералы '...' и "..."
    if (c === '\'' || c === '"') {
      const q = c;
      let j = i + 1;
      while (j < n) {
        if (src[j] === '\\') { j += 2; continue; }
        if (src[j] === q) { j++; break; }
        j++;
      }
      emit('str', src.slice(i, j));
      prevSig = q;
      prevWord = '';
      i = j;
      continue;
    }

    // Шаблонная строка `...`
    if (c === '`') {
      let j = i + 1;
      let opensExpr = false;
      while (j < n) {
        if (src[j] === '\\') { j += 2; continue; }
        if (src[j] === '$' && src[j + 1] === '{') {
          j += 2;
          tplBraces.push(0);
          opensExpr = true;
          break;
        }
        if (src[j] === '`') {
          j++;
          break;
        }
        j++;
      }
      emit('tpl', src.slice(i, j));
      prevSig = opensExpr ? '{' : '`';
      prevWord = '';
      i = j;
      continue;
    }

    // Продолжение шаблонной строки после закрывающей `}` из `${...}`
    if (c === '}' && tplBraces.length > 0 && tplBraces[tplBraces.length - 1] === 0) {
      tplBraces.pop();
      let j = i + 1;
      let opensExpr = false;
      while (j < n) {
        if (src[j] === '\\') { j += 2; continue; }
        if (src[j] === '$' && src[j + 1] === '{') {
          j += 2;
          tplBraces.push(0);
          opensExpr = true;
          break;
        }
        if (src[j] === '`') {
          j++;
          break;
        }
        j++;
      }
      emit('tpl', src.slice(i, j));
      prevSig = opensExpr ? '{' : '`';
      prevWord = '';
      i = j;
      continue;
    }

    // Отслеживаем вложенные `{` / `}` внутри `${...}`
    if (c === '{' && tplBraces.length > 0) {
      tplBraces[tplBraces.length - 1]++;
      emit('punct', c);
      prevSig = '{';
      prevWord = '';
      i++;
      continue;
    }
    if (c === '}' && tplBraces.length > 0) {
      tplBraces[tplBraces.length - 1]--;
      emit('punct', c);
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
        if (src[i] === '\n' || src[i] === '\r') hasNewline = true;
        i++;
      }
      i += 2;
      if (keep) {
        emit('nl', '\n');
        emit('keep', src.slice(start, i));
        emit('nl', '\n');
      } else if (hasNewline) {
        emit('nl', '\n');
      } else {
        pendingSpace = true;
      }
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
      emit('regex', src.slice(i, j));
      prevSig = '/';
      prevWord = '';
      i = j;
      continue;
    }

    // Числовой литерал (включая 0x..., 1e-5, 1_000, 12n)
    if (c >= '0' && c <= '9') {
      let j = i + 1;
      while (j < n) {
        const ch = src[j];
        if ((ch >= '0' && ch <= '9') || (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_' || ch === '.') {
          j++;
          if ((ch === 'e' || ch === 'E') && (src[j] === '+' || src[j] === '-')) j++;
          continue;
        }
        break;
      }
      const num = src.slice(i, j);
      emit('num', num);
      prevSig = num[num.length - 1];
      prevWord = '';
      i = j;
      continue;
    }

    // Идентификатор / ключевое слово
    if (isIdentChar(c)) {
      let j = i + 1;
      while (j < n && isIdentChar(src[j])) j++;
      const word = src.slice(i, j);
      emit('word', word);
      prevWord = word;
      prevSig = word[word.length - 1];
      i = j;
      continue;
    }

    emit('punct', c);
    prevSig = c;
    prevWord = '';
    i++;
  }

  return parts.join('');
}

const ZERO_UNIT_RE = /(?<![\w.-])0(?:px|em|rem|pt|pc|in|cm|mm|vw|vh|vmin|vmax|ex|ch)(?![\w-])/gi;
const LEAD_ZERO_RE = /(?<![\w.])0(\.\d+)/g;
const HEX6_RE = /#([0-9a-fA-F])\1([0-9a-fA-F])\2([0-9a-fA-F])\3(?![0-9a-fA-F_-])/g;

function compressCssValue(seg) {
  return seg
    .replace(HEX6_RE, '#$1$2$3')
    .replace(LEAD_ZERO_RE, '$1')
    .replace(ZERO_UNIT_RE, '0');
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

  // Безопасная постобработка значений: сокращение #aabbcc -> #abc, 0.5 -> .5 и 0px -> 0 вне скобок calc()/custom props
  let res = '';
  let idx = 0;
  let pd = 0;
  let inCustomProp = false;
  let bufStart = 0;
  const flush = (end, compress) => {
    if (end <= bufStart) return;
    const chunk = out.slice(bufStart, end);
    res += compress ? compressCssValue(chunk) : chunk;
    bufStart = end;
  };
  while (idx < out.length) {
    const ch = out[idx];
    if (ch === '\'' || ch === '"') {
      flush(idx, pd === 0 && !inCustomProp);
      let j = idx + 1;
      while (j < out.length) {
        if (out[j] === '\\') { j += 2; continue; }
        if (out[j] === ch) { j++; break; }
        j++;
      }
      res += out.slice(idx, j);
      idx = j;
      bufStart = j;
      continue;
    }
    if (ch === '-' && out[idx + 1] === '-' && (idx === 0 || out[idx - 1] === '{' || out[idx - 1] === ';' || out[idx - 1] === ' ')) {
      flush(idx, pd === 0 && !inCustomProp);
      inCustomProp = true;
    } else if ((ch === ';' || ch === '}') && inCustomProp) {
      flush(idx, false);
      inCustomProp = false;
    } else if (ch === '(') {
      flush(idx, pd === 0 && !inCustomProp);
      pd++;
    } else if (ch === ')' && pd > 0) {
      flush(idx, false);
      pd--;
    }
    idx++;
  }
  flush(out.length, pd === 0 && !inCustomProp);
  return res.trim();
}

export function minifySVG(svg) {
  return svg
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<\?xml[\s\S]*?\?>/gi, '')
    .replace(/>\s+</g, '><')
    .replace(/\s+\/>/g, '/>')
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
