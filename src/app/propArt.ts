// Small Canvas2D-drawn art faces for wall props (clocks, calendars, notices, signs, screens).
// Drawn once per key and cached; the renderer uploads each canvas as an sRGB texture and the
// prop meshes map them onto quads with explicit 0..1 UVs.

export const ART_KEYS = ['clock', 'calendar', 'calendar_feb29', 'notice', 'print', 'whiteboard', 'exit', 'monitor', 'can', 'label'] as const;
export type ArtKey = (typeof ART_KEYS)[number];

const CACHE = new Map<string, HTMLCanvasElement>();

function mk(w: number, h: number): { c: HTMLCanvasElement; g: CanvasRenderingContext2D } | null {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const g = c.getContext('2d');
  if (!g) return null;
  return { c, g };
}

/** Deterministic pseudo random in [0, 1) for texture speckle / placement. */
const prand = (seed: number): number => {
  const v = Math.sin(seed * 12.9898 + 78.233) * 43758.5453;
  return v - Math.floor(v);
};

function paperSpeckle(g: CanvasRenderingContext2D, w: number, h: number, seed: number, alpha = 0.05, count = 700): void {
  g.save();
  for (let i = 0; i < count; i++) {
    const x = prand(seed + i * 1.31) * w;
    const y = prand(seed + 50 + i * 2.17) * h;
    const s = 1 + prand(seed + 100 + i) * 2;
    g.fillStyle = prand(seed + 200 + i) > 0.5 ? `rgba(60,45,25,${alpha})` : `rgba(255,250,235,${alpha})`;
    g.fillRect(x, y, s, s);
  }
  g.restore();
}

function drawExit(): HTMLCanvasElement {
  const r = mk(512, 256);
  if (!r) return document.createElement('canvas');
  const { c, g } = r;
  const bg = g.createLinearGradient(0, 0, 0, 256);
  bg.addColorStop(0, '#0e3d1f');
  bg.addColorStop(1, '#061b0c');
  g.fillStyle = bg;
  g.fillRect(0, 0, 512, 256);
  g.strokeStyle = '#2b6939';
  g.lineWidth = 10;
  g.strokeRect(10, 10, 492, 236);
  g.font = '900 150px "Arial Black", Arial, Helvetica, sans-serif';
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.shadowColor = '#7dffa8';
  g.shadowBlur = 28;
  g.fillStyle = '#c9ffdb';
  g.fillText('EXIT', 256, 134);
  g.shadowBlur = 0;
  g.fillStyle = '#f4fff7';
  g.fillText('EXIT', 256, 134);
  // faint tube shading top and bottom
  const gl = g.createLinearGradient(0, 0, 0, 256);
  gl.addColorStop(0, 'rgba(0,0,0,0.28)');
  gl.addColorStop(0.22, 'rgba(0,0,0,0)');
  gl.addColorStop(0.8, 'rgba(0,0,0,0)');
  gl.addColorStop(1, 'rgba(0,0,0,0.32)');
  g.fillStyle = gl;
  g.fillRect(0, 0, 512, 256);
  return c;
}

