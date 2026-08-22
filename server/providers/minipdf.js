/**
 * minipdf.js — a very small, dependency-free PDF writer.
 *
 * WHY THIS EXISTS
 * ---------------
 * In fixture mode nothing is allowed to be a stub. When the Foxit or Doctavian
 * fixture transport answers a "generate this document" call, it has to hand
 * back bytes that are a *real* PDF: something the browser will render, the
 * Nutrient stage will accept as input, and the reviewer will actually read
 * before approving. A base64 blob of the string "PDF goes here" would make the
 * whole demo a lie at exactly the point the product is making its argument.
 *
 * So this module writes genuine PDF 1.4: catalog, page tree, content streams,
 * Type1 base-14 fonts, a correct xref table and trailer. No compression, no
 * embedded fonts, no images — just enough to typeset a contract in Helvetica.
 *
 * It is used ONLY by fixture transports and by the local composition step. In
 * live mode the vendor returns the real document and this file is never
 * touched. That asymmetry is deliberate and is noted at each call site.
 *
 * Everything here is plain ASCII/Latin-1. `sanitise()` folds the handful of
 * non-Latin-1 characters that show up in contract text (typographic quotes, en
 * dashes, the euro sign) onto glyphs the base-14 encoding actually has, rather
 * than emitting bytes that render as garbage.
 */

/* ========================================================================== *
 * Page geometry — A4 at 72dpi, with margins that leave a readable measure
 * ========================================================================== */

export const PAGE = {
  width: 595.28,
  height: 841.89,
  marginX: 64,
  marginTop: 72,
  marginBottom: 64,
};

/** Font ids as they appear in the page resource dictionary. */
const FONT_REGULAR = 'F1';
const FONT_BOLD = 'F2';
const FONT_ITALIC = 'F3';

/**
 * Per-character widths for Helvetica, in 1/1000 em.
 *
 * Only the printable ASCII range is tabulated; anything outside it falls back
 * to `DEFAULT_WIDTH`. These are the real Adobe base-14 metrics, so wrapping
 * lines up with what a viewer actually renders instead of drifting a word per
 * paragraph the way a flat "every glyph is 0.5em" guess does.
 */
const HELVETICA_WIDTHS = {
  ' ': 278, '!': 278, '"': 355, '#': 556, $: 556, '%': 889, '&': 667, "'": 191,
  '(': 333, ')': 333, '*': 389, '+': 584, ',': 278, '-': 333, '.': 278, '/': 278,
  0: 556, 1: 556, 2: 556, 3: 556, 4: 556, 5: 556, 6: 556, 7: 556, 8: 556, 9: 556,
  ':': 278, ';': 278, '<': 584, '=': 584, '>': 584, '?': 556, '@': 1015,
  A: 667, B: 667, C: 722, D: 722, E: 667, F: 611, G: 778, H: 722, I: 278, J: 500,
  K: 667, L: 556, M: 833, N: 722, O: 778, P: 667, Q: 778, R: 722, S: 667, T: 611,
  U: 722, V: 667, W: 944, X: 667, Y: 667, Z: 611,
  '[': 278, '\\': 278, ']': 278, '^': 469, _: 556, '`': 333,
  a: 556, b: 556, c: 500, d: 556, e: 556, f: 278, g: 556, h: 556, i: 222, j: 222,
  k: 500, l: 222, m: 833, n: 556, o: 556, p: 556, q: 556, r: 333, s: 500, t: 278,
  u: 556, v: 500, w: 722, x: 500, y: 500, z: 500,
  '{': 334, '|': 260, '}': 334, '~': 584,
};

/** Helvetica-Bold runs a little wider; scaling the regular table is close enough. */
const BOLD_SCALE = 1.06;
const DEFAULT_WIDTH = 556;

/**
 * Width of a string in points at a given size.
 * @param {string} text
 * @param {number} size
 * @param {boolean} bold
 * @returns {number}
 */
export function measure(text, size, bold = false) {
  let mille = 0;
  for (const ch of text) mille += HELVETICA_WIDTHS[ch] ?? DEFAULT_WIDTH;
  return (mille / 1000) * size * (bold ? BOLD_SCALE : 1);
}

/**
 * Fold text onto the Latin-1 glyph repertoire the base-14 fonts actually carry.
 * Contract text arrives from an LLM full of smart quotes and en dashes; without
 * this they emit as multi-byte UTF-8 and render as mojibake.
 */
