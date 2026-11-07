/* =========================================================
   Schedule Parser backend: local OCR, no AI APIs, no keys
   Express + CORS + Multer + Tesseract.js

   POST /api/parse-schedule        (multipart/form-data, file field: "image")
     optional form field  today=YYYY-MM-DD  (used to infer missing years)
     optional query       ?debug=1  -> { mode, text, events } instead of a plain array

   Responds with a JSON ARRAY ready for FullCalendar:
     [{ title, start, end, allDay, backgroundColor, borderColor, textColor,
        extendedProps: { category } }]

   Two layouts are understood:
     GRID  week header ("11/02/2026 - 11/08/2026") + day columns ("Tue 3"),
           shifts placed under columns. Uses OCR word positions to match
           each shift to its column.
     LIST  date headers ("Thursday, November 5") or "Due Nov 5 at 11:59pm" lines.

   Requires "type": "module" in package.json.
   ========================================================= */

import express from 'express';
import cors from 'cors';
import multer from 'multer';
import { createWorker } from 'tesseract.js';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

console.log('Starting schedule server...');
const PORT = process.env.PORT || 3000;
const MAX_FILE_MB = 10;


/* ===================== PARSER START ===================== */

const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const MONTH_RE = '(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)';
const DOW_RE = '(Sun(?:day)?|Mon(?:day)?|Tue(?:s(?:day)?)?|Wed(?:nesday)?|Thu(?:r(?:s(?:day)?)?)?|Fri(?:day)?|Sat(?:urday)?)';
const DOW_NAMES = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

const pad = (n) => String(n).padStart(2, '0');
const fmtDate = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const fmtDateTime = (d, min) => `${fmtDate(d)}T${pad(Math.floor(min / 60))}:${pad(min % 60)}:00`;
const addDays = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
const dowIndex = (s) => DOW_NAMES.indexOf(s.slice(0, 3).toLowerCase());

/* ---------- OCR text cleanup ---------- */
function normalizeOcr(s) {
  return s
    .replace(/[\u2010-\u2015\u2212]/g, '-')         // fancy dashes -> "-"
    .replace(/[|¦]/g, ' ')                           // stray table borders
    .replace(/\b([ap])\.m\.?/gi, '$1m')              // a.m. -> am
    .replace(/(\d)\s*:\s*(\d{2})/g, '$1:$2')         // "7 : 00" -> "7:00"
    .replace(/\s+/g, ' ')
    .trim();
}