function drawCalendar(year: number, feb29: boolean): HTMLCanvasElement {
  const W = 256;
  const H = 336;
  const r = mk(W, H);
  if (!r) return document.createElement('canvas');
  const { c, g } = r;
  g.fillStyle = '#ece7d8';
  g.fillRect(0, 0, W, H);
  paperSpeckle(g, W, H, year + (feb29 ? 7 : 3), 0.05, 520);
  // wire binding holes
  g.fillStyle = '#b8b2a2';
  g.fillRect(0, 0, W, 4);
  for (let i = 0; i < 2; i++) {
    g.beginPath();
    g.arc(78 + i * 100, 10, 5, 0, Math.PI * 2);
    g.fillStyle = '#4b463d';
    g.fill();
  }
  // header
  g.fillStyle = feb29 ? '#22304f' : '#9b2a20';
  g.fillRect(12, 20, W - 24, 74);
  g.fillStyle = feb29 ? '#e6ecf8' : '#fff4e8';
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.font = 'bold 33px Georgia, "Times New Roman", serif';
  g.fillText('FEBRUARY', W / 2, 44);
  g.font = 'bold 24px Georgia, "Times New Roman", serif';
  g.fillText(String(year), W / 2, 76);
  // weekday row
  const days = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];
  const x0 = 12;
  const colW = (W - 24) / 7;
  g.font = 'bold 14px Arial, Helvetica, sans-serif';
  g.fillStyle = '#8c2a22';
  for (let i = 0; i < 7; i++) g.fillText(days[i], x0 + colW * (i + 0.5), 108);
  g.fillStyle = '#cfc9b8';
  g.fillRect(12, 118, W - 24, 1.5);
  // February: 1989 starts Wednesday (col 3), 1990 starts Thursday (col 4)
  const startCol = feb29 ? 4 : 3;
  const rows = feb29 ? 5 : 4;
  const top = feb29 ? 122 : 128;
  const rowH = feb29 ? 39 : 48;
  g.font = '17px Arial, Helvetica, sans-serif';
  for (let row = 0; row < rows; row++) {
    g.fillStyle = '#d6d0c0';
    g.fillRect(12, top + row * rowH, W - 24, 1);
    for (let col = 0; col < 7; col++) {
      const idx = row * 7 + col - startCol + 1;
      if (idx < 1 || idx > 28) continue;
      g.fillStyle = col === 0 || col === 6 ? '#9b2a20' : '#2c2a26';
      g.fillText(String(idx), x0 + colW * (col + 0.5), top + row * rowH + rowH / 2);
    }
  }
  g.fillStyle = '#c3bdac';
  g.fillRect(12, top + rows * rowH, W - 24, 1);
  // circled day
  g.strokeStyle = '#b02a20';
  g.lineWidth = 2.5;
  g.beginPath();
  if (feb29) {
    // Feb 29, 1990 (col 4, row 4)
    const cx = x0 + colW * 4.5;
    const cy = top + 4 * rowH + rowH / 2;
    g.arc(cx, cy, 14, 0, Math.PI * 2);
    g.stroke();
    g.font = 'bold 17px Arial, Helvetica, sans-serif';
    g.fillStyle = '#b02a20';
    g.fillText('29', cx, cy + 1);
  } else {
    // Feb 14, 1989 (col 2, row 2)
    const cx = x0 + colW * 2.5;
    const cy = top + 2 * rowH + rowH / 2;
    g.arc(cx, cy, 14, 0, Math.PI * 2);
    g.stroke();
  }
  // small print at the bottom
  g.font = '10px Arial, Helvetica, sans-serif';
  g.fillStyle = '#8d8778';
  g.fillText('ACME OFFICE SUPPLY CO.', W / 2, H - 12);
  return c;
}

