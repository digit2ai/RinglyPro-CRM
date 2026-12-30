#!/usr/bin/env node
'use strict';
/**
 * /news/maga: the whole Professor Jiang interview, told in Spanish by Dalia.
 *
 *   node scripts/build-news-maga.js "<transcript.pdf>" [--check]
 *
 * Reads the PDF, narrates every paragraph (es-MX-DaliaNeural, Edge, no key) and writes
 *   public/news/maga/entrevista.mp3    ONE file, so a locked phone never has to load a next track
 *   public/news/maga/entrevista.json   chapters + paragraphs + the second each one starts
 * Needs pdftotext and ffmpeg on the build machine only. --check prints the script, no audio.
 *
 * The transcript is read complete and verbatim. What is ADDED, audio only: the opening, the
 * closing, "Capitulo N" and short tags ("Steven pregunta:"). Steven's lines are the same Dalia,
 * slightly lower, so quick exchanges stay clear without a tag on every line.
 */
const fs = require('fs'), path = require('path'), os = require('os'), crypto = require('crypto');
const { execFileSync, spawnSync } = require('child_process');
const { synthesize, chunkText } = require('../src/services/edge-tts');

const PDF = process.argv[2], CHECK = process.argv.includes('--check');
const OUT = path.join(__dirname, '../public/news/maga');
const TMP = path.join(os.tmpdir(), 'news-maga-tts'); fs.mkdirSync(TMP, { recursive: true });
const SR = 24000;

function parse(pdf) {
  const lines = execFileSync('pdftotext', ['-layout', pdf, '-'], { encoding: 'utf8' }).replace(/\f/g, '\n@@PB\n').split('\n');
  const rows = []; let cur = null, blank = 0, pb = false;
  for (const raw of lines) {
    const l = raw.trim();
    if (l === '@@PB') { pb = true; continue; }
    if (/^\d{1,2}$/.test(l)) continue;                 // page number
    if (!l) { blank++; continue; }
    const starts = /^(\[[\d:]+\]|STEVEN BARTLETT:|PROFESOR JIANG:)/.test(l);
    const heading = blank > 0 && !/[.»,;:]$/.test(l) && /^[¿A-ZÉ8]/.test(l);
    if (!cur || starts || (blank > 0 && (!pb || (heading && /[.?!»]$/.test(cur))))) { rows.push(cur = l); }
    else { cur = rows[rows.length - 1] += ' ' + l; }
    blank = 0; pb = false;
  }
  // A page can break right after a full stop in the middle of a paragraph.
  const chapters = []; let who = null, open = null;
  for (let r of rows.slice(rows.indexOf('Introducción'))) {
    const m = r.match(/^(?:\[([\d:]+)\]\s*)?(?:(STEVEN BARTLETT|PROFESOR JIANG):\s*)?(.*)$/);
    if (!m[1] && !m[2]) {
      if (/[.]$/.test(r)) { open.text += ' ' + r; continue; }
      chapters.push({ title: r, items: [] }); continue;
    }
    if (m[2]) who = m[2][0] === 'S' ? 's' : 'j';
    open = { who, min: m[1] || null, text: m[3] };
    chapters[chapters.length - 1].items.push(open);
  }
  return chapters;
}

const MIL = { 2: 'dos', 3: 'tres', 6: 'seis', 8: 'ocho', 50: 'cincuenta', 200: 'doscientos' };
function speak(t) {
  const s = t
    .replace(/\s*\[(sic|Leyendo)\]/g, '').replace(/\s*\(IRGC\)/, '')
    .replace(/\s*\(([^)]+)\)/g, ', $1,').replace(/,([.,])/g, '$1')
    .replace(/(\d+)\.000/g, (_, n) => { if (!MIL[n]) throw new Error('number ' + n); return MIL[n] + ' mil'; })
    .replace(/ ?%/g, ' por ciento')
    .replace(/\bcon IA\b/g, 'con inteligencia artificial').replace(/\bla IA\b/g, 'la inteligencia artificial')
    .replace(/\bCCG\b/g, 'ce ce ge').replace(/\bOMC\b/g, 'o eme ce').replace(/\bGM\b/g, 'ge eme').replace(/\bCNN\b/g, 'ce ene ene')
    .replace(/\bSWIFT\b/g, 'Swift').replace(/\bBRICS\b/g, 'Brics').replace(/\bTHAAD\b/g, 'Tad').replace(/\bCENTCOM\b/g, 'Centcom')
    .replace(/\bJD Vance/g, 'Yei Di Vans').replace(/Don Jr\.( \w)?/g, (_, n) => 'Don Junior' + (n || '.'))
    .replace(/OpenAI/g, 'Open ei ai').replace(/Jiang/g, 'Yiang').replace(/presidente Xi/g, 'presidente Shi')
    .replace(/[«»]/g, '"').replace(/\s+/g, ' ').trim();
  if (/[%[\]()]|\d\.\d|\bIA\b/.test(s)) throw new Error('unspeakable: ' + s);
  return s;
}