// Icons and bullets in front of a line get read as symbols or lone letters: "© Problem Set 11", "e Problem Set 11"
function stripLeadIcons(text) {
  return text.replace(/^(?:[^A-Za-z0-9(\[]+\s*)+/, '').replace(/^[eEoO0]\s+(?=[A-Z])/, '').trim();
}
function dropLeadIcons(words) {
  const w = words.slice();
  while (w.length > 1 && /^[^A-Za-z0-9(\[]+$/.test(w[0].text)) w.shift();
  if (w.length > 1 && /^[eEoO0]$/.test(w[0].text) && /^[A-Z]/.test(w[1].text)) w.shift();
  return w;
}

/* ---------- Dates ---------- */
const DATE_PATTERNS = [
  { re: () => /\b(\d{4})-(\d{1,2})-(\d{1,2})\b/g, read: (m) => ({ year: +m[1], month: +m[2], day: +m[3] }) },
  { re: () => /\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/g,
    read: (m) => ({ year: m[3] ? (+m[3] < 100 ? 2000 + +m[3] : +m[3]) : null, month: +m[1], day: +m[2] }) },
  { re: () => new RegExp(`\\b${MONTH_RE}\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(\\d{4}))?\\b`, 'gi'),
    read: (m) => ({ year: m[3] ? +m[3] : null, month: MONTHS[m[1].slice(0, 3).toLowerCase()], day: +m[2] }) },
  { re: () => new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+${MONTH_RE}\\.?(?:,?\\s+(\\d{4}))?\\b`, 'gi'),
    read: (m) => ({ year: m[3] ? +m[3] : null, month: MONTHS[m[2].slice(0, 3).toLowerCase()], day: +m[1] }) },
];

function isRealDate(y, m, d) {
  const dt = new Date(y, m - 1, d);
  return dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === d;
}

// All valid, non-overlapping dates in `text`, left to right. year may be null.
function allDates(text) {
  const found = [];
  for (const { re, read } of DATE_PATTERNS) {
    for (const m of text.matchAll(re())) {
      const d = read(m);
      if (d.month < 1 || d.month > 12 || !isRealDate(d.year ?? 2024, d.month, d.day)) continue;
      found.push({ index: m.index, length: m[0].length, ...d });
    }
  }
  found.sort((a, b) => a.index - b.index || b.length - a.length);
  const kept = [];
  for (const f of found) {
    const last = kept[kept.length - 1];
    if (!last || f.index >= last.index + last.length) kept.push(f);
  }
  return kept;
}

// No year on screen: pick the year that puts the date closest to "today" (not far in the past)
function inferYear(month, day, today) {
  let y = today.getFullYear();
  if (new Date(y, month - 1, day) < addDays(today, -180)) y += 1;
  return y;
}

function resolveDate(d, ctx) {
  const year = d.year ?? ctx.weekYear ?? inferYear(d.month, d.day, ctx.today);
  return isRealDate(year, d.month, d.day) ? new Date(year, d.month - 1, d.day) : null;
}

// Replace matched spans with a marker so their digits can't be mistaken for times
function maskSpans(text, spans) {
  let out = text;
  for (const s of spans) out = out.slice(0, s.index) + '\u0001'.repeat(s.length) + out.slice(s.index + s.length);
  return out;
}

/* ---------- Times ---------- */
const RANGE_RE = () => /(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\s*(?:-|to)\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/gi;
const SINGLE_RE = () => /\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b|\b(\d{1,2}):(\d{2})\b/gi;

function toMinutes(h, min, mer) {
  h = +h; min = min ? +min : 0;
  if (mer) {
    if (h < 1 || h > 12) return null;
    h = (h % 12) + (mer.toLowerCase() === 'pm' ? 12 : 0);
  }
  return h > 23 || min > 59 ? null : h * 60 + min;
}

// Every time range ("07:00 am - 10:00 am", "9-5pm", "22:00-06:00") in `text`
function findRanges(text) {
  const out = [];
  for (const m of text.matchAll(RANGE_RE())) {
    const [, h1, mi1, mer1, h2, mi2, mer2] = m;
    if (!(mi1 || mi2 || mer1 || mer2)) continue; // plain "3-4" is not a time
    let startMin = toMinutes(h1, mi1, mer1 || mer2);
    const endMin = toMinutes(h2, mi2, mer2 || mer1);
    if (startMin === null || endMin === null) continue;
    if (!mer1 && mer2 && startMin >= endMin) startMin = toMinutes(h1, mi1, 'am'); // "9-5pm"
    out.push({ index: m.index, length: m[0].length, startMin, endMin });
  }
  return out;
}

function findSingle(text) {
  for (const m of text.matchAll(SINGLE_RE())) {
    const startMin = m[1] ? toMinutes(m[1], m[2], m[3]) : toMinutes(m[4], m[5], null);
    if (startMin !== null) return { index: m.index, length: m[0].length, startMin, endMin: null };
  }
  return null;
}

/* ---------- Titles and categories ---------- */
function cleanTitle(s) {
  return s
    .replace(/\u0001/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s:,\-–—|@•*.()\[\]]+/, '')
    .replace(/(?:[\s:,\-–—|@(]+|\b(?:due|on|by|at|from|for)\b\s*)+$/i, '')
    .trim();
}

/* ---------- Categories ---------- */
// Defaults used when the page does not send its own list. The page sends the user's
// categories (names, colors, keywords) with every upload, so custom ones work too.
const DEFAULT_CATEGORIES = [
  { name: 'Work', color: '#2f6b4f', keywords: ['shift', 'coverage', 'training', 'on call', 'on-call', 'opening', 'closing', 'stocking', 'register', 'meeting', 'standup'] },
  { name: 'School', color: '#3f7cac', keywords: ['lecture', 'class', 'exam', 'midterm', 'final', 'seminar', 'section', 'office hours', 'tutorial', 'discussion', 'recitation'] },
  { name: 'Homework', color: '#c2553f', keywords: ['assignment', 'homework', 'hw', 'problem set', 'pset', 'essay', 'paper', 'project', 'reading', 'lab report', 'worksheet', 'submission', 'submit', 'quiz', 'due'] },
  { name: 'Personal', color: '#b8923a', keywords: ['dentist', 'doctor', 'appointment', 'birthday', 'dinner', 'lunch', 'gym', 'party', 'haircut', 'flight', 'vet', 'trip'] },
];

// Validate whatever the client sent (never trust it blindly)
function normalizeCategories(raw) {
  if (!Array.isArray(raw)) return DEFAULT_CATEGORIES;
  const seen = new Set();
  const out = [];
  for (const c of raw.slice(0, 50)) {
    const name = String(c?.name ?? '').trim().slice(0, 40);
    if (!name || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    out.push({
      name,
      color: /^#[0-9a-f]{6}$/i.test(c?.color) ? c.color : '#64748b',
      keywords: (Array.isArray(c?.keywords) ? c.keywords : []).slice(0, 100)
        .map((k) => String(k).trim().toLowerCase().slice(0, 50)).filter(Boolean),
    });
  }
  return out.length ? out : DEFAULT_CATEGORIES;
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Score each category by how many of its keywords appear (whole words, plurals allowed).
// Highest score wins; ties go to the category listed first. No match -> a sensible default.
function categorize(text, mode, cats) {
  const t = text.toLowerCase();
  let best = null, bestScore = 0;
  for (const c of cats) {
    let score = 0;
    for (const k of c.keywords) {
      if (new RegExp(`(?:^|[^a-z0-9])${escapeRe(k)}(?:s|es)?(?![a-z0-9])`).test(t)) score++;
    }
    if (score > bestScore) { best = c; bestScore = score; }
  }
  if (best) return { category: best.name, confident: true };

  const prefer = mode === 'grid' ? 'work' : mode === 'list' ? 'homework' : 'personal';
  const fallback = cats.find((c) => c.name.toLowerCase() === prefer) || cats[0];
  return { category: fallback.name, confident: false };
}

// matchText = the wording keywords are matched against (title plus "Due ..." text etc.)
function makeEvent({ title, date, startMin, endMin, mode, ctx, matchText, force }) {
  const forced = force && ctx.categories.find((c) => c.name.toLowerCase() === force.toLowerCase());
  const { category, confident } = forced ? { category: forced.name, confident: true } : categorize(matchText || title, mode, ctx.categories);
  const color = ctx.categories.find((c) => c.name === category)?.color || '#64748b';
  let start, end = null;
  if (startMin == null) {
    start = fmtDate(date);
  } else {
    start = fmtDateTime(date, startMin);
    if (endMin != null) {
      end = endMin <= startMin ? fmtDateTime(addDays(date, 1), endMin) : fmtDateTime(date, endMin);
    }
  }
  return {
    title: title || 'Untitled event', start, end, allDay: startMin == null,
    backgroundColor: color, borderColor: color, textColor: '#ffffff',
    extendedProps: { category, confident, kind: startMin == null ? 'assignment' : 'event' },
  };
}

/* ---------- Line objects (words with positions, or plain text) ---------- */
// Build { text, offsets, words, y0, y1 } so regex matches can be traced back to word positions
function buildLine(words) {
  let text = '';
  const offsets = words.map((w) => {
    const start = text.length;
    text += (text ? ' ' : '') + w.text;
    return { start: text.length - w.text.length, end: text.length };
  });
  return {
    text, offsets, words,
    y0: Math.min(...words.map((w) => w.y0)), y1: Math.max(...words.map((w) => w.y1)),
  };
}

function linesFromText(raw) {
  return String(raw).split(/\r?\n/).map((l) => stripLeadIcons(normalizeOcr(l))).filter(Boolean)
    .map((text) => ({ text, offsets: [], words: [], y0: 0, y1: 0 }));
}

// Words that overlap the character span [from, to) of a line
function wordsInSpan(line, from, to) {
  return line.words.filter((_, i) => line.offsets[i].start < to && line.offsets[i].end > from);
}

/* ---------- GRID layout ---------- */
function findWeekRange(text, ctx) {
  const ds = allDates(text);
  for (let i = 0; i < ds.length - 1; i++) {
    const a = ds[i], b = ds[i + 1];
    if (!/^\s*(?:-|to|through)\s*$/i.test(text.slice(a.index + a.length, b.index))) continue;
    const yb = b.year ?? a.year ?? inferYear(b.month, b.day, ctx.today);
    const ya = a.year ?? (a.month > b.month ? yb - 1 : yb);
    if (!isRealDate(ya, a.month, a.day) || !isRealDate(yb, b.month, b.day)) continue;
    const start = new Date(ya, a.month - 1, a.day), end = new Date(yb, b.month - 1, b.day);
    const span = Math.round((end - start) / 86400000);
    if (span >= 0 && span <= 13) return { start, end };
  }
  // "Nov 2 - 8, 2026"
  const m = new RegExp(`${MONTH_RE}\\.?\\s+(\\d{1,2})\\s*-\\s*(\\d{1,2})(?:,?\\s*(\\d{4}))?`, 'i').exec(text);
  if (m) {
    const mo = MONTHS[m[1].slice(0, 3).toLowerCase()];
    const y = m[4] ? +m[4] : inferYear(mo, +m[2], ctx.today);
    if (isRealDate(y, mo, +m[2]) && isRealDate(y, mo, +m[3])) return { start: new Date(y, mo - 1, +m[2]), end: new Date(y, mo - 1, +m[3]) };
  }
  return null;
}

// "Tue 3" + week range -> the exact date in that week
function dateForColumn(dow, dayNum, week, ctx) {
  if (week) {
    const span = Math.round((week.end - week.start) / 86400000);
    const days = Array.from({ length: span + 1 }, (_, i) => addDays(week.start, i));
    return days.find((d) => d.getDay() === dow && d.getDate() === dayNum)
        || days.find((d) => d.getDay() === dow)               // the number was misread: trust the weekday
        || null;
  }
  // No range on screen: search around today for that weekday + day number
  for (let off = -45; off <= 90; off++) {
    const d = addDays(ctx.today, off);
    if (d.getDay() === dow && d.getDate() === dayNum) return d;
  }
  return null;
}

// Tesseract often puts each column header ("Tue 3") in its own line, or stacks the weekday over the number.
// So look for weekday + number pairs across ALL lines, then keep the row of them that sits at one height.
function findDayHeaders(lines) {
  const hdrRe = () => new RegExp(`\\b${DOW_RE}\\.?\\s*,?\\s*(\\d{1,2})\\b`, 'gi');
  const mid = (a, b) => (a + b) / 2;
  const found = [];

  for (const line of lines) {                                   // "Tue 3" inside one OCR line
    if (!line.words.length) continue;
    for (const m of line.text.matchAll(hdrRe())) {
      const ws = wordsInSpan(line, m.index, m.index + m[0].length);
      const num = +m[2];
      if (!ws.length || num < 1 || num > 31) continue;
      found.push({
        dow: dowIndex(m[1]), num,
        x: mid(Math.min(...ws.map((w) => w.x0)), Math.max(...ws.map((w) => w.x1))),
        y: mid(Math.min(...ws.map((w) => w.y0)), Math.max(...ws.map((w) => w.y1))),
        y1: Math.max(...ws.map((w) => w.y1)),
      });
    }
  }

  const words = lines.flatMap((l) => l.words);
  const heights = words.map((w) => w.y1 - w.y0).filter((h) => h > 0).sort((a, b) => a - b);
  const H = heights.length ? heights[Math.floor(heights.length / 2)] : 20;
  const dowWord = new RegExp(`^${DOW_RE}\\.?,?$`, 'i');

  for (const w of words.filter((x) => dowWord.test(x.text))) {   // weekday with its number underneath
    const wx = mid(w.x0, w.x1), dow = dowIndex(w.text);
    if (found.some((f) => f.dow === dow && Math.abs(f.x - wx) < Math.max(40, w.x1 - w.x0))) continue;
    let best = null, bestScore = Infinity;
    for (const n of words) {
      if (!/^\d{1,2}$/.test(n.text) || +n.text < 1 || +n.text > 31) continue;
      const dy = n.y0 - w.y1, dx = Math.abs(mid(n.x0, n.x1) - wx);
      if (dy < -H * 0.4 || dy > H * 2.5 || dx > Math.max(30, w.x1 - w.x0)) continue;
      if (dx + dy < bestScore) { bestScore = dx + dy; best = n; }
    }
    if (best) found.push({ dow, num: +best.text, x: mid(wx, mid(best.x0, best.x1)), y: mid(w.y0, best.y1), y1: best.y1 });
  }

  // group into rows by height, then take the row with the most different weekdays (at least 3)
  found.sort((a, b) => a.y - b.y);
  const tol = Math.max(14, H * 1.3);
  const rows = [];
  for (const f of found) {
    const r = rows[rows.length - 1];
    if (r && f.y - r.y <= tol) { r.items.push(f); r.y = r.items.reduce((t, i) => t + i.y, 0) / r.items.length; }
    else rows.push({ y: f.y, items: [f] });
  }
  let best = null;
  for (const r of rows) {
    const byDow = new Map();
    for (const f of r.items.sort((a, b) => a.x - b.x)) if (!byDow.has(f.dow)) byDow.set(f.dow, f);
    if (byDow.size >= 3 && (!best || byDow.size > best.members.length)) {
      const members = [...byDow.values()].sort((a, b) => a.x - b.x);
      best = { members, bottom: Math.max(...members.map((m) => m.y1)) };
    }
  }
  return best;
}

function parseGrid(lines, ctx) {
  const header = findDayHeaders(lines);
  if (!header) return null;
  const week = lines.map((l) => findWeekRange(l.text, ctx)).find(Boolean) || null;

  // One column per header, matched to its real date through the week range
  const columns = [];
  for (const h of header.members) {
    const date = dateForColumn(h.dow, h.num, week, ctx);
    if (date && !columns.some((c) => fmtDate(c.date) === fmtDate(date))) columns.push({ x: h.x, date, label: `${DOW_NAMES[h.dow]} ${h.num}` });
  }
  if (columns.length < 3) return null;
  ctx.debug.grid = {
    week: week && { start: fmtDate(week.start), end: fmtDate(week.end) },
    columns: columns.map((c) => ({ label: c.label, date: fmtDate(c.date), x: Math.round(c.x) })),
  };
  const nearest = (x) => columns.reduce((best, c) => (Math.abs(c.x - x) < Math.abs(best.x - x) ? c : best));

  // Everything underneath the header row, whichever OCR line it landed in
  const body = lines.filter((l) => l.words.length && l.y0 >= header.bottom - 3);
  const used = new Set();
  const shifts = [];
  for (const line of body) {
    for (const r of findRanges(line.text)) {                     // "07:00 am - 10:00 am"
      const ws = wordsInSpan(line, r.index, r.index + r.length);
      if (!ws.length) continue;
      ws.forEach((w) => used.add(w));
      const x = (Math.min(...ws.map((w) => w.x0)) + Math.max(...ws.map((w) => w.x1))) / 2;
      shifts.push({ ...r, col: nearest(x), y: (line.y0 + line.y1) / 2, labelWords: [] });
    }
  }

  // Labels ("Coverage", "Training"): each leftover word joins the closest shift in its own column
  const heights = body.map((l) => l.y1 - l.y0).filter((h) => h > 0).sort((a, b) => a - b);
  const H = heights.length ? heights[Math.floor(heights.length / 2)] : 20;
  for (const line of body) {
    for (const w of line.words) {
      if (used.has(w) || !/[A-Za-z]{2,}/.test(w.text) || /^(am|pm)$/i.test(w.text)) continue;
      const col = nearest((w.x0 + w.x1) / 2);
      const wy = (w.y0 + w.y1) / 2;
      let best = null, bestDy = Infinity;
      for (const s of shifts) {
        if (s.col !== col) continue;
        const dy = Math.abs(s.y - wy);
        if (dy < bestDy || (dy === bestDy && wy < s.y)) { best = s; bestDy = dy; }
      }
      if (best && bestDy <= 2.5 * H) best.labelWords.push({ ...w, wy });
    }
  }

  return shifts.map((s) => {
    s.labelWords.sort((a, b) => a.wy - b.wy || a.x0 - b.x0);
    const title = cleanTitle(s.labelWords.map((w) => w.text).join(' ')) || 'Shift';
    return makeEvent({ title, date: s.col.date, startMin: s.startMin, endMin: s.endMin, mode: 'grid', ctx, matchText: title, force: 'Work' });   // every shift is Work
  });
}

/* ---------- LIST layout (Canvas / LMS "Upcoming") ----------
   Thursday, November 5          <- bold date header
   Lecture 19 (11/3)             <- assignment title (a date inside brackets is part of the title)
   Due Nov 5                     <- small due line: this sets the deadline
   Review the slides before ...  <- long description: ignored                                      */
const NOISE_RE = /^(upcoming(?: assignments?)?|to ?do|show all|view all|coming up|overdue|past|no due date|assignments?|calendar)$/i;
const POINTS_RE = /\b\d+(?:\.\d+)?\s*(?:pts?|points?)\b/gi;

function insideBrackets(text, idx) {
  let depth = 0;
  for (let i = 0; i < idx; i++) {
    if (text[i] === '(' || text[i] === '[') depth++;
    else if (text[i] === ')' || text[i] === ']') depth = Math.max(0, depth - 1);
  }
  return depth > 0;
}

// Paragraph text: long, sentence-like, or comma-heavy
function looksLikeDescription(text) {
  const words = text.split(/\s+/).filter(Boolean).length;
  if (words >= 11 || text.length > 90) return true;
  if (/[.!?]$/.test(text) && words >= 4) return true;
  if ((text.match(/,/g) || []).length >= 2 && words >= 7) return true;
  return false;
}
const courseLike = (t) => /^[A-Z]{2,5}[\s-]?\d{2,4}[A-Za-z]?\b/.test(t) && t.split(/\s+/).length <= 6;   // "MATH 201"

// Break one line into its date, time and leftover text
function analyzeLine(raw, ctx) {
  const text = raw.replace(POINTS_RE, ' ').replace(/\s+/g, ' ').trim();
  const dates = allDates(text).filter((d) => !insideBrackets(text, d.index));   // "(11/3)" in a title is not a date
  const masked = maskSpans(text, dates);
  const time = findRanges(masked)[0] || findSingle(masked);
  const stripped = maskSpans(masked, time ? [time] : [])
    .replace(new RegExp(`\\b${DOW_RE}\\b,?`, 'gi'), ' ')
    .replace(/\bdue\b(?:\s+(?:on|by|at))?/gi, ' ');
  const dueAt = text.search(/\bdue\b/i);
  const afterDue = dueAt >= 0 ? dates.filter((d) => d.index > dueAt)[0] : null;
  const words = text.split(/\s+/).filter(Boolean).length;
  const desc = looksLikeDescription(text);
  const rest = cleanTitle(stripped);
  return {
    text, time, words, desc, rest, dueAt,
    title: cleanTitle(maskSpans(text, time ? [time] : [])),   // the line as written (brackets kept), minus any time
    date: dates[0] ? resolveDate(dates[0], ctx) : null,
    dueDate: afterDue ? resolveDate(afterDue, ctx) : null,
    dueTime: time && dueAt >= 0 && time.index > dueAt ? time : null,
    hasDue: dueAt >= 0,
    isDueLine: /^\W*due\b/i.test(text) && words <= 9 && !desc,  // "Due Nov 5", "Due Nov 5 at 11:59pm"
    isHeader: dates.length > 0 && !rest && dueAt < 0,          // "Thursday, November 5"
    noise: !text || NOISE_RE.test(text),
  };
}

function parseList(lines, ctx) {
  const info = lines.map((l) => analyzeLine(l.text, ctx));
  const events = [];
  const used = new Set();
  let currentDate = null;
  let inDescription = false;                                   // after a Due line, paragraph text follows until the next header

  const add = (title, date, time, matchText) =>
    events.push(makeEvent({ title, date, startMin: time?.startMin ?? null, endMin: time?.endMin ?? null, mode: 'list', ctx, matchText }));
  const prevIdx = (i) => { let k = i - 1; while (k >= 0 && info[k].noise) k--; return k; };
  const isTitle = (k) => k >= 0 && !used.has(k) && !info[k].noise && !info[k].desc && !info[k].isHeader && !info[k].isDueLine &&
    /[A-Za-z]/.test(info[k].text) && info[k].words <= 10 && info[k].text.length <= 80;
  const keyed = (k) => categorize(info[k].text, 'list', ctx.categories).confident;
  const dueAhead = (i) => { let n = 0; for (let k = i + 1; k < info.length && n < 2; k++) { if (info[k].noise) continue; if (info[k].isDueLine) return true; n++; } return false; };

  for (let i = 0; i < info.length; i++) {
    const a = info[i];
    if (a.noise || used.has(i)) continue;

    if (a.isHeader) { currentDate = a.date; inDescription = false; continue; }

    if (a.isDueLine) {                                         // the line that sets the deadline
      inDescription = true;
      const date = a.dueDate || a.date || currentDate;
      if (!date) continue;
      let t = prevIdx(i), course = null;
      if (isTitle(t)) {
        const t2 = prevIdx(t);                                 // a course line may sit between the title and "Due"
        if (isTitle(t2) && (courseLike(info[t].text) || (keyed(t2) && !keyed(t)))) { course = info[t].title; used.add(t); t = t2; }
      }
      const title = isTitle(t) ? info[t].title : 'Untitled assignment';
      if (isTitle(t)) used.add(t);
      used.add(i);
      add(course ? `${title} (${course})` : title, date, a.time, `${title} ${course || ''}`);   // keywords come from the title, not the Due line
      continue;
    }

    if (a.hasDue && a.dueDate && !a.desc) {                    // "Problem Set 11   Due Nov 5" on one line
      const before = cleanTitle(a.text.slice(0, a.dueAt));
      if (before) { inDescription = true; add(before, a.dueDate, a.dueTime, before); continue; }
    }

    if (a.desc || dueAhead(i)) continue;                       // paragraph text, or a title whose "Due" line is next
    if (inDescription && !(a.time && a.words <= 8)) continue;  // text under an assignment is ignored, unless it carries a clear time

    if (a.date && a.rest && isTitle(i)) { add(a.rest, a.date, a.time, a.text); continue; }   // "Soccer practice Nov 9 3pm"
    if (currentDate && isTitle(i) && (a.time || keyed(i))) add(a.title, currentDate, a.time, a.text);
  }
  return events;
}

/* ---------- Entry point ---------- */
function parseLines(lines, options = {}) {
  const ctx = { today: options.today || new Date(), weekYear: null, categories: normalizeCategories(options.categories), debug: {} };
  let mode = 'list';
  let events = parseGrid(lines, ctx);
  if (events && events.length) mode = 'grid';
  else events = parseList(lines, ctx);

  // Dedupe and sort
  const seen = new Set();
  events = events.filter((e) => { const k = `${e.title}|${e.start}|${e.end}`; return seen.has(k) ? false : (seen.add(k), true); });
  events.sort((a, b) => a.start.localeCompare(b.start));
  return { mode, events, debug: ctx.debug };
}

/* ====================== PARSER END ====================== */

/* ---------- Tesseract output -> line objects ---------- */
// Handles both result shapes: data.lines (older) or data.blocks -> paragraphs -> lines (newer)
function extractLines(data) {
  let raw = [];
  if (Array.isArray(data.lines) && data.lines.length) raw = data.lines;
  else if (Array.isArray(data.blocks)) {
    for (const b of data.blocks) for (const p of b.paragraphs || []) for (const l of p.lines || []) raw.push(l);
  }

  const lines = raw.map((l) => {
    const words = (l.words || [])
      .map((w) => ({ text: normalizeOcr(w.text || ''), x0: w.bbox.x0, x1: w.bbox.x1, y0: w.bbox.y0, y1: w.bbox.y1 }))
      .filter((w) => w.text);
    const clean = dropLeadIcons(words);
    return clean.length ? buildLine(clean) : null;
  }).filter(Boolean);

  if (!lines.length) return linesFromText(data.text || ''); // no positions: list mode only
  return lines.sort((a, b) => a.y0 - b.y0);
}

/* ---------- OCR worker (one shared worker, jobs run one at a time) ---------- */
let worker;
let queue = Promise.resolve();

async function startWorker() {
  worker = await createWorker('eng'); // downloads English data on first run, then caches it
  await worker.setParameters({ preserve_interword_spaces: '1' });
}

// psm '3' = automatic layout (good for lists and paragraphs); '11' = sparse text (good for grids)
function runOcr(buffer, psm = '3') {
  const job = queue.then(async () => {
    await worker.setParameters({ tessedit_pageseg_mode: psm });
    return worker.recognize(buffer);
  });
  queue = job.catch(() => {}); // keep the queue alive after a failure
  return job;
}

// Does the OCR text look like a weekly shift grid? (several "Tue 3" headers, or a week range)
function looksLikeGrid(text) {
  const heads = text.match(new RegExp(`\\b${DOW_RE}\\.?\\s*,?\\s*\\d{1,2}\\b`, 'gi')) || [];
  return heads.length >= 2 || /\d{1,2}\/\d{1,2}\/\d{2,4}\s*-\s*\d{1,2}\/\d{1,2}\/\d{2,4}/.test(text);
}

/* ---------- Express app ---------- */
const app = express();
app.use(cors({ origin: process.env.CORS_ORIGIN ? process.env.CORS_ORIGIN.split(',').map((s) => s.trim()) : true }));

// Serve the website (public/index.html) from this same server, so the page and API share one URL
const __dirname = path.dirname(fileURLToPath(import.meta.url));
app.use(express.static(path.join(__dirname, 'public')));

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_FILE_MB * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => {
    const ok = ['image/png', 'image/jpeg', 'image/webp'].includes(file.mimetype);
    cb(ok ? null : new Error('Only PNG, JPG or WebP images are supported.'), ok);
  },
});

app.get('/api/health', (_req, res) => res.json({ ok: true, ocr: Boolean(worker) }));

app.post('/api/parse-schedule', upload.single('image'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No image uploaded. Send it as form field "image".' });
  if (!worker) return res.status(503).json({ error: 'OCR engine is still starting. Try again in a moment.' });

  const todayStr = /^\d{4}-\d{2}-\d{2}$/.test(req.body?.today || '') ? req.body.today : null;
  const today = todayStr ? new Date(`${todayStr}T00:00:00`) : new Date();

  try {
    let categories;
    try { categories = JSON.parse(req.body?.categories || 'null'); } catch { categories = null; }

    let { data } = await runOcr(req.file.buffer, '3');
    let result = parseLines(extractLines(data), { today, categories });
    let psm = '3';
    if (result.mode !== 'grid' && looksLikeGrid(data.text || '')) {      // columns read badly: try sparse-text mode once
      const again = await runOcr(req.file.buffer, '11');
      const r2 = parseLines(extractLines(again.data), { today, categories });
      if (r2.mode === 'grid' && r2.events.length) { result = r2; data = again.data; psm = '11'; }
    }
    res.json(req.query.debug ? { mode: result.mode, psm, debug: result.debug, text: data.text, events: result.events } : result.events);
  } catch (err) {
    console.error('OCR error:', err?.message || err);
    res.status(500).json({ error: 'Failed to read the image. Check the server logs for details.' });
  }
});

// eslint-disable-next-line no-unused-vars
app.use((err, _req, res, _next) => {
  if (err instanceof multer.MulterError) {
    const msg = err.code === 'LIMIT_FILE_SIZE' ? `Image is too large. Maximum size is ${MAX_FILE_MB} MB.` : err.message;
    return res.status(400).json({ error: msg });
  }
  res.status(400).json({ error: err.message || 'Bad request.' });
});

// Start the web server first so the page loads, then load the OCR engine
app.listen(PORT, () => console.log(`OCR schedule API running at http://localhost:${PORT}`));

console.log('Loading OCR engine (first run downloads language data, this can take a minute)...');
startWorker()
  .then(() => console.log('OCR engine ready.'))
  .catch((err) => console.error('OCR engine failed to start:', err?.message || err));

const stop = async () => { await worker?.terminate(); process.exit(0); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);