function drawClock(): HTMLCanvasElement {
  const r = mk(256, 256);
  if (!r) return document.createElement('canvas');
  const { c, g } = r;
  // dark rim background so the square quad reads as a round clock
  g.fillStyle = '#25282b';
  g.fillRect(0, 0, 256, 256);
  const rim = g.createRadialGradient(100, 90, 40, 128, 128, 128);
  rim.addColorStop(0, '#4a4f54');
  rim.addColorStop(0.8, '#2b2e32');
  rim.addColorStop(1, '#1b1d20');
  g.fillStyle = rim;
  g.beginPath();
  g.arc(128, 128, 126, 0, Math.PI * 2);
  g.fill();
  // face
  const face = g.createRadialGradient(112, 108, 10, 128, 128, 112);
  face.addColorStop(0, '#f0ebdd');
  face.addColorStop(0.75, '#e1dbc9');
  face.addColorStop(1, '#c7c0ac');
  g.fillStyle = face;
  g.beginPath();
  g.arc(128, 128, 110, 0, Math.PI * 2);
  g.fill();
  g.strokeStyle = '#8f8876';
  g.lineWidth = 2;
  g.beginPath();
  g.arc(128, 128, 110, 0, Math.PI * 2);
  g.stroke();
  paperSpeckle(g, 256, 256, 91, 0.035, 260);
  // ticks
  for (let i = 0; i < 60; i++) {
    const a = (i / 60) * Math.PI * 2;
    const big = i % 5 === 0;
    const r0 = big ? 87 : 96;
    const r1 = 104;
    g.strokeStyle = big ? '#2a2723' : '#6d675a';
    g.lineWidth = big ? 5 : 2;
    g.beginPath();
    g.moveTo(128 + Math.cos(a) * r0, 128 + Math.sin(a) * r0);
    g.lineTo(128 + Math.cos(a) * r1, 128 + Math.sin(a) * r1);
    g.stroke();
  }
  // numerals
  g.fillStyle = '#26231f';
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.font = 'bold 24px Georgia, "Times New Roman", serif';
  const nums: Array<[string, number, number]> = [['12', 128, 64], ['3', 192, 129], ['6', 128, 194], ['9', 64, 129]];
  for (const [t, x, y] of nums) g.fillText(t, x, y);
  g.font = 'bold 10px Georgia, serif';
  g.fillText('ACME', 128, 160);
  g.font = '8px Georgia, serif';
  g.fillStyle = '#7a7364';
  g.fillText('QUARTZ', 128, 172);
  // hands at 10:10
  const hand = (angleDeg: number, len: number, width: number, color: string): void => {
    const a = ((angleDeg - 90) * Math.PI) / 180;
    g.strokeStyle = color;
    g.lineWidth = width;
    g.lineCap = 'round';
    g.beginPath();
    g.moveTo(128 - Math.cos(a) * 12, 128 - Math.sin(a) * 12);
    g.lineTo(128 + Math.cos(a) * len, 128 + Math.sin(a) * len);
    g.stroke();
  };
  // 10:10 → hour hand 305°, minute hand 60°
  hand(305, 54, 8, '#1f1d1b');
  hand(60, 82, 5, '#1f1d1b');
  hand(138, 92, 1.8, '#9b2a20');
  g.fillStyle = '#9b2a20';
  g.beginPath();
  g.arc(128, 128, 6, 0, Math.PI * 2);
  g.fill();
  // glass glare
  const gl = g.createLinearGradient(40, 30, 190, 200);
  gl.addColorStop(0, 'rgba(255,255,255,0.22)');
  gl.addColorStop(0.35, 'rgba(255,255,255,0.03)');
  gl.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = gl;
  g.beginPath();
  g.arc(128, 128, 110, 0, Math.PI * 2);
  g.fill();
  return c;
}