export function sanitise(text) {
  return String(text ?? '')
    .replace(/[‘’‚′]/g, "'")
    .replace(/[“”„″]/g, '"')
    .replace(/[–—−]/g, '-')
    .replace(/…/g, '...')
    .replace(/ /g, ' ')
    .replace(/[•●]/g, '•')
    .replace(/\t/g, '    ')
    // Anything still outside Latin-1 becomes a question mark rather than
    // corrupting the stream. Rare in practice, but never silently wrong.
    .replace(/[^\x00-\xFF]/g, '?');
}

/** Escape the three characters that are special inside a PDF literal string. */
function escapeString(text) {
  return text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

/**
 * Greedy word wrap to a maximum width in points.
 * Words longer than the measure (a long URL, a hash) are hard-split rather than
 * allowed to run off the page edge.
 *
 * @param {string} text
 * @param {number} maxWidth
 * @param {number} size
 * @param {boolean} bold
 * @returns {string[]}
 */
export function wrap(text, maxWidth, size, bold = false) {
  const clean = sanitise(text);
  if (!clean) return [''];

  const out = [];
  for (const paragraph of clean.split('\n')) {
    if (!paragraph.trim()) {
      out.push('');
      continue;
    }
    let line = '';
    for (const word of paragraph.split(/\s+/)) {
      const candidate = line ? `${line} ${word}` : word;
      if (measure(candidate, size, bold) <= maxWidth) {
        line = candidate;
        continue;
      }
      if (line) out.push(line);

      if (measure(word, size, bold) <= maxWidth) {
        line = word;
        continue;
      }
      // Hard-split an oversized token.
      let chunk = '';
      for (const ch of word) {
        if (measure(chunk + ch, size, bold) > maxWidth && chunk) {
          out.push(chunk);
          chunk = ch;
        } else {
          chunk += ch;
        }
      }
      line = chunk;
    }
    if (line) out.push(line);
  }
  return out.length ? out : [''];
}

/* ========================================================================== *
 * Block model
 * ========================================================================== */

/**
 * A document is an array of blocks. Each block knows how to lay itself out and
 * how tall it is, which is all the paginator needs.
 *
 * Block kinds:
 *   {kind:'title',    text}
 *   {kind:'heading',  text}
 *   {kind:'para',     text}
 *   {kind:'bullet',   text}
 *   {kind:'kv',       label, value}      two-column field row
 *   {kind:'spacer',   height}
 *   {kind:'rule'}                        horizontal hairline
 *   {kind:'signature', label, name}      a signature block with a ruled line
 *   {kind:'redaction', text}             black-box redacted run (see nutrient.js)
 */

const STYLE = {
  title: { size: 18, leading: 24, bold: true, spaceAfter: 14 },
  heading: { size: 11.5, leading: 16, bold: true, spaceAfter: 6, spaceBefore: 12 },
  para: { size: 10, leading: 14.5, bold: false, spaceAfter: 9 },
  bullet: { size: 10, leading: 14.5, bold: false, spaceAfter: 5 },
  kv: { size: 10, leading: 14.5, bold: false, spaceAfter: 3 },
  signature: { size: 10, leading: 14.5, bold: false, spaceAfter: 10 },
  redaction: { size: 10, leading: 14.5, bold: false, spaceAfter: 9 },
};

const CONTENT_WIDTH = PAGE.width - PAGE.marginX * 2;
const BULLET_INDENT = 16;
const KV_LABEL_WIDTH = 150;

/** Lay a block out into positioned runs, and report the height it consumed. */
function layoutBlock(block) {
  const style = STYLE[block.kind] ?? STYLE.para;

  switch (block.kind) {
    case 'spacer':
      return { height: Number(block.height) || 12, runs: [] };

    case 'rule':
      return { height: 10, runs: [{ type: 'rule' }] };

    case 'title':
    case 'heading':
    case 'para': {
      const lines = wrap(block.text, CONTENT_WIDTH, style.size, style.bold);
      const runs = lines.map((text, i) => ({
        type: 'text',
        text,
        dx: 0,
        dy: (style.spaceBefore ?? 0) + i * style.leading,
        size: style.size,
        bold: style.bold,
      }));
      return {
        height: (style.spaceBefore ?? 0) + lines.length * style.leading + style.spaceAfter,
        runs,
      };
    }

    case 'bullet': {
      const lines = wrap(block.text, CONTENT_WIDTH - BULLET_INDENT, style.size, false);
      const runs = [{ type: 'text', text: '•', dx: 2, dy: 0, size: style.size, bold: false }];
      lines.forEach((text, i) => {
        runs.push({ type: 'text', text, dx: BULLET_INDENT, dy: i * style.leading, size: style.size, bold: false });
      });
      return { height: lines.length * style.leading + style.spaceAfter, runs };
    }

    case 'kv': {
      const labelLines = wrap(`${block.label}`, KV_LABEL_WIDTH - 8, style.size, true);
      const valueLines = wrap(`${block.value ?? ''}`, CONTENT_WIDTH - KV_LABEL_WIDTH, style.size, false);
      const runs = [];
      labelLines.forEach((text, i) => {
        runs.push({ type: 'text', text, dx: 0, dy: i * style.leading, size: style.size, bold: true });
      });
      valueLines.forEach((text, i) => {
        runs.push({ type: 'text', text, dx: KV_LABEL_WIDTH, dy: i * style.leading, size: style.size, bold: false });
      });
      const rows = Math.max(labelLines.length, valueLines.length);
      return { height: rows * style.leading + style.spaceAfter, runs };
    }

    case 'redaction': {
      // A redacted run is drawn as a filled black rectangle sized to the text it
      // replaces, with no text object behind it — the characters are genuinely
      // absent from the content stream, not merely covered. That distinction is
      // the entire difference between a redaction and a black highlighter, and
      // it is the property `providers/nutrient.js` is asked to guarantee.
      const lines = wrap(block.text, CONTENT_WIDTH, style.size, false);
      const runs = lines.map((text, i) => ({
        type: 'blackbox',
        width: Math.min(measure(text, style.size, false) + 4, CONTENT_WIDTH),
        height: style.size + 3,
        dx: 0,
        dy: i * style.leading,
      }));
      return { height: lines.length * style.leading + style.spaceAfter, runs };
    }

    case 'signature': {
      const runs = [
        { type: 'sigline', dx: 0, dy: 0, width: 240 },
        { type: 'text', text: sanitise(block.name ?? ''), dx: 0, dy: 14, size: 10, bold: true },
        { type: 'text', text: sanitise(block.label ?? ''), dx: 0, dy: 27, size: 8.5, bold: false },
      ];
      return { height: 44 + style.spaceAfter, runs };
    }

    default: {
      const lines = wrap(block.text ?? '', CONTENT_WIDTH, STYLE.para.size, false);
      const runs = lines.map((text, i) => ({
        type: 'text', text, dx: 0, dy: i * STYLE.para.leading, size: STYLE.para.size, bold: false,
      }));
      return { height: lines.length * STYLE.para.leading + STYLE.para.spaceAfter, runs };
    }
  }
}

/* ========================================================================== *
 * Paginator + serialiser
 * ========================================================================== */

/**
 * Render a block list to PDF bytes.
 *
 * @param {object}   doc
 * @param {Array}    doc.blocks     block list, see the block model above
 * @param {string}   [doc.footer]   footer line repeated on every page
 * @param {string}   [doc.watermark] diagonal watermark text (see nutrient.js —
 *                                   the free DWS tier stamps one of these, and
 *                                   fixture mode reproduces it honestly rather
 *                                   than pretending the free tier is clean)
 * @returns {Buffer}
 */
export function renderPdf(doc = {}) {
  const blocks = Array.isArray(doc.blocks) ? doc.blocks : [];
  const usableHeight = PAGE.height - PAGE.marginTop - PAGE.marginBottom;

  // --- paginate ------------------------------------------------------------
  const pages = [];
  let current = [];
  let y = 0;

  for (const block of blocks) {
    const laid = layoutBlock(block);
    if (y + laid.height > usableHeight && current.length) {
      pages.push(current);
      current = [];
      y = 0;
    }
    current.push({ ...laid, top: y });
    y += laid.height;
  }
  if (current.length || !pages.length) pages.push(current);

  // --- content streams -----------------------------------------------------
  const streams = pages.map((page, index) => {
    const ops = [];

    if (doc.watermark) ops.push(watermarkOps(sanitise(doc.watermark)));

    for (const block of page) {
      for (const run of block.runs) {
        const originY = PAGE.height - PAGE.marginTop - block.top - (run.dy ?? 0);
        const originX = PAGE.marginX + (run.dx ?? 0);

        if (run.type === 'text') {
          if (!run.text) continue;
          const font = run.bold ? FONT_BOLD : FONT_REGULAR;
          ops.push(
            'BT',
            `/${font} ${fmt(run.size)} Tf`,
            `1 0 0 1 ${fmt(originX)} ${fmt(originY - run.size)} Tm`,
            `(${escapeString(run.text)}) Tj`,
            'ET',
          );
        } else if (run.type === 'rule') {
          ops.push(
            '0.75 w', '0.72 0.74 0.78 RG',
            `${fmt(PAGE.marginX)} ${fmt(originY - 4)} m`,
            `${fmt(PAGE.width - PAGE.marginX)} ${fmt(originY - 4)} l`,
            'S', '0 0 0 RG',
          );
        } else if (run.type === 'sigline') {
          ops.push(
            '0.9 w', '0.15 0.16 0.20 RG',
            `${fmt(originX)} ${fmt(originY - 4)} m`,
            `${fmt(originX + run.width)} ${fmt(originY - 4)} l`,
            'S', '0 0 0 RG',
          );
        } else if (run.type === 'blackbox') {
          ops.push(
            '0 0 0 rg',
            `${fmt(originX)} ${fmt(originY - run.height + 2)} ${fmt(run.width)} ${fmt(run.height)} re`,
            'f', '0 0 0 rg',
          );
        }
      }
    }

    // Footer: source line on the left, page count on the right.
    const footerY = PAGE.marginBottom - 26;
    if (doc.footer) {
      ops.push(
        'BT', `/${FONT_REGULAR} 7.5 Tf`, '0.42 0.45 0.50 rg',
        `1 0 0 1 ${fmt(PAGE.marginX)} ${fmt(footerY)} Tm`,
        `(${escapeString(sanitise(doc.footer))}) Tj`, 'ET', '0 0 0 rg',
      );
    }
    const pageLabel = `Page ${index + 1} of ${pages.length}`;
    ops.push(
      'BT', `/${FONT_REGULAR} 7.5 Tf`, '0.42 0.45 0.50 rg',
      `1 0 0 1 ${fmt(PAGE.width - PAGE.marginX - measure(pageLabel, 7.5))} ${fmt(footerY)} Tm`,
      `(${escapeString(pageLabel)}) Tj`, 'ET', '0 0 0 rg',
    );

    return ops.join('\n');
  });

  return serialise(streams, doc);
}

/** Diagonal watermark drawn under the content, at 12% grey. */
function watermarkOps(text) {
  const size = 46;
  const width = measure(text, size, true);
  const cx = PAGE.width / 2;
  const cy = PAGE.height / 2;
  // 30-degree rotation matrix, translated so the string centres on the page.
  const cos = Math.cos(Math.PI / 6);
  const sin = Math.sin(Math.PI / 6);
  const tx = cx - (width / 2) * cos;
  const ty = cy - (width / 2) * sin;
  return [
    'q', '0.88 0.88 0.90 rg', 'BT', `/${FONT_BOLD} ${fmt(size)} Tf`,
    `${fmt(cos)} ${fmt(sin)} ${fmt(-sin)} ${fmt(cos)} ${fmt(tx)} ${fmt(ty)} Tm`,
    `(${escapeString(text)}) Tj`, 'ET', 'Q', '0 0 0 rg',
  ].join('\n');
}

/** Trim float noise out of the content stream — smaller files, readable diffs. */
function fmt(n) {
  const r = Math.round(Number(n) * 100) / 100;
  return Number.isFinite(r) ? String(r) : '0';
}

/**
 * Assemble the object graph, xref table and trailer.
 *
 * Object numbering:
 *   1                catalog
 *   2                page tree
 *   3 .. 2+2P        page objects and their content streams, interleaved
 *   3+2P             Helvetica
 *   4+2P             Helvetica-Bold
 *   5+2P             Helvetica-Oblique
 *   6+2P             document information dictionary
 */
function serialise(streams, doc) {
  const pageCount = streams.length;
  const fontRegular = 3 + pageCount * 2;
  const fontBold = fontRegular + 1;
  const fontItalic = fontRegular + 2;
  const infoObj = fontRegular + 3;

  const objects = new Map();

  objects.set(1, `<< /Type /Catalog /Pages 2 0 R >>`);

  const kids = [];
  for (let i = 0; i < pageCount; i += 1) kids.push(`${3 + i * 2} 0 R`);
  objects.set(2, `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${pageCount} >>`);

  streams.forEach((stream, i) => {
    const pageObj = 3 + i * 2;
    const contentObj = pageObj + 1;
    objects.set(
      pageObj,
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${fmt(PAGE.width)} ${fmt(PAGE.height)}] `
      + `/Resources << /Font << /${FONT_REGULAR} ${fontRegular} 0 R /${FONT_BOLD} ${fontBold} 0 R `
      + `/${FONT_ITALIC} ${fontItalic} 0 R >> >> /Contents ${contentObj} 0 R >>`,
    );
    const bytes = Buffer.byteLength(stream, 'latin1');
    objects.set(contentObj, `<< /Length ${bytes} >>\nstream\n${stream}\nendstream`);
  });

  objects.set(fontRegular, `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>`);
  objects.set(fontBold, `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>`);
  objects.set(fontItalic, `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Oblique /Encoding /WinAnsiEncoding >>`);

  const now = pdfDate(doc.createdAt ? new Date(doc.createdAt) : new Date());
  objects.set(
    infoObj,
    `<< /Title (${escapeString(sanitise(doc.title ?? 'Document'))}) `
    + `/Author (${escapeString(sanitise(doc.author ?? 'Handoff'))}) `
    + `/Subject (${escapeString(sanitise(doc.subject ?? 'Generated by Handoff'))}) `
    + `/Producer (Handoff minipdf) /CreationDate (${now}) /ModDate (${now}) >>`,
  );

  const parts = [];
  let offset = 0;
  const push = (text) => {
    const buf = Buffer.from(text, 'latin1');
    parts.push(buf);
    offset += buf.length;
  };

  push('%PDF-1.4\n');
  // A binary comment line marks the file as binary for transfer-mode heuristics.
  push('%\xE2\xE3\xCF\xD3\n');

  const xref = new Map();
  const maxObj = infoObj;
  for (let id = 1; id <= maxObj; id += 1) {
    const body = objects.get(id);
    if (!body) continue;
    xref.set(id, offset);
    push(`${id} 0 obj\n${body}\nendobj\n`);
  }

  const xrefOffset = offset;
  const rows = [`xref\n0 ${maxObj + 1}\n`, '0000000000 65535 f \n'];
  for (let id = 1; id <= maxObj; id += 1) {
    const at = xref.get(id);
    rows.push(at == null ? '0000000000 65535 f \n' : `${String(at).padStart(10, '0')} 00000 n \n`);
  }
  push(rows.join(''));
  push(`trailer\n<< /Size ${maxObj + 1} /Root 1 0 R /Info ${infoObj} 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`);

  return Buffer.concat(parts);
}

/** PDF date literal: D:YYYYMMDDHHmmSS+HH'mm'. */
function pdfDate(date) {
  const p = (n, w = 2) => String(Math.abs(n)).padStart(w, '0');
  const tz = -date.getTimezoneOffset();
  const sign = tz >= 0 ? '+' : '-';
  return (
    `D:${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}`
    + `${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`
    + `${sign}${p(Math.floor(Math.abs(tz) / 60))}'${p(Math.abs(tz) % 60)}'`
  );
}

/* ========================================================================== *
 * Convenience: turn a Handoff draft into blocks
 * ========================================================================== */

/**
 * Map a structured draft (the shape the agent produces and the store holds)
 * onto the block model. Kept here so every generation path — Foxit fixture,
 * Doctavian fixture, local composition — produces an identical-looking
 * document, and the only thing that varies between providers is who rendered
 * it.
 *
 * @param {object} draft
 * @param {string} draft.title
 * @param {Array<{label:string,value:string}>} [draft.fields]
 * @param {Array<{heading:string,body:string,redacted?:boolean}>} [draft.clauses]
 * @param {Array<{label:string,name:string}>} [draft.signatures]
 * @param {string} [draft.preamble]
 * @returns {Array}
 */
export function draftToBlocks(draft = {}) {
  const blocks = [];
  blocks.push({ kind: 'title', text: draft.title ?? 'Agreement' });
  blocks.push({ kind: 'rule' });

  if (draft.preamble) blocks.push({ kind: 'para', text: draft.preamble });

  if (Array.isArray(draft.fields) && draft.fields.length) {
    blocks.push({ kind: 'heading', text: 'Particulars' });
    for (const field of draft.fields) {
      blocks.push({ kind: 'kv', label: field.label, value: field.value });
    }
    blocks.push({ kind: 'spacer', height: 6 });
  }

  for (const clause of draft.clauses ?? []) {
    if (clause.heading) blocks.push({ kind: 'heading', text: clause.heading });
    if (clause.body) {
      blocks.push({ kind: clause.redacted ? 'redaction' : 'para', text: clause.body });
    }
    for (const bullet of clause.bullets ?? []) {
      blocks.push({ kind: 'bullet', text: bullet });
    }
  }

  if (Array.isArray(draft.signatures) && draft.signatures.length) {
    blocks.push({ kind: 'spacer', height: 18 });
    blocks.push({ kind: 'heading', text: 'Signatures' });
    for (const sig of draft.signatures) {
      blocks.push({ kind: 'signature', label: sig.label, name: sig.name });
    }
  }

  return blocks;
}

export default { renderPdf, draftToBlocks, wrap, measure, sanitise, PAGE };