/* ---- the storyteller's own lines ---- */
const OPENING = ['Hola, soy Dalia. Ponte cómodo, porque hoy te voy a contar una conversación larga y fascinante.',
  'Ocurrió en el programa The Diary Of A CEO, y se publicó el siete de mayo de dos mil veintiséis. De un lado de la mesa está Steven Bartlett, el anfitrión. Del otro, el profesor Yiang, un maestro de secundaria que se hizo famoso en internet por sus predicciones.',
  'Antes de empezar, dos cosas. Esta es una traducción no oficial al español. Y lo que vas a escuchar son las opiniones y las predicciones de ellos dos, no hechos confirmados. Ahora sí: el programa abre con un adelanto.'];
const CLOSING = ['Y así termina la conversación entre Steven Bartlett y el profesor Yiang.', 'Gracias por acompañarme hasta el final. Soy Dalia. Hasta la próxima.'];
const pool = (a) => { let i = 0; return () => a[i++ % a.length]; };
const T = {
  sq: pool(['Steven pregunta:', 'Steven quiere saber:', 'Entonces Steven le pregunta:', 'Steven vuelve a preguntar:']),
  ss: pool(['Steven le dice:', 'Steven comenta:', 'Steven interviene:', 'Y Steven dice:']),
  ja: pool(['El profesor responde:', 'Yiang explica:', 'El profesor contesta:', 'Yiang le responde:', 'El profesor le explica:']),
  jc: pool(['El profesor continúa:', 'Yiang sigue explicando:', 'El profesor agrega:'])
};
const isQ = (t) => t.includes('?');
function tagAll(chapters) {
  let prev = null;
  for (const c of chapters) c.items.forEach((it, i) => {
    const first = i === 0, turn = !prev || prev.who !== it.who; let tag = null;
    if (/^\[Leyendo\]/.test(it.text)) tag = 'Steven busca la noticia y la lee en voz alta:';
    else if (it.who === 's') { if (first || (turn && it.text.length > 70)) tag = isQ(it.text) ? T.sq() : T.ss(); }
    else if (first && !turn) tag = T.jc();
    else if (first || (turn && (it.text.length > 420 || (it.text.length > 150 && !prev.tag)))) tag = prev && !isQ(prev.text) ? T.jc() : T.ja();
    it.tag = tag; prev = it;
  });
}

/* ---- audio ---- */
const DALIA = { voice: 'es-MX-DaliaNeural', rate: '-3%', format: 'audio-24khz-96kbitrate-mono-mp3' };
const STEVEN = Object.assign({}, DALIA, { pitch: '-16Hz', rate: '+0%' });
async function pcm(text, o) {
  const f = path.join(TMP, crypto.createHash('md5').update(JSON.stringify([text, o])).digest('hex') + '.mp3');
  if (!fs.existsSync(f)) {
    let b, err;
    for (let n = 0; n < 5 && !b; n++) { try { b = await synthesize(text, o); } catch (e) { err = e; await new Promise(r => setTimeout(r, 1500 * (n + 1))); } }
    if (!b) throw err;
    fs.writeFileSync(f, b);
  }
  const r = spawnSync('ffmpeg', ['-v', 'error', '-i', f, '-f', 's16le', '-ac', '1', '-ar', String(SR), '-'], { maxBuffer: 1 << 28 });
  const a = new Int16Array(r.stdout.buffer, r.stdout.byteOffset, r.stdout.length >> 1);
  let i = 0, j = a.length - 1;                          // Edge pads every clip: we set our own pauses
  while (i < j && Math.abs(a[i]) < 200) i++;
  while (j > i && Math.abs(a[j]) < 200) j--;
  const out = a.slice(Math.max(0, i - SR * 0.04), Math.min(a.length, j + SR * 0.09));
  const rate = text.length / (out.length / SR);
  if (out.length < SR * 0.15 || (text.length > 60 && (rate > 24 || rate < 8))) throw new Error(`odd length (${rate.toFixed(1)} chars/s): ${text}`);
  return out;
}