function drawNotice(): HTMLCanvasElement {
  const W = 512;
  const H = 256;
  const r = mk(W, H);
  if (!r) return document.createElement('canvas');
  const { c, g } = r;
  // cork
  g.fillStyle = '#a9855c';
  g.fillRect(0, 0, W, H);
  for (let i = 0; i < 2600; i++) {
    const x = prand(i * 1.7) * W;
    const y = prand(i * 3.1 + 9) * H;
    const s = 1 + prand(i * 0.9 + 4) * 3;
    g.fillStyle = prand(i + 77) > 0.5 ? 'rgba(70,45,22,0.20)' : 'rgba(225,190,140,0.18)';
    g.fillRect(x, y, s, s);
  }
  const notes: Array<{ x: number; y: number; w: number; h: number; rot: number; bg: string; ink: string; pin: string; lines: number }> = [
    { x: 46, y: 42, w: 92, h: 120, rot: -0.045, bg: '#ece6d2', ink: '#5a5448', pin: '#b23327', lines: 6 },
    { x: 148, y: 34, w: 110, h: 88, rot: 0.03, bg: '#e5d79a', ink: '#4d4738', pin: '#2f4f8a', lines: 4 },
    { x: 270, y: 40, w: 100, h: 132, rot: -0.02, bg: '#e9e2d8', ink: '#3a3a52', pin: '#b23327', lines: 7 },
    { x: 380, y: 52, w: 96, h: 78, rot: 0.05, bg: '#d9a6a0', ink: '#4b3230', pin: '#d1a12e', lines: 4 },
    { x: 96, y: 170, w: 130, h: 62, rot: -0.012, bg: '#d7dde2', ink: '#31404b', pin: '#2f4f8a', lines: 3 },
    { x: 300, y: 182, w: 120, h: 54, rot: 0.025, bg: '#efe9da', ink: '#53493e', pin: '#d1a12e', lines: 3 },
  ];
  let idx = 0;
  for (const n of notes) {
    idx++;
    g.save();
    g.translate(n.x + n.w / 2, n.y + n.h / 2);
    g.rotate(n.rot);
    g.fillStyle = 'rgba(30,20,10,0.28)';
    g.fillRect(-n.w / 2 + 3, -n.h / 2 + 4, n.w, n.h);
    g.fillStyle = n.bg;
    g.fillRect(-n.w / 2, -n.h / 2, n.w, n.h);
    // age
    g.fillStyle = 'rgba(120,95,55,0.08)';
    g.fillRect(-n.w / 2, -n.h / 2, n.w, n.h);
    // heading bar + scribble lines
    g.fillStyle = n.ink;
    g.globalAlpha = 0.72;
    g.fillRect(-n.w / 2 + 10, -n.h / 2 + 14, n.w * 0.55, 4);
    g.globalAlpha = 0.42;
    for (let l = 0; l < n.lines; l++) {
      const ly = -n.h / 2 + 30 + l * 11;
      if (ly > n.h / 2 - 10) break;
      const lw = (n.w - 26) * (0.62 + prand(idx * 31 + l * 7) * 0.34);
      g.fillRect(-n.w / 2 + 10, ly, lw, 2.4);
    }
    g.globalAlpha = 1;
    // pushpin
    g.fillStyle = n.pin;
    g.beginPath();
    g.arc(0, -n.h / 2 + 8, 4.5, 0, Math.PI * 2);
    g.fill();
    g.fillStyle = 'rgba(255,255,255,0.35)';
    g.beginPath();
    g.arc(-1.4, -n.h / 2 + 6.6, 1.6, 0, Math.PI * 2);
    g.fill();
    g.restore();
  }
  return c;
}

function drawPrint(): HTMLCanvasElement {
  const W = 256;
  const H = 340;
  const r = mk(W, H);
  if (!r) return document.createElement('canvas');
  const { c, g } = r;
  // white mat
  g.fillStyle = '#e6e2d5';
  g.fillRect(0, 0, W, H);
  paperSpeckle(g, W, H, 17, 0.035, 420);
  // inner print
  g.fillStyle = '#d6cfb9';
  g.fillRect(34, 40, W - 68, H - 80);
  g.save();
  g.beginPath();
  g.rect(34, 40, W - 68, H - 80);
  g.clip();
  // teal field
  g.fillStyle = '#2f6f72';
  g.beginPath();
  g.arc(108, 150, 70, 0, Math.PI * 2);
  g.fill();
  // ochre triangle / wedge
  g.fillStyle = '#c19a3d';
  g.beginPath();
  g.moveTo(120, 250);
  g.lineTo(232, 60);
  g.lineTo(232, 270);
  g.closePath();
  g.fill();
  // rust bar
  g.fillStyle = '#9a4a2c';
  g.fillRect(34, 238, 140, 26);
  // dark lines
  g.strokeStyle = '#262b2c';
  g.lineWidth = 4;
  g.beginPath();
  g.arc(150, 130, 52, Math.PI * 0.15, Math.PI * 0.95);
  g.stroke();
  g.lineWidth = 2.5;
  g.beginPath();
  g.moveTo(48, 90);
  g.lineTo(96, 60);
  g.moveTo(60, 108);
  g.lineTo(120, 70);
  g.stroke();
  // cream disc overlap
  g.fillStyle = 'rgba(230,224,206,0.85)';
  g.beginPath();
  g.arc(162, 214, 22, 0, Math.PI * 2);
  g.fill();
  g.restore();
  g.strokeStyle = '#8c8575';
  g.lineWidth = 2;
  g.strokeRect(34, 40, W - 68, H - 80);
  // tiny signature
  g.fillStyle = '#6f6a5d';
  g.font = 'italic 11px Georgia, serif';
  g.textAlign = 'center';
  g.fillText('Study No. 7  ·  1981', W / 2, H - 50);
  return c;
}

