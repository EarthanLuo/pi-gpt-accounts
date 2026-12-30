// Render actual Pi terminal cells; never write the viewport, scrollback, or debug text.
import { createRequire } from "node:module";
import { join } from "node:path";

const require = createRequire(new URL("./.tools/package.json", import.meta.url));
const bg = "#15171c", fg = "#d8dee9";
const ansi = ["#2e3436", "#cc0000", "#4e9a06", "#c4a000", "#3465a4", "#75507b", "#06989a", "#d3d7cf",
  "#555753", "#ef2929", "#8ae234", "#fce94f", "#729fcf", "#ad7fa8", "#34e2e2", "#eeeeec"];
const cube = [0, 95, 135, 175, 215, 255];
const border = /^─+$/u;

export function viewport(term) {
  const active = term.buffer.active;
  return Array.from({ length: term.rows }, (_, i) => active.getLine(active.viewportY + i));
}

function color(cell, side, fallback) {
  if (cell[`is${side}Default`]()) return fallback;
  const n = cell[`get${side}Color`]();
  if (cell[`is${side}RGB`]()) return `#${n.toString(16).padStart(6, "0")}`;
  if (n < 16) return ansi[n];
  if (n >= 232) return `rgb(${Array(3).fill(8 + 10 * (n - 232)).join(",")})`;
  const k = n - 16;
  return `rgb(${cube[Math.floor(k / 36)]},${cube[Math.floor(k / 6) % 6]},${cube[k % 6]})`;
}

let canvasModule;
function fonts(systemRoot) {
  if (!canvasModule) {
    // Avoid canvas's default enumeration of user-installed fonts. Load only Windows system fonts.
    process.env.DISABLE_SYSTEM_FONTS_LOAD = "1";
    const canvas = require("@napi-rs/canvas");
    const fontDir = join(systemRoot, "Fonts");
    for (const [family, files] of [["FixtureMono", ["consola.ttf", "cour.ttf"]],
      ["FixtureCjk", ["msyh.ttc", "simsun.ttc", "simhei.ttf"]]]) {
      if (!files.some(name => canvas.GlobalFonts.registerFromPath(join(fontDir, name), family))) {
        throw new Error("Capture requires Windows monospace and Simplified Chinese system fonts");
      }
    }
    canvasModule = canvas;
  }
  return canvasModule;
}

export function capture(term, title, allowed, systemRoot) {
  const rows = viewport(term);
  const text = rows.map(row => row?.translateToString(true).trim() ?? "");
  const anchor = text.findLastIndex(line => title.test(line));
  if (anchor < 0) throw new Error("No screenshot title");
  const widget = /^GPT 5h left 8%\s+·\s+week left 68%$/u.test(text[anchor]);
  const start = widget ? anchor : text.findLastIndex((line, i) => i < anchor && border.test(line));
  const end = widget ? anchor : text.findIndex((line, i) => i > anchor && border.test(line));
  if (start < 0 || end < 0 || end - start > 20) throw new Error("No bounded selector crop");
  if (!text.slice(start + 1, end).every(line => !line || allowed.some(pattern => pattern.test(line)))) {
    throw new Error("Screenshot crop does not match the UI allowlist");
  }
  // Validate cell text too, including any content not represented by trim(). Do not redact/paint over unsafe cells.
  for (let row = start; row <= end; row++) {
    let raw = "";
    for (let col = 0; col < term.cols; col++) raw += rows[row]?.getCell(col)?.getChars() || " ";
    const checked = raw.replace(/\bescape\/ctrl\+c\b/i, "escape ctrl+c");
    if (/[\\/@\x00-\x1f\x7f]|\b[a-z]:|fixture|dummy|workspace-|auth\.json/i.test(checked)) {
      throw new Error("Unsafe cell in screenshot crop");
    }
  }

  const { createCanvas } = fonts(systemRoot);
  const width = 10, height = 24, padding = 14, scale = 2;
  const canvas = createCanvas((term.cols * width + 2 * padding) * scale, ((end - start + 1) * height + 2 * padding) * scale);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.scale(scale, scale);
  for (let row = start; row <= end; row++) {
    for (let col = 0; col < term.cols; col++) {
      const cell = rows[row]?.getCell(col);
      if (!cell?.getWidth()) continue;
      let ink = color(cell, "Fg", fg), paper = color(cell, "Bg", bg);
      if (cell.isInverse()) [ink, paper] = [paper, ink];
      const x = padding + col * width, y = padding + (row - start) * height, span = cell.getWidth() * width;
      ctx.fillStyle = paper;
      ctx.fillRect(x, y, span, height);
      const chars = cell.getChars();
      if (cell.isInvisible() || !chars) continue;
      const family = /[\p{Script=Han}\u3000-\u303f\uff00-\uffef]/u.test(chars) ? "FixtureCjk" : "FixtureMono";
      ctx.save();
      ctx.beginPath();
      ctx.rect(x, y, span, height);
      ctx.clip();
      ctx.globalAlpha = cell.isDim() ? 0.6 : 1;
      ctx.fillStyle = ink;
      ctx.font = `${cell.isItalic() ? "italic " : ""}${cell.isBold() ? "bold " : ""}16px ${family}`;
      ctx.fillText(chars, x, y + 17, span);
      if (cell.isUnderline()) ctx.fillRect(x, y + 19, span, 1);
      if (cell.isStrikethrough()) ctx.fillRect(x, y + 11, span, 1);
      ctx.restore();
    }
  }
  return canvas.toBuffer("image/png");
}