(async () => {
  if (!PDF) throw new Error('usage: build-news-maga.js <transcript.pdf> [--check]');
  const chapters = parse(PDF); tagAll(chapters);
  const n = chapters.reduce((a, c) => a + c.items.length, 0);
  // Nothing of the interview may be lost between the PDF and the page.
  const flat = (s) => s.replace(/\s+/g, '');
  const src = flat(execFileSync('pdftotext', ['-layout', PDF, '-'], { encoding: 'utf8' }).replace(/^\s*\d{1,2}\s*$/gm, '').replace(/\[[\d:]+\]|STEVEN BARTLETT:|PROFESOR JIANG:/g, ''));
  const got = flat(chapters.map(c => c.title + c.items.map(i => i.text).join('')).join(''));
  if (!src.endsWith(got) || got.length < 70000) throw new Error('the parsed text does not match the PDF');
  console.log(`${chapters.length} chapters, ${n} paragraphs, ${got.length} characters: complete`);

  const seq = [];                                       // {text, o, gap(after, s), mark}
  const say = (text, o, gap, mark) => { const ch = chunkText(text, 900); ch.forEach((t, k) => seq.push({ text: t, o, gap: k < ch.length - 1 ? 0.42 : gap, mark: k === 0 ? mark : null })); };
  chapters.forEach((c, ci) => {
    if (ci === 0) OPENING.forEach((t, k) => say(t, DALIA, k === 2 ? 1.1 : 0.6, k === 0 ? c : null));
    else { say(`Capítulo ${ci}.`, DALIA, 0.45, c); say(speak(c.title) + (/[?]$/.test(c.title) ? '' : '.'), DALIA, 1.0); }
    c.items.forEach((it, k) => {
      const nx = c.items[k + 1], last = !nx, o = it.who === 's' ? STEVEN : DALIA;
      if (it.tag) say(it.tag, DALIA, 0.28, it);
      const gap = last ? 1.5 : nx.who === it.who ? 0.6 : Math.min(it.text.length, nx.text.length) < 60 ? 0.38 : 0.62;
      say(speak(it.text), o, gap, it.tag ? null : it);
    });
  });
  CLOSING.forEach((t) => say(t, DALIA, 0.7));
  if (CHECK) { seq.forEach(s => console.log((s.o === STEVEN ? '   S| ' : '   D| ') + s.text)); return; }

  const clips = new Array(seq.length); let next = 0, done = 0;
  await Promise.all(Array.from({ length: 6 }, async () => {
    while (next < seq.length) { const i = next++; clips[i] = await pcm(seq[i].text, seq[i].o); if (++done % 50 === 0) console.log(done + '/' + seq.length); }
  }));
  const raw = path.join(TMP, 'all.pcm'), fd = fs.openSync(raw, 'w'); let pos = 0;
  seq.forEach((s, i) => {
    if (s.mark) s.mark.t = Math.round(pos / SR * 100) / 100;
    const c = clips[i], gap = Math.round(s.gap * SR);
    fs.writeSync(fd, Buffer.from(c.buffer, c.byteOffset, c.byteLength)); fs.writeSync(fd, Buffer.alloc(gap * 2)); pos += c.length + gap;
  });
  fs.closeSync(fd); fs.mkdirSync(OUT, { recursive: true });
  const mp3 = path.join(OUT, 'entrevista.mp3');
  execFileSync('ffmpeg', ['-y', '-v', 'error', '-f', 's16le', '-ar', String(SR), '-ac', '1', '-i', raw, '-af', 'volume=1.5dB,alimiter=limit=0.95:level=0', '-c:a', 'libmp3lame', '-b:a', '48k',
    '-metadata', 'title=Profesor Jiang: ¿Está por empezar la Tercera Guerra Mundial?', '-metadata', 'artist=Narrado por Dalia', mp3]);
  const v = crypto.createHash('md5').update(fs.readFileSync(mp3)).digest('hex').slice(0, 8);
  fs.writeFileSync(path.join(OUT, 'entrevista.json'), JSON.stringify({ v, dur: Math.round(pos / SR), chapters: chapters.map(c => ({ t: c.t, title: c.title, items: c.items.map(({ who, min, text, t }) => ({ t, who, min, text })) })) }));
  console.log(`${(pos / SR / 60).toFixed(1)} min, ${(fs.statSync(mp3).size / 1048576).toFixed(1)} MB`);
})().catch(e => { console.error('FAILED', e.message); process.exit(1); });