function drawWhiteboard(): HTMLCanvasElement {
  const W = 512;
  const H = 300;
  const r = mk(W, H);
  if (!r) return document.createElement('canvas');
  const { c, g } = r;
  const bg = g.createLinearGradient(0, 0, W, H);
  bg.addColorStop(0, '#efeee8');
  bg.addColorStop(0.5, '#e4e3dd');
  bg.addColorStop(1, '#edede6');
  g.fillStyle = bg;
  g.fillRect(0, 0, W, H);
  // faint ghost erasing smears
  for (let i = 0; i < 8; i++) {
    g.fillStyle = `rgba(120,130,140,${0.03 + prand(i) * 0.025})`;
    g.beginPath();
    g.ellipse(60 + prand(i * 3) * 390, 60 + prand(i * 5 + 1) * 190, 60 + prand(i * 7) * 50, 16, prand(i) * 1.2, 0, Math.PI * 2);
    g.fill();
  }
  // blue marker notes
  g.strokeStyle = '#274b86';
  g.fillStyle = '#274b86';
  g.lineWidth = 3;
  g.font = 'bold 22px "Comic Sans MS", "Segoe Print", Arial, sans-serif';
  g.textAlign = 'left';
  g.textBaseline = 'alphabetic';
  g.fillText('Q3 · LEVEL 0', 28, 46);
  g.font = '17px "Comic Sans MS", "Segoe Print", Arial, sans-serif';
  g.fillText('- check lamps 14 / 22', 34, 80);
  g.fillText('- exits: 3 open', 34, 106);
  g.fillText('- staff: ???', 34, 132);
  // chart
  g.strokeStyle = '#3b3b3b';
  g.lineWidth = 2;
  g.beginPath();
  g.moveTo(270, 208);
  g.lineTo(480, 208);
  g.moveTo(270, 208);
  g.lineTo(270, 62);
  g.stroke();
  g.strokeStyle = '#274b86';
  g.lineWidth = 3;
  g.beginPath();
  const pts: Array<[number, number]> = [[282, 186], [314, 170], [344, 176], [376, 142], [410, 128], [444, 92], [470, 100]];
  pts.forEach(([x, y], i) => (i === 0 ? g.moveTo(x, y) : g.lineTo(x, y)));
  g.stroke();
  for (const [x, y] of pts) {
    g.fillStyle = '#274b86';
    g.beginPath();
    g.arc(x, y, 3.5, 0, Math.PI * 2);
    g.fill();
  }
  g.fillStyle = '#3b3b3b';
  g.font = '12px Arial, sans-serif';
  g.fillText('WEEKS', 440, 228);
  // red marker box + arrow
  g.strokeStyle = '#a5322a';
  g.fillStyle = '#a5322a';
  g.lineWidth = 3;
  g.strokeRect(372, 234, 108, 38);
  g.font = 'bold 17px "Comic Sans MS", "Segoe Print", Arial, sans-serif';
  g.fillText('DO NOT ENTER', 380, 259);
  g.beginPath();
  g.moveTo(150, 226);
  g.quadraticCurveTo(230, 250, 300, 150);
  g.stroke();
  g.beginPath();
  g.moveTo(300, 150);
  g.lineTo(284, 160);
  g.moveTo(300, 150);
  g.lineTo(298, 168);
  g.stroke();
  // green tick list
  g.strokeStyle = '#2c7a4b';
  g.lineWidth = 3;
  for (let i = 0; i < 3; i++) {
    const y = 168 + i * 26;
    g.beginPath();
    g.moveTo(34, y);
    g.lineTo(42, y + 8);
    g.lineTo(56, y - 8);
    g.stroke();
  }
  return c;
}

function drawMonitor(): HTMLCanvasElement {
  const W = 320;
  const H = 240;
  const r = mk(W, H);
  if (!r) return document.createElement('canvas');
  const { c, g } = r;
  g.fillStyle = '#040b0a';
  g.fillRect(0, 0, W, H);
  // phosphor glow backdrop
  const gl = g.createRadialGradient(W / 2, H / 2, 20, W / 2, H / 2, 210);
  gl.addColorStop(0, 'rgba(40,150,110,0.20)');
  gl.addColorStop(1, 'rgba(0,0,0,0)');
  g.fillStyle = gl;
  g.fillRect(0, 0, W, H);
  g.fillStyle = '#7dffcf';
  g.font = 'bold 15px "Courier New", Courier, monospace';
  g.textAlign = 'left';
  g.textBaseline = 'alphabetic';
  g.shadowColor = '#3dffb0';
  g.shadowBlur = 6;
  g.fillText('BACKROOMS TERMINAL v0.3', 18, 30);
  g.fillStyle = '#39c693';
  g.fillRect(18, 38, W - 36, 1.5);
  g.fillStyle = '#8fffd8';
  g.font = '15px "Courier New", Courier, monospace';
  g.fillText('> MOUNT LEVEL 0', 18, 66);
  g.fillText('  SECTOR 07 READY.', 18, 88);
  g.fillText('> SCANNING...', 18, 110);
  g.fillText('  EXITS: 3', 18, 132);
  g.fillStyle = '#39c693';
  g.fillText('  ANOMALIES: 1', 18, 154);
  g.fillStyle = '#b9ffe6';
  g.fillRect(18, 176, 11, 17);
  g.shadowBlur = 0;
  // scanlines
  g.fillStyle = 'rgba(0,0,0,0.22)';
  for (let y = 0; y < H; y += 4) g.fillRect(0, y, W, 1.4);
  // vignette
  const vg = g.createRadialGradient(W / 2, H / 2, 90, W / 2, H / 2, 230);
  vg.addColorStop(0, 'rgba(0,0,0,0)');
  vg.addColorStop(1, 'rgba(0,0,0,0.5)');
  g.fillStyle = vg;
  g.fillRect(0, 0, W, H);
  return c;
}

function drawCan(): HTMLCanvasElement {
  const W = 128;
  const H = 256;
  const r = mk(W, H);
  if (!r) return document.createElement('canvas');
  const { c, g } = r;
  // brushed silver
  const silver = g.createLinearGradient(0, 0, W, 0);
  silver.addColorStop(0, '#7f858c');
  silver.addColorStop(0.3, '#d5dae0');
  silver.addColorStop(0.55, '#a4abb3');
  silver.addColorStop(0.8, '#e2e6ea');
  silver.addColorStop(1, '#7b828a');
  g.fillStyle = silver;
  g.fillRect(0, 0, W, H);
  // purple diagonal band
  g.fillStyle = '#4b2a7a';
  g.beginPath();
  g.moveTo(0, 150);
  g.lineTo(W, 70);
  g.lineTo(W, 140);
  g.lineTo(0, 220);
  g.closePath();
  g.fill();
  g.fillStyle = '#8c4fd0';
  g.beginPath();
  g.moveTo(0, 140);
  g.lineTo(W, 60);
  g.lineTo(W, 74);
  g.lineTo(0, 154);
  g.closePath();
  g.fill();
  // lightning bolt
  g.fillStyle = '#f2d64b';
  g.beginPath();
  g.moveTo(70, 78);
  g.lineTo(46, 132);
  g.lineTo(64, 132);
  g.lineTo(54, 176);
  g.lineTo(86, 118);
  g.lineTo(66, 118);
  g.closePath();
  g.fill();
  // wordmark
  g.save();
  g.translate(W / 2, 214);
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.font = '900 34px "Arial Black", Arial, sans-serif';
  g.lineWidth = 5;
  g.strokeStyle = '#241238';
  g.strokeText('VOLT', 0, 0);
  g.fillStyle = '#f4f1ff';
  g.fillText('VOLT', 0, 0);
  g.font = 'bold 13px Arial, sans-serif';
  g.fillStyle = '#241238';
  g.fillText('ENERGY', 0, 24);
  g.restore();
  // top/bottom rims
  const rim = g.createLinearGradient(0, 0, 0, 16);
  rim.addColorStop(0, '#6d737a');
  rim.addColorStop(1, '#c6ccd2');
  g.fillStyle = rim;
  g.fillRect(0, 0, W, 14);
  g.fillRect(0, H - 14, W, 14);
  return c;
}

function drawLabel(): HTMLCanvasElement {
  const W = 256;
  const H = 160;
  const r = mk(W, H);
  if (!r) return document.createElement('canvas');
  const { c, g } = r;
  const brass = g.createLinearGradient(0, 0, W, H);
  brass.addColorStop(0, '#9c7e3c');
  brass.addColorStop(0.45, '#c2a25a');
  brass.addColorStop(0.7, '#8d7033');
  brass.addColorStop(1, '#b1904a');
  g.fillStyle = brass;
  g.fillRect(0, 0, W, H);
  paperSpeckle(g, W, H, 23, 0.09, 340);
  g.strokeStyle = '#3a2c12';
  g.lineWidth = 4;
  g.strokeRect(8, 8, W - 16, H - 16);
  // engraved dark text
  g.fillStyle = '#20180a';
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.font = 'bold 30px Georgia, "Times New Roman", serif';
  g.fillText('MODEL 1973', W / 2, 46);
  g.font = 'bold 22px Georgia, "Times New Roman", serif';
  g.fillText('SER. 0417', W / 2, 84);
  g.font = '14px Georgia, "Times New Roman", serif';
  g.fillText('BACKROOMS MFG. CO.', W / 2, 120);
  // highlight of engraving
  g.fillStyle = 'rgba(255,240,200,0.22)';
  g.font = 'bold 30px Georgia, "Times New Roman", serif';
  g.fillText('MODEL 1973', W / 2 + 1, 48);
  // rivets
  for (const [x, y] of [[20, 20], [W - 20, 20], [20, H - 20], [W - 20, H - 20]]) {
    g.fillStyle = '#5d4a1f';
    g.beginPath();
    g.arc(x, y, 5.5, 0, Math.PI * 2);
    g.fill();
    g.fillStyle = '#d9c07a';
    g.beginPath();
    g.arc(x - 1.4, y - 1.4, 2, 0, Math.PI * 2);
    g.fill();
  }
  return c;
}

function draw(key: string): HTMLCanvasElement {
  switch (key) {
    case 'exit':
      return drawExit();
    case 'calendar':
      return drawCalendar(1989, false);
    case 'calendar_feb29':
      return drawCalendar(1990, true);
    case 'clock':
      return drawClock();
    case 'notice':
      return drawNotice();
    case 'print':
      return drawPrint();
    case 'whiteboard':
      return drawWhiteboard();
    case 'monitor':
      return drawMonitor();
    case 'can':
      return drawCan();
    case 'label':
      return drawLabel();
    default: {
      const r = mk(64, 64);
      if (!r) return document.createElement('canvas');
      r.g.fillStyle = '#808080';
      r.g.fillRect(0, 0, 64, 64);
      return r.c;
    }
  }
}

/** Cached art canvas (256-ish px) for a prop art key. */
export function getArtCanvas(key: string): HTMLCanvasElement {
  const hit = CACHE.get(key);
  if (hit) return hit;
  const c = draw(key);
  CACHE.set(key, c);
  return c;
}
