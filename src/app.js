'use strict';
/* Запуск, верхняя панель, диалоги, стартовые столы. */

/* ====================================================================
   DP100: ALIENTEK DP100, USB HID 2E3C:AF01 (WebHID).
   Протокол из ATKDP100DLL: кадр [адрес][функция][номер][длина][данные][CRC16-MODBUS, младший байт первым],
   отчёт HID 64 байта без номера отчёта. Компьютер шлёт адрес 0xFB. Ответ приходит с той же функцией;
   на запись прибор отвечает data[0] = 1.
     0x10 сведения (DevInfo 40 байт)        0x30 показания (BasicInfo 16 байт)
     0x35 группа: 1 байт [номер] = чтение, 10 байт Basic_Set = запись
          Basic_Set.index: номер | 0x20 применить к выходу, | 0x40 сохранить в группу, | 0x80 вызвать группу
     0x40 системные: пусто = чтение (SysInfo 8 байт), 8 байт = запись
   ==================================================================== */
const DP_VID = 0x2E3C, DP_PID = 0xAF01;
const DP_F = { DEV: 0x10, BASIC: 0x30, SET: 0x35, SYS: 0x40 };
/* Режим выхода из показаний (проверено на приборе): 2 = выход выключен, 1 = CV (без нагрузки), 0 = CC. */
const dpOn = L => !!L && L.mode !== 2;
const dpMode = L => !L ? '–' : L.mode === 2 ? 'выход выключен' : L.mode === 1 ? 'CV' : L.mode === 0 ? 'CC' : `режим ${L.mode}`;
const DP_ST = { 0: 'норма', 1: 'OVP', 2: 'OCP', 3: 'OPP', 4: 'OTP', 5: 'переполюсовка', 6: 'UVP' };
const dpCrc = b => { let c = 0xFFFF; for (const x of b) { c ^= x; for (let k = 0; k < 8; k++) c = c & 1 ? (c >> 1) ^ 0xA001 : c >> 1; } return c; };
const dpHex = b => [...b].map(x => x.toString(16).padStart(2, '0')).join(' ');
const DpP = {
  frame(func, data = [], seq = 0) {
    const n = data.length, f = new Uint8Array(64);
    f[0] = 0xFB; f[1] = func; f[2] = seq; f[3] = n; f.set(data, 4);
    const c = dpCrc(f.subarray(0, 4 + n)); f[4 + n] = c & 255; f[5 + n] = c >> 8;
    return f;
  },
  /* Отчёт может прийти и с лишним байтом спереди, поэтому кадр ищется по CRC. */
  parse(r) {
    for (let o = 0; o < 3 && o + 6 <= r.length; o++) {
      const n = r[o + 3];
      if (o + 6 + n > r.length) continue;
      const c = dpCrc(r.subarray(o, o + 4 + n));
      if ((c & 255) === r[o + 4 + n] && c >> 8 === r[o + 5 + n]) return { addr: r[o], func: r[o + 1], seq: r[o + 2], data: r.slice(o + 4, o + 4 + n) };
    }
    return null;
  },
};
const dpU16 = (d, k) => d[k] | d[k + 1] << 8;
function dpInfo(d) {
  if (!d || d.length < 40) return null;
  const s = a => String.fromCharCode(...a).replace(/\0.*$/s, '').trim();
  const ver = x => (x / 10).toFixed(1);
  return {
    type: s(d.subarray(0, 16)) || 'DP100', hw: dpU16(d, 16), app: dpU16(d, 18), boot: dpU16(d, 20), run: dpU16(d, 22),
    sn: dpHex(d.subarray(24, 36)).replace(/ /g, '').toUpperCase(), date: `${dpU16(d, 36)}-${String(d[38]).padStart(2, '0')}-${String(d[39]).padStart(2, '0')}`,
    fw: 'V' + ver(dpU16(d, 18)), hwv: 'V' + ver(dpU16(d, 16)),
  };
}
const dpGroupBytes = (i, g) => { const b = new Uint8Array(10), v = new DataView(b.buffer); b[0] = i; b[1] = g.on ? 1 : 0; v.setUint16(2, g.vo, true); v.setUint16(4, g.io, true); v.setUint16(6, g.ovp, true); v.setUint16(8, g.ocp, true); return b; };
const dpGroupParse = d => ({ idx: d[0] & 15, on: d[1] === 1, vo: dpU16(d, 2), io: dpU16(d, 4), ovp: dpU16(d, 6), ocp: dpU16(d, 8) });
const dpSysBytes = s => { const b = new Uint8Array(8), v = new DataView(b.buffer); v.setUint16(0, s.otp, true); v.setUint16(2, s.opp, true); b[4] = s.blk; b[5] = s.vol; b[6] = s.rep ? 1 : 0; b[7] = s.auto ? 1 : 0; return b; };
const dpSysParse = d => ({ otp: dpU16(d, 0), opp: dpU16(d, 2), blk: d[4], vol: d[5], rep: !!d[6], auto: !!d[7] });

/* Транспорт WebHID. Каждый входной отчёт — один кадр, событие 'frame'. */
class HidLink extends Emitter {
  static label = 'USB HID';
  static get available() { return !!navigator.hid; }
  static filters = [{ vendorId: DP_VID, productId: DP_PID }];
  static match(d) { return d?.vendorId === DP_VID && d?.productId === DP_PID; }
  static async pick() {
    const [d] = await navigator.hid.requestDevice({ filters: HidLink.filters });
    if (!d) { const e = new Error('cancel'); e.name = 'NotFoundError'; throw e; }
    return new HidLink(d);
  }
  constructor(dev) {
    super(); this.dev = dev; this.kind = 'usb'; this.proto = 'dp100'; this.name = 'USB HID'; this.rxBytes = 0; this.bad = 0;
    this.onRep = e => {
      const b = new Uint8Array(e.data.buffer, e.data.byteOffset, e.data.byteLength); this.rxBytes += b.length;
      const f = DpP.parse(b);
      if (f) this.emit('frame', f); else { this.bad++; this.log?.('rx?', dpHex(b.subarray(0, 24))); }
    };
    this.onGone = e => { if (e.device === this.dev && this.alive) { this.alive = false; this.emit('lost', new Error('кабель отключён')); } };
  }
  async open() {
    if (!this.dev.opened) await this.dev.open();
    this.dev.addEventListener('inputreport', this.onRep);
    navigator.hid.addEventListener('disconnect', this.onGone);
    this.alive = true;
  }
  async send(f) { this.log?.('tx', dpHex(f.subarray(0, 6 + f[3]))); await this.dev.sendReport(0, f); }
  async close() {
    this.alive = false;
    this.dev.removeEventListener('inputreport', this.onRep);
    navigator.hid?.removeEventListener('disconnect', this.onGone);
    try { await this.dev.close(); } catch { }
  }
}

/* Транспорт Wi-Fi-донгла DP100 (ESP32-S3, USB-хост в DP100): WebSocket ws://адрес/ws.
   Двоичные сообщения — те же кадры DP100, что и по USB HID (донгл пересылает их прибору и возвращает ответ),
   поэтому весь драйвер, группы, настройки и калибровка работают как по кабелю.
   Текстовые — JSON состояния донгла {"t":"st",...} раз в секунду и команды {"cmd":...}. */
class DongleLink extends Emitter {
  static label = 'Wi-Fi-донгл';
  static get available() { return typeof WebSocket !== 'undefined'; }
  static async pick() {
    const host = prompt('Адрес Wi-Fi-донгла DP100: IP или dp100.local.\nПервый запуск: подключитесь к сети DP100-Dongle (пароль dp100dongle) и введите 192.168.4.1.', store.get('dp100.dongle', 'dp100.local'));
    if (!host || !host.trim()) { const e = new Error('cancel'); e.name = 'NotFoundError'; throw e; }
    store.set('dp100.dongle', host.trim());
    return new DongleLink(host.trim());
  }
  constructor(host) {
    super(); this.host = host.replace(/^\w+:\/\//, '').replace(/\/.*$/, ''); this.kind = 'wifi'; this.proto = 'dp100';
    this.name = `Wi-Fi ${this.host}`; this.rxBytes = 0; this.bad = 0; this.st = null;
  }
  open() {
    return new Promise((res, rej) => {
      const w = this.ws = new WebSocket(`ws://${this.host}/ws`); w.binaryType = 'arraybuffer';
      const to = setTimeout(() => { try { w.close(); } catch { } rej(new Error(`Донгл ${this.host} не отвечает. Проверьте, что компьютер в той же сети.`)); }, 6000);
      w.onopen = () => { clearTimeout(to); this.alive = true; res(); };
      w.onerror = () => { if (!this.alive) { clearTimeout(to); rej(new Error(`Нет связи с донглом ${this.host}`)); } };
      /* обрыв (донгл перезагрузился, закрыл старое соединение, Wi-Fi мигнул) — переподключаемся сами, до минуты */
      w.onclose = () => { if (this.alive && this.ws === w) this.reconnect(); };
      w.onmessage = e => {
        if (typeof e.data === 'string') { try { const o = JSON.parse(e.data); if (o.t === 'st') { this.st = o; this.emit('dongle', o); } } catch { } return; }
        const b = new Uint8Array(e.data); this.rxBytes += b.length;
        const f = DpP.parse(b);
        if (f) this.emit('frame', f); else { this.bad++; this.log?.('rx?', dpHex(b.subarray(0, 24))); }
      };
    });
  }
  async reconnect() {
    if (this.recon) return; this.recon = true;
    toast('Связь с Wi-Fi-донглом оборвалась, переподключаюсь…', 'warn', 4000);
    for (let k = 0; k < 30 && !this.closed; k++) {
      await sleep(2000); if (this.closed) break;
      try { this.alive = false; await this.open(); this.recon = false; toast('Донгл снова на связи', 'ok'); return; } catch { this.alive = true; }
    }
    this.recon = false;
    if (!this.closed) { this.alive = false; this.emit('lost', new Error('Wi-Fi-донгл отключился')); }
  }
  async send(f) {
    if (this.ws?.readyState !== 1) throw new Error('Wi-Fi-донгл не на связи');
    this.log?.('tx', dpHex(f.subarray(0, 6 + f[3]))); this.ws.send(f.slice(0, 6 + f[3]));
  }
  cmd(o) { if (this.ws?.readyState === 1) this.ws.send(JSON.stringify(o)); }
  async ota(file) {
    const r = await fetch(`http://${this.host}/update`, { method: 'POST', body: file, headers: { 'Content-Type': 'application/octet-stream' } });
    const t = await r.text(); if (!r.ok) throw new Error(`Донгл отказал: ${t}`); return t;
  }
  async flashDp100(buf) { return dongleFlashDp100(this.host, buf); }
  async close() { this.closed = true; this.alive = false; const w = this.ws; this.ws = null; try { w?.close(); } catch { } }
}

/* Файл .atk DP100: заголовок 32 байта, тело зашифровано кадрами по 58 байт; проверка до отправки
   (загрузчик DP100 сам CRC не проверяет и через 10 с молчания запускает даже недописанную программу). */
function dpAtkCheck(buf) {
  const b = new Uint8Array(buf);
  if (b.length < 96) return { err: 'файл слишком короткий' };
  if (new TextDecoder().decode(b.subarray(0, 9)) !== 'ATK-DP100' || b[9] !== 0) return { err: 'это не прошивка DP100' };
  const dv = new DataView(b.buffer, b.byteOffset), FL = b[0x10], P = b[0x11], size = dv.getUint32(0x18, true);
  if (FL !== 58) return { err: 'неизвестный размер кадра шифра' };
  if (size + 32 !== b.length) return { err: 'размер в заголовке не совпадает с файлом' };
  let c = 0xFFFF; const first = new Uint8Array(8);
  for (let o = 0; o < size; o += FL) {
    const f = b.slice(32 + o, 32 + Math.min(size, o + FL)), n = f.length;
    if (P < n) { const sd = f[P]; let loc = sd; while (loc >= n) loc >>= 1; const k = f[loc]; for (let i = 0; i < n; i++) if (i !== P && i !== loc) f[i] = ((f[i] ^ k) - sd) & 255; }
    if (!o) first.set(f.subarray(0, 8));
    for (const x of f) { c ^= x; for (let j = 0; j < 8; j++) c = c & 1 ? (c >>> 1) ^ 0xA001 : c >>> 1; }
  }
  if (c !== dv.getUint16(0x16, true)) return { err: 'CRC образа не сходится — файл повреждён' };
  const v = new DataView(first.buffer), sp = v.getUint32(0, true), rv = v.getUint32(4, true);
  if (sp >>> 24 !== 0x20 || rv >>> 24 !== 0x08 || rv < 0x08005000) return { err: 'в образе нет таблицы векторов программы' };
  return { ok: true, ver: dv.getUint16(0x14, true), hw: dv.getUint16(0x12, true), size, date: `${dv.getUint16(0x1C, true)}-${String(b[0x1E]).padStart(2, '0')}-${String(b[0x1F]).padStart(2, '0')}` };
}
async function dongleFlashDp100(host, buf) {
  if (!host) throw new Error('Адрес донгла в сети неизвестен: прошивка DP100 идёт по Wi-Fi.');
  const r = await fetch(`http://${host}/dp100/flash`, { method: 'POST', body: buf, headers: { 'Content-Type': 'application/octet-stream' } });
  const t = await r.text(); if (!r.ok) throw new Error(`Донгл отказал: ${t}`); return t;
}

/* Тот же донгл по Bluetooth LE: служба Nordic UART, поток байтов в обе стороны.
   Кадры DP100 самоописывающие (длина в 4-м байте), строки JSON — от «{» до перевода строки.
   Пишем кусками по 20 байт (без расчёта на MTU), донгл собирает поток. Прошивку донгла по Bluetooth не обновляем. */
const DONGLE_NUS = '6e400001-b5a3-f393-e0a9-e50e24dcca9e', DONGLE_RX = '6e400002-b5a3-f393-e0a9-e50e24dcca9e', DONGLE_TX = '6e400003-b5a3-f393-e0a9-e50e24dcca9e';
class DongleBleLink extends Emitter {
  static label = 'Bluetooth донгла';
  static get available() { return !!navigator.bluetooth; }
  static async pick() { return new DongleBleLink(await navigator.bluetooth.requestDevice({ filters: [{ namePrefix: 'DP100' }], optionalServices: [DONGLE_NUS] })); }
  constructor(d) { super(); this.dev = d; this.kind = 'bt'; this.proto = 'dp100'; this.name = `Bluetooth ${d.name || 'DP100-Dongle'}`; this.buf = new Uint8Array(0); this.rxBytes = 0; this.bad = 0; this.st = null; this.wq = Promise.resolve(); }
  async open() {
    /* при обрыве (донгл перезагрузился или вышел из зоны) переподключаемся к тому же устройству без окна выбора */
    this.onGone = () => { if (this.alive) this.reconnect(); };
    this.dev.addEventListener('gattserverdisconnected', this.onGone);
    await this.connectGatt();
    this.alive = true;
  }
  async connectGatt() {
    const srv = await this.dev.gatt.connect(), s = await srv.getPrimaryService(DONGLE_NUS);
    this.rx = await s.getCharacteristic(DONGLE_RX); this.tx = await s.getCharacteristic(DONGLE_TX);
    if (!this.txBound) { this.txBound = true; }
    this.tx.addEventListener('characteristicvaluechanged', e => { const d = e.target.value; this.feed(new Uint8Array(d.buffer, d.byteOffset, d.byteLength)); });
    this.buf = new Uint8Array(0);
    await this.tx.startNotifications();
  }
  async reconnect() {
    if (this.recon) return; this.recon = true; this.rx = null;
    toast('Bluetooth донгла оборвался, переподключаюсь…', 'warn', 4000);
    for (let k = 0; k < 30 && this.alive; k++) {
      await sleep(2000);
      try { await this.connectGatt(); this.recon = false; toast('Донгл снова на связи', 'ok'); return; } catch { }
    }
    this.recon = false;
    if (this.alive) { this.alive = false; this.emit('lost', new Error('Bluetooth донгла отключился')); }
  }
  feed(b) {
    this.rxBytes += b.length;
    const a = new Uint8Array(this.buf.length + b.length); a.set(this.buf); a.set(b, this.buf.length); this.buf = a;
    for (; ;) {
      let k = 0; while (k < this.buf.length && this.buf[k] !== 0xFA && this.buf[k] !== 0xFB && this.buf[k] !== 0x7B) k++;
      if (k) this.buf = this.buf.slice(k);
      if (!this.buf.length) return;
      if (this.buf[0] === 0x7B) {
        const nl = this.buf.indexOf(10); if (nl < 0) { if (this.buf.length > 2000) this.buf = new Uint8Array(0); return; }
        try { const o = JSON.parse(new TextDecoder().decode(this.buf.subarray(0, nl))); if (o.t === 'st') { this.st = o; this.emit('dongle', o); } else if (o.t === 'fwrx') this.emit('fwrx', o); } catch { }
        this.buf = this.buf.slice(nl + 1); continue;
      }
      if (this.buf.length < 4) return;
      const need = 6 + this.buf[3]; if (need > 64) { this.buf = this.buf.slice(1); continue; }
      if (this.buf.length < need) return;
      const f = DpP.parse(this.buf.subarray(0, need));
      if (f) { this.emit('frame', f); this.buf = this.buf.slice(need); } else { this.bad++; this.buf = this.buf.slice(1); }
    }
  }
  write(b) {
    const p = this.wq.then(async () => { for (let o = 0; o < b.length; o += 20) await this.rx.writeValueWithoutResponse(b.subarray(o, o + 20)); });
    this.wq = p.catch(() => { }); return p;
  }
  async send(f) { if (!this.alive || !this.rx) throw new Error('Bluetooth донгла не на связи'); this.log?.('tx', dpHex(f.subarray(0, 6 + f[3]))); await this.write(f.slice(0, 6 + f[3])); }
  cmd(o) { if (this.alive && this.rx) this.write(new TextEncoder().encode(JSON.stringify(o) + '\n')).catch(() => { }); }
  async ota() { throw new Error('Прошивку донгла обновляйте по Wi-Fi: по Bluetooth это слишком медленно.'); }
  /* Файл DP100 по Bluetooth: {"cmd":"dpfw","len":N}, затем блоки по 4096 байт, каждый донгл пишет во флеш и подтверждает.
     Пока идёт приём, всё, что шлёт пульт, донгл считает файлом, поэтому опрос DP100 должен стоять (dev.paused). */
  async flashDp100(buf, onProg) {
    const b = new Uint8Array(buf), BL = 4096;
    const waitRx = (pred, ms) => new Promise((res, rej) => {
      let un = null;
      const off = () => { clearTimeout(t); un?.(); };
      const h = o => { if (o.err) { off(); rej(new Error('Донгл: ' + o.err)); } else if (pred(o)) { off(); res(o); } };
      const t = setTimeout(() => { off(); rej(new Error('Донгл не подтвердил приём по Bluetooth')); }, ms);
      un = this.on('fwrx', h);
    });
    let w0 = waitRx(o => o.got === 0, 5000);
    await this.write(new TextEncoder().encode(JSON.stringify({ cmd: 'dpfw', len: b.length }) + String.fromCharCode(10))); await w0;
    let chunk = this.fwChunk || 240;
    for (let o = 0; o < b.length; o += BL) {
      const end = Math.min(b.length, o + BL), last = end === b.length;
      const w = waitRx(x => last ? x.ok : x.got === end, 15000);
      for (let p = o; p < end;) {
        const n = Math.min(chunk, end - p);
        try { await this.rx.writeValueWithoutResponse(b.subarray(p, p + n)); p += n; }
        catch (e) { if (chunk > 20) { chunk = 20; continue; } throw e; }        // кусок больше MTU — дальше по 20 байт
      }
      this.fwChunk = chunk; onProg?.(end, b.length);
      const r = await w; if (last) return `Файл принят донглом (программа ${r.ver}), идёт прошивка DP100`;
    }
  }
  async close() { this.alive = false; this.dev.removeEventListener('gattserverdisconnected', this.onGone); try { await this.tx?.stopNotifications(); } catch { } try { this.dev.gatt.disconnect(); } catch { } }
}

/* Канал DP100: запросы строго по одному (прибор полудуплексный, так делает и DLL),
   ответ узнаётся по номеру функции. */
class Dp100Link extends Emitter {
  constructor(tr) {
    super(); this.tr = tr; this.q = Promise.resolve(); this.wait = null; this.msgs = 0; this.errors = 0;
    tr.on('frame', f => this.onFrame(f));
    tr.on('lost', e => this.emit('lost', e));
  }
  onFrame(f) {
    this.msgs++;
    const w = this.wait;
    if (w && w.func === f.func) { this.wait = null; clearTimeout(w.timer); w.res(f.data); }
    this.emit('frame', f);
  }
  request(func, data = [], { timeout = 700 } = {}) {
    const p = this.q.then(() => new Promise((res, rej) => {
      const timer = setTimeout(() => { if (this.wait?.res === res) { this.wait = null; this.errors++; rej(new TimeoutError('DP100 не ответил вовремя')); } }, timeout);
      this.wait = { func, res, rej, timer };
      this.tr.send(DpP.frame(func, data)).catch(e => { if (this.wait?.res === res) { clearTimeout(timer); this.wait = null; } this.errors++; rej(e); });
    }));
    this.q = p.catch(() => { });
    return p;
  }
  async write(func, data) { const r = await this.request(func, data); if (r[0] !== 1) throw new Error(`DP100 не принял команду 0x${func.toString(16)} (ответ ${dpHex(r)})`); }
  async close() { if (this.wait) clearTimeout(this.wait.timer); this.wait = null; try { await this.tr.close(); } catch { } }
}

/* Калибровка: на канал две прямые по наименьшим квадратам, точки [значение DP100, эталон] в В или А.
     v, i   — показания: что DP100 намерил -> что есть на самом деле (по ним же OVP и OCP, прибор сравнивает с измеренным);
     vs, is — уставка: что задано в DP100 -> что он реально выдаёт (CV держит выход чуть ниже уставки, CC — по своему датчику).
   Живой прибор, эталон EL15: I = 1,154 * показание + 0,033 А (откл. 1,8 мА); V = 1,0003 * показание + 0,010 В;
   уставка 12,000 В без своей прямой давала 11,986 В, уставка 1,000 А по прямой показаний давала около 1,02 А. */
function dpFit(pts) {
  const n = pts.length;
  if (!n) return { g: 1, o: 0, n: 0, res: 0 };
  if (n === 1) return { g: 1, o: pts[0][1] - pts[0][0], n, res: 0 };
  let sx = 0, sy = 0, sxx = 0, sxy = 0;
  for (const [x, y] of pts) { sx += x; sy += y; sxx += x * x; sxy += x * y; }
  const den = n * sxx - sx * sx;
  if (Math.abs(den) < 1e-12) return { g: 1, o: (sy - sx) / n, n, res: 0 };
  const g = (n * sxy - sx * sy) / den, o = (sy - g * sx) / n;
  return { g, o, n, res: Math.max(...pts.map(([x, y]) => Math.abs(g * x + o - y))) };
}
const DP_CAL_CH = { i: { name: 'Ток', unit: 'А', dig: 4 }, v: { name: 'Напряжение', unit: 'В', dig: 4 } };

class DP100 extends Device {
  id = 'dp100'; title = 'DP100';
  constructor(link, info) { super(link, `ALIENTEK,${info.type},${info.sn},${info.fw}`); this.info = info; }
  q() { return Promise.reject(new Error('DP100 не понимает SCPI. Управление в окнах «DP100».')); }
  w(c) { return this.q(c); }
  async start() {
    const c = this.s;
    Object.assign(c, { pollMs: store.get('dp100.poll', 100), live: null, rev: 0, grp: store.get('dp100.grp', 0), g: [], cur: null, sys: null, rate: 0, imax: [5.05, 5.4].includes(store.get('dp100.imax', 5.05)) ? store.get('dp100.imax', 5.05) : 5.4, vmax: 30.5 });
    for (const [k, name, unit] of [['vout', 'Напряжение на выходе', 'V'], ['iout', 'Ток на выходе', 'A'], ['p', 'Мощность на выходе', 'W'], ['vin', 'Напряжение на входе', 'V'],
      ['vmax', 'Наибольшее возможное на выходе', 'V'], ['t1', 'Температура 1', '°C'], ['t2', 'Температура 2', '°C'], ['v5', 'Шина 5 В', 'V']])
      Hub.define({ id: 'dp100.' + k, name, unit, dev: this.id, group: 'Источник', digits: 5 });
    this.restoreCustom();
    this.loadCal();
    this.alive = true;
    try { await this.readSys(); } catch (e) { this.fail(e); }
    try { await this.readGroups(); } catch (e) { this.fail(e); }
    /* Живую уставку прибор не отдаёт: 0x35 читает только группы из памяти. Берём активную группу как начальную. */
    c.cur = this.fromDev(c.g[c.grp] || { vo: 5000, io: 1000, ovp: 30500, ocp: 5050 });
    this.loop();
  }
  async measure() {
    const d = await this.link.request(DP_F.BASIC, []);
    if (d.length < 16) throw new Error(`DP100: короткий ответ показаний (${d.length} байт)`);
    const u = k => dpU16(d, k), c = this.s, now = performance.now();
    const L = { vin: u(0) / 1000, vraw: u(2) / 1000, iraw: u(4) / 1000, vmax: this.real('v', u(6) / 1000), t1: u(8) / 10, t2: u(10) / 10, v5: u(12) / 1000, mode: d[14], st: d[15], raw: d };
    /* Ноль прибора остаётся нулём (иначе при выключенном выходе показалось бы смещение поправки). */
    L.vout = L.vraw > 0 ? Math.max(0, this.real('v', L.vraw)) : 0;
    L.iout = L.iraw > 0 ? Math.max(0, this.real('i', L.iraw)) : 0;
    L.p = L.vout * L.iout;
    c.live = L; c.rev++;
    for (const k of ['vout', 'iout', 'p', 'vin', 'vmax', 't1', 't2', 'v5']) Hub.push('dp100.' + k, L[k], now);
    if (L.st && L.st !== c.lastSt) toast(`DP100: ${DP_ST[L.st] || 'состояние ' + L.st}`, 'bad', 6000);
    c.lastSt = L.st;
    this.emit('live');
    return L;
  }
  async loop() {
    const c = this.s; let last = performance.now(), got = 0;
    while (this.alive) {
      const t0 = performance.now();
      if (this.paused) { await sleep(300); continue; }          // идёт прошивка DP100 через донгл
      try {
        if (await this.measure()) got++;
        if (this.state !== 'ok') { this.state = 'ok'; this.emit('state'); }
        if (t0 - last >= 1000) { c.rate = got / ((t0 - last) / 1000); got = 0; last = t0; this.emit('rate'); }
        await this.pollCustom(t0).catch(() => { });
      } catch (e) { if (!this.alive) return; this.fail(e); await sleep(400); }
      if (c.pollMs > 0) await sleep(Math.max(0, c.pollMs - (performance.now() - t0)));   // 0 — следующий запрос сразу после ответа
    }
  }
  async readGroup(i) {
    const d = await this.link.request(DP_F.SET, [i & 15]);
    if (d.length < 10) throw new Error(`DP100: короткий ответ группы (${d.length} байт)`);
    const g = dpGroupParse(d); this.s.g[i & 15] = g; this.emit('set'); return g;
  }
  async readGroups() { for (let i = 0; i < 10; i++) await this.readGroup(i); }
  async readSys() { const d = await this.link.request(DP_F.SYS, []); if (d.length < 8) throw new Error(`DP100: короткий ответ настроек (${d.length} байт)`); this.s.sys = dpSysParse(d); this.emit('sys'); return this.s.sys; }
  /* ---- калибровка: хранится в браузере по серийному номеру ---- */
  get calKey() { return 'dp100.cal.' + (this.serial || 'dp100'); }
  loadCal() { const x = store.get(this.calKey, {}); this.cal = { v: x.v || [], i: x.i || [], vs: x.vs || [], is: x.is || [], on: x.on !== false }; this.fitCal(); }
  fitCal() { this.fit = { v: dpFit(this.cal.v), i: dpFit(this.cal.i), vs: dpFit(this.cal.vs), is: dpFit(this.cal.is) }; this.emit('cal'); }
  saveCal() { store.set(this.calKey, this.cal); this.fitCal(); if (this.s.cur) this.emit('set'); }
  real(ch, x) { const f = this.fit?.[ch]; return this.cal?.on && f?.n ? f.g * x + f.o : x; }   // показание DP100 -> эталон
  raw(ch, y) { const f = this.fit?.[ch]; return this.cal?.on && f?.n ? (y - f.o) / f.g : y; }  // нужный порог -> что задать DP100 (OVP, OCP)
  /* Уставка: своя прямая, если снята, иначе прямая показаний. */
  setRaw(ch, y) { const f = this.fit?.[ch + 's']; return this.cal?.on && f?.n ? (y - f.o) / f.g : this.raw(ch, y); }
  setReal(ch, x) { const f = this.fit?.[ch + 's']; return this.cal?.on && f?.n ? f.g * x + f.o : this.real(ch, x); }
  /* Уставка пользователя (настоящие мВ и мА) -> значения для прибора, и обратно. */
  toDev(g) {
    const c = this.s, r = (ch, x) => Math.round(this.raw(ch, x / 1000) * 1000), sr = (ch, x) => Math.round(this.setRaw(ch, x / 1000) * 1000), im = Math.round(c.imax * 1000);
    return { ...g, vo: clamp(sr('v', g.vo), 0, 30500), ovp: clamp(r('v', g.ovp), 0, 30500), io: clamp(sr('i', g.io), 0, im), ocp: clamp(r('i', g.ocp), 0, im + 50) };
  }
  fromDev(g) {
    const f = (ch, x) => Math.round(this.real(ch, x / 1000) * 1000), fs = (ch, x) => Math.round(this.setReal(ch, x / 1000) * 1000);
    return { ...g, vo: fs('v', g.vo), ovp: f('v', g.ovp), io: fs('i', g.io), ocp: f('i', g.ocp) };
  }
  /* Применить уставку к выходу (index | 0x20). В память группы это не пишется: для этого saveGroup (| 0x40).
     Проверено на приборе: после 0x20 с 12 В выход 11.99 В, а группа 0 в памяти осталась прежней. */
  async apply(p) {
    const c = this.s, i = c.grp, g = { ...(c.cur || this.fromDev(c.g[i] || { vo: 5000, io: 1000, ovp: 30500, ocp: 5050 })), on: dpOn(c.live), ...p };
    for (const k of ['vo', 'io', 'ovp', 'ocp']) g[k] = Math.max(0, Math.round(g[k]));
    const dg = this.toDev(g), back = this.fromDev(dg);
    for (const k of ['vo', 'io', 'ovp', 'ocp']) if (Math.abs(back[k] - g[k]) > 2) g[k] = back[k];   // уперлись в предел прибора
    await this.link.write(DP_F.SET, dpGroupBytes(i | 0x20, dg));
    c.cur = { ...g, idx: i }; this.emit('set');
  }
  /* Автокалибровка по EL15, подключённому в пульте. Возвращает { meas, set }: точки прямых показаний и уставки.
     ch 'i', фаза А: DP100 в CV держит volt В с полным пределом тока, EL15 в CC тянет шаги (А) -> показания тока;
             фаза Б: EL15 в CV 4 В, DP100 в CC с уставками = шаги (А) -> уставка тока (связка CC-источник и CV-нагрузка устойчива).
     ch 'v': вход EL15 выключен (тока нет, нет и падения на проводах), DP100 выставляет шаги (В) -> обе прямые сразу.
     Всё меряется по сырым значениям DP100; в конце вход EL15 и выход DP100 выключаются, уставка возвращается. */
  async calSweep(ch, el, steps, { volt = 5, settle = 1500, n = 8, onStep, stop } = {}) {
    const c = this.s, keep = { ...c.cur }, calOn = this.cal.on, pts = [], spts = [];
    const avg = a => a.reduce((s, x) => s + x, 0) / a.length;
    const guard = vin0 => {
      if (stop?.()) throw new Error('Прогон остановлен');
      if (!this.alive || !el.alive) throw new Error('Один из приборов отключился');
      if (c.live.st) throw new Error(`DP100: защита ${DP_ST[c.live.st] || c.live.st}`);
      if (c.live.vin < vin0 * .85) throw new Error(`Напряжение на входе DP100 просело до ${c.live.vin.toFixed(2)} В: источник не тянет`);
      if (el.s.live?.fault) throw new Error('EL15: авария ' + el.s.live.fault);
    };
    const sample = async () => {
      const a = [], b = [];
      for (let k = 0; k < n; k++) { await sleep(Math.max(150, c.pollMs, el.s.pollMs || 0)); a.push(ch === 'i' ? c.live.iraw : c.live.vraw); b.push(ch === 'i' ? el.s.live.i : el.s.live.v); }
      return [+avg(a).toFixed(5), +avg(b).toFixed(5)];
    };
    const elI = async () => { const b = []; for (let k = 0; k < n; k++) { await sleep(Math.max(150, c.pollMs, el.s.pollMs || 0)); b.push(el.s.live.i); } return +avg(b).toFixed(5); };
    const vin0 = c.live.vin, im = Math.round(c.imax * 1000);
    this.cal.on = false; this.fitCal();
    try {
      await el.input(false);
      if (ch === 'i') {
        await this.apply({ vo: volt * 1000, io: im, ocp: im + 50, on: true });
        await el.setBasic('CC', steps[0]); await sleep(800); guard(vin0);
        await el.input(true, 'CC');
        for (const x of steps) { await el.setBasic('CC', x); await sleep(settle); guard(vin0); const p = await sample(); guard(vin0); pts.push(p); onStep?.('А, показания', x, p); }
        if (volt >= 4.5) {
          await el.input(false); await el.setBasic('CV', 4); await this.apply({ vo: volt * 1000, io: Math.round(steps[0] * 1000), ocp: im + 50, on: true });
          await sleep(800); guard(vin0); await el.input(true, 'CV');
          for (const x of steps) {
            await this.apply({ io: Math.round(x * 1000) }); await sleep(settle); guard(vin0);
            if (c.live.mode !== 0) throw new Error(`DP100 не перешёл в CC на ${x} А (EL15 в CV 4 В): проверьте соединение`);
            const y = await elI(); guard(vin0); spts.push([x, y]); onStep?.('А, уставка', x, [x, y]);
          }
        }
      } else {
        for (const x of steps) { await this.apply({ vo: x * 1000, io: 500, on: true }); await sleep(settle); guard(vin0); const p = await sample(); pts.push(p); spts.push([x, p[1]]); onStep?.('В', x, p); }
      }
    } finally {
      await el.input(false).catch(() => { });
      this.cal.on = calOn; this.fitCal();
      await this.apply({ ...keep, on: false }).catch(() => { });
    }
    return { meas: pts, set: spts };
  }
  output(on) { return this.apply({ on }); }
  async saveGroup(i) { const c = this.s, g = c.cur; if (!g) return; await this.link.write(DP_F.SET, dpGroupBytes((i & 15) | 0x40, { ...this.toDev(g), on: false })); await this.readGroup(i); }
  async recallGroup(i) {
    const c = this.s; c.grp = i & 15; store.set('dp100.grp', c.grp);
    const g = c.g[c.grp] || await this.readGroup(c.grp);
    await this.link.write(DP_F.SET, dpGroupBytes(c.grp | 0x80, { ...g, on: false }));
    c.cur = this.fromDev(g); this.emit('set');
  }
  /* Цвета значений на экране DP100 (своя прошивка v9+): команда 0x51, пусто — прочитать, 6 байт RGB565 V, I, P — задать. */
  async readScreenColors() {
    const d = await this.link.request(0x51, [], { timeout: 800 });
    if (d.length < 6) throw new Error('DP100 не вернул цвета (нужна прошивка v9 и новее)');
    const c = [0, 2, 4].map(k => dpU16(d, k)); this.s.colors = c; this.emit('colors'); return c;
  }
  async setScreenColors(c) {
    const b = new Uint8Array(6); c.forEach((x, k) => { b[2 * k] = x & 255; b[2 * k + 1] = x >> 8; });
    await this.link.write(0x51, b); this.s.colors = [...c]; this.emit('colors');
  }
  async setSys(p) { const s = { ...(this.s.sys || await this.readSys()), ...p }; await this.link.write(DP_F.SYS, dpSysBytes(s)); this.s.sys = s; this.emit('sys'); }
  async stop() { this.alive = false; try { await this.link.close(); } catch { } Hub.removeDev(this.id); }
}

/* Демо: отвечает теми же кадрами, нагрузка 10 Ом. */
class SimDp100 extends Emitter {
  constructor() {
    super(); this.kind = 'sim'; this.proto = 'dp100'; this.name = 'Демо';
    const vs = [3300, 5000, 12000, 1800, 9000, 15000, 24000, 3300, 5000, 12000];
    this.g = vs.map(vo => ({ vo, io: 1000, ovp: 30500, ocp: 5050, on: false })); this.cur = 0;
    this.sys = { otp: 80, opp: 1050, blk: 4, vol: 2, rep: true, auto: false };
  }
  async open() { } async close() { }
  reply(func, data) { const f = { addr: 0xFA, func, seq: 0, data: Uint8Array.from(data) }; setTimeout(() => this.emit('frame', f), 4); }
  async send(f) {
    const func = f[1], n = f[3], d = f.subarray(4, 4 + n);
    if (func === DP_F.DEV) {
      const b = new Uint8Array(40); b.set([...'DP100'].map(c => c.charCodeAt(0))); const v = new DataView(b.buffer);
      v.setUint16(16, 14, true); v.setUint16(18, 15, true); v.setUint16(20, 10, true); b.set([0xD3, 0x40, 0x5E, 0, 0x12, 0x34, 0xAB, 0xCD, 0, 0, 0, 1], 24);
      v.setUint16(36, 2025, true); b[38] = 6; b[39] = 5; return this.reply(func, b);
    }
    if (func === DP_F.BASIC) {
      const g = this.g[this.cur], vin = 20000 + Math.round(Math.random() * 20), R = 10;
      let vo = 0, io = 0, cc = false;
      if (g.on) { vo = Math.min(g.vo, vin - 500); io = vo / R; if (io > g.io) { io = g.io; vo = io * R; cc = true; } }
      vo = Math.max(0, Math.round(vo + (g.on ? Math.random() * 4 - 2 : 0))); io = Math.max(0, Math.round(io + (g.on ? Math.random() * 2 - 1 : 0)));
      const b = new Uint8Array(16), v = new DataView(b.buffer);
      v.setUint16(0, vin, true); v.setUint16(2, vo, true); v.setUint16(4, io, true); v.setUint16(6, vin - 500, true);
      v.setUint16(8, 285 + Math.round(io / 50), true); v.setUint16(10, 300 + Math.round(io / 40), true); v.setUint16(12, 5010, true);
      b[14] = g.on ? (cc ? 0 : 1) : 2; b[15] = 0; return this.reply(func, b);
    }
    if (func === DP_F.SET) {
      if (n === 1) { const i = d[0] & 15; return this.reply(func, dpGroupBytes(i, this.g[i])); }
      const p = dpGroupParse(d), i = p.idx;
      if (d[0] & 0x80) this.cur = i;
      else if (d[0] & 0x40) this.g[i] = { ...p, on: false };
      else { this.cur = i; this.g[i] = p; }
      return this.reply(func, [1]);
    }
    if (func === 0x51) {                                   // цвета экрана (прошивка v9)
      this.col ??= [0xFFE0, 0x06E0, 0xF81F];
      if (n === 6) { this.col = [0, 2, 4].map(k => dpU16(d, k)); return this.reply(func, [1]); }
      return this.reply(func, this.col.flatMap(x => [x & 255, x >> 8]));
    }
    if (func === DP_F.SYS) {
      if (!n) return this.reply(func, dpSysBytes(this.sys));
      this.sys = dpSysParse(d); return this.reply(func, [1]);
    }
  }
}

/* ---------- Окно: источник ---------- */
const dpf = (v, d) => Number.isFinite(v) ? v.toFixed(d) : '–';
WM.define('dp100-main', {
  title: 'DP100: источник', dev: 'dp100', devName: 'DP100', w: 560, h: 600,
  make(win, dev, cfg) {
    const c = dev.s;
    const cells = {}, big = h('div', { class: 'c2-big' });
    for (const [k, n] of [['v', 'Напряжение'], ['i', 'Ток'], ['p', 'Мощность']]) { cells[k] = h('b', { class: 'digits' }); big.append(h('div', { class: 'c2-cell' }, h('span', { text: n }), cells[k])); }
    const stats = elStat([['vin', 'Вход'], ['vmax', 'Макс. на выходе'], ['t1', 'Температура 1'], ['t2', 'Температура 2'], ['v5', 'Шина 5 В'], ['mode', 'Режим'], ['st', 'Состояние'], ['rate', 'Опрос']]);
    const stChip = h('span', { class: 'chip' }), grpChip = h('span', { class: 'chip' });
    const g = () => c.cur || c.g[c.grp] || { vo: 0, io: 0, ovp: 30500, ocp: 5050 };
    const vIn = elIn('', v => { if (v >= 0) dev.apply({ vo: v * 1000 }).catch(errToast); }, { min: 0, max: 30, step: .01, label: 'Напряжение, В', w: 100 });
    const iIn = elIn('', v => { if (v >= 0) dev.apply({ io: v * 1000 }).catch(errToast); }, { min: 0, max: c.imax, step: .001, label: 'Ток, А', w: 100 });
    const ovpIn = elIn('', v => { if (v >= 0) dev.apply({ ovp: v * 1000 }).catch(errToast); }, { min: 0, max: 30.5, step: .01, label: 'OVP, В', w: 90 });
    const ocpIn = elIn('', v => { if (v >= 0) dev.apply({ ocp: v * 1000 }).catch(errToast); }, { min: 0, max: c.imax + .05, step: .001, label: 'OCP, А', w: 90 });
    const fill = () => {
      const x = g();
      if (document.activeElement !== vIn) vIn.value = (x.vo / 1000).toFixed(2);
      if (document.activeElement !== iIn) iIn.value = (x.io / 1000).toFixed(3);
      if (document.activeElement !== ovpIn) ovpIn.value = (x.ovp / 1000).toFixed(2);
      if (document.activeElement !== ocpIn) ocpIn.value = (x.ocp / 1000).toFixed(3);
      iIn.max = c.imax; ocpIn.max = c.imax + .05;
      grpChip.textContent = `Уставка ${dpf(x.vo / 1000, 2)} В, ${dpf(x.io / 1000, 3)} А · группа ${c.grp}`;
      
    };
    const onBtn = h('button', { class: 'btn primary el-on', onclick: () => dev.output(!dpOn(c.live)).catch(errToast) });
    const grpSeg = seg([...Array(10).keys()].map(i => [i, String(i), `Группа ${i}`]), c.grp, i => dev.recallGroup(+i).catch(errToast), 'Группа');
    const presets = h('div', { class: 'row wrap' }, ...[1.8, 3.3, 5, 9, 12, 15, 20, 24].map(v => h('button', { class: 'tbtn', onclick: () => dev.apply({ vo: v * 1000 }).catch(errToast) }, `${String(v).replace('.', ',')} В`)));
    const imax = select([[5.05, 'до 5 А (заводская)'], [5.4, 'до 5,4 А (своя прошивка, предел платы)']], c.imax, v => { c.imax = +v; store.set('dp100.imax', c.imax); fill(); }, 'Предел тока в окне');
    win.body.append(h('div', { class: 'col pad scroll' },
      h('div', { class: 'row wrap' }, grpChip, stChip), big, stats,
      h('div', { class: 'row wrap' }, elField('Напряжение', vIn, 'В'), elField('Ток', iIn, 'А'), onBtn), presets,
      h('div', { class: 'row wrap' }, elField('OVP', ovpIn, 'В'), elField('OCP', ocpIn, 'А')),
      field('Группа (вызов из памяти прибора)', grpSeg),
      h('div', { class: 'row wrap' }, h('button', { class: 'btn', onclick: () => dev.saveGroup(c.grp).then(() => toast(`Группа ${c.grp} сохранена в приборе`, 'ok')).catch(errToast) }, 'Сохранить в группу'),
        h('button', { class: 'btn', onclick: () => dev.readGroups().catch(errToast) }, 'Перечитать группы'), field('Предел тока', imax),
          field('Опрос', select([[0, 'максимум'], [5, '200 раз/с'], [10, '100 раз/с'], [20, '50 раз/с'], [50, '20 раз/с'], [100, '10 раз/с'], [200, '5 раз/с'], [500, '2 раза/с'], [1000, '1 раз/с']], c.pollMs, v => { c.pollMs = +v; store.set('dp100.poll', c.pollMs); }, 'Частота опроса DP100'))),
      h('p', { class: 'note', text: 'Изменения сразу уходят в прибор и применяются к выходу. Ток выше 5 А принимает только своя прошивка с поднятым пределом; реальный ток всё равно ограничен трактом измерения.' })));
    fill();
    win.sub(dev, 'set', () => { grpSeg.set(c.grp); fill(); });
    let rev = -1;
    return {
      tick() {
        const L = c.live; if (!L || rev === c.rev) return; rev = c.rev;
        cells.v.textContent = dpf(L.vout, 3) + ' V'; cells.i.textContent = dpf(L.iout, 3) + ' A'; cells.p.textContent = dpf(L.p, 2) + ' W';
        const s = stats.cells;
        s.vin.textContent = dpf(L.vin, 2) + ' В'; s.vmax.textContent = dpf(L.vmax, 2) + ' В'; s.t1.textContent = dpf(L.t1, 1) + ' °C'; s.t2.textContent = dpf(L.t2, 1) + ' °C';
        s.v5.textContent = dpf(L.v5, 2) + ' В'; s.mode.textContent = dpMode(L);
        onBtn.textContent = dpOn(L) ? 'Выключить выход' : 'Включить выход'; onBtn.classList.toggle('danger', dpOn(L)); s.st.textContent = DP_ST[L.st] || String(L.st); s.rate.textContent = c.rate.toFixed(1) + '/с';
        stChip.textContent = L.st ? `Защита: ${DP_ST[L.st] || L.st}` : 'Норма'; stChip.classList.toggle('bad', !!L.st);
      },
    };
  },
});

/* ---------- Окно: защиты и настройки прибора ---------- */
WM.define('dp100-sys', {
  title: 'DP100: защиты и настройки', dev: 'dp100', devName: 'DP100', w: 520, h: 520,
  make(win, dev) {
    const c = dev.s, box = h('div', { class: 'col pad scroll' });
    /* цвета экрана DP100: RGB565 в приборе, палитра RGB888 в пульте */
    const to565 = hex => { const v = parseInt(hex.slice(1), 16); return ((v >> 19 & 31) << 11) | ((v >> 10 & 63) << 5) | (v >> 3 & 31); };
    const to888 = c5 => { const r = c5 >> 11 & 31, g = c5 >> 5 & 63, b = c5 & 31; return '#' + [r << 3 | r >> 2, g << 2 | g >> 4, b << 3 | b >> 2].map(x => x.toString(16).padStart(2, '0')).join(''); };
    const CN = [['Напряжение', 0], ['Ток', 1], ['Мощность', 2]];
    const colIn = CN.map(([name]) => h('input', { type: 'color', 'aria-label': `Цвет на экране DP100: ${name}` }));
    let colT;
    const sendCols = () => { clearTimeout(colT); colT = setTimeout(() => dev.setScreenColors(colIn.map(x => to565(x.value))).catch(errToast), 200); };
    colIn.forEach(x => x.addEventListener('input', sendCols));
    const colNote = h('span', { class: 'note' });
    const colBox = h('div', { class: 'col' }, h('h4', { text: 'Цвета значений на экране DP100' }),
      h('div', { class: 'row wrap' }, ...CN.map(([name, k]) => field(name, colIn[k])),
        h('button', { class: 'btn', onclick: () => { [0xFFE0, 0x06E0, 0xF81F].forEach((v, k) => colIn[k].value = to888(v)); sendCols(); } }, 'Заводские'),
        h('button', { class: 'btn', onclick: () => { [0x54C6F0, 0xF0A63A, 0xF27BB5].forEach((v, k) => colIn[k].value = '#' + v.toString(16).padStart(6, '0')); sendCols(); } }, 'Как в пульте')),
      colNote);
    const fillCols = () => { if (c.colors) { c.colors.forEach((v, k) => colIn[k].value = to888(v)); colNote.textContent = 'Цвета сохраняются в DP100 и действуют после выключения. Экран DP100 обновит подписи единиц при следующей полной перерисовке (например, выход из меню).'; } };
    dev.readScreenColors().then(fillCols).catch(() => { colNote.textContent = 'Цвета экрана меняются только с прошивкой DP100 v9 и новее.'; colIn.forEach(x => x.disabled = true); });
    win.sub(dev, 'colors', fillCols);
    const draw = () => {
      const s = c.sys;
      if (!s) { box.replaceChildren(h('p', { class: 'note', text: 'Настройки ещё не прочитаны.' }), h('button', { class: 'btn', onclick: () => dev.readSys().catch(errToast) }, 'Прочитать')); return; }
      const num = (k, lab, unit, o) => elField(lab, elIn(s[k], v => { if (Number.isFinite(v)) dev.setSys({ [k]: Math.round(v) }).catch(errToast); }, o), unit);
      box.replaceChildren(
        h('div', { class: 'row wrap' }, num('otp', 'OTP', '°C', { min: 0, max: 120, step: 1, label: 'OTP, °C' }),
          elField('OPP', elIn(s.opp / 10, v => { if (Number.isFinite(v) && v >= 0) dev.setSys({ opp: Math.round(v * 10) }).catch(errToast); }, { min: 0, max: 6553, step: .1, label: 'OPP, Вт' }), 'Вт')),
        h('div', { class: 'row wrap' }, num('blk', 'Яркость', '', { min: 0, max: 10, step: 1, label: 'Яркость' }), num('vol', 'Громкость', '', { min: 0, max: 10, step: 1, label: 'Громкость' })),
        h('div', { class: 'row wrap' }, toggle('Защита от переполюсовки', s.rep, v => dev.setSys({ rep: v }).catch(errToast)), toggle('Выход после включения', s.auto, v => dev.setSys({ auto: v }).catch(errToast))),
        h('div', { class: 'row wrap' }, h('button', { class: 'btn', onclick: () => dev.readSys().catch(errToast) }, 'Перечитать'),
          h('span', { class: 'note', text: `Прошивка ${dev.info.fw}, плата ${dev.info.hwv}, загрузчик ${(dev.info.boot / 10).toFixed(1)}, серийный ${dev.info.sn}, сборка ${dev.info.date}` })),
        h('p', { class: 'note', text: 'OPP прибор хранит в десятых долях ватта (заводское 105,0 Вт). Предел OPP внутри прошивки может быть ниже введённого: прибор примет или откажет.' }),
        colBox);
    };
    draw(); win.body.append(box);
    win.sub(dev, 'sys', draw);
    return {};
  },
});

/* ---------- Окно: Wi-Fi-донгл (экран 0,96", microSD, Wi-Fi, прошивка донгла) ---------- */
WM.define('dp100-dongle', {
  title: 'DP100: донгл (Wi-Fi и Bluetooth)', dev: 'dp100', devName: 'DP100', w: 560, h: 560,
  make(win, dev) {
    const tr = dev.link?.tr, box = h('div', { class: 'col pad scroll' });
    if (!(tr instanceof DongleLink || tr instanceof DongleBleLink)) {
      box.append(h('p', { class: 'note', text: 'DP100 подключён не через Wi-Fi-донгл. Подключите его карточкой «DP100 через Wi-Fi-донгл» или «DP100 через донгл по Bluetooth» в окне подключения, тогда здесь появятся настройки донгла.' }));
      win.body.append(box); return {};
    }
    const MAD = [[0x68, 'горизонтально, BGR'], [0xA8, 'горизонтально, перевёрнуто, BGR'], [0x60, 'горизонтально, RGB'], [0xA0, 'горизонтально, перевёрнуто, RGB']];
    const info = h('div', { class: 'grid' }), spd = h('div'), bri = h('div'), sdRow = h('div', { class: 'row wrap' });
    let lastSpeeds = '', lastBri = '';
    const blPin = elIn('', null, { min: -1, max: 48, step: 1, label: 'Вывод подсветки', w: 60 });
    const COLS = [['v', 'Напряжение'], ['i', 'Ток'], ['p', 'Мощность'], ['t', 'Температура']];
    const colIn = Object.fromEntries(COLS.map(([k, name]) => [k, h('input', { type: 'color', 'aria-label': `Цвет: ${name}`, oninput: e => { clearTimeout(colIn._t); colIn._t = setTimeout(() => tr.cmd({ cmd: 'colors', [k]: e.target.value.toUpperCase() }), 150); } })]));
    const lcdMad = select(MAD.map(([v, t]) => [v, t]), 0x68, v => tr.cmd({ cmd: 'lcd', mad: +v }), 'Ориентация экрана');
    const lcdX = elIn(1, v => { if (Number.isFinite(v)) tr.cmd({ cmd: 'lcd', x: Math.round(v) }); }, { min: -40, max: 60, step: 1, label: 'Сдвиг X', w: 60 });
    const lcdY = elIn(26, v => { if (Number.isFinite(v)) tr.cmd({ cmd: 'lcd', y: Math.round(v) }); }, { min: -40, max: 60, step: 1, label: 'Сдвиг Y', w: 60 });
    const lcdInv = toggle('Инверсия цветов', true, v => tr.cmd({ cmd: 'lcd', inv: v }));
    const ssid = h('input', { placeholder: 'Имя сети', 'aria-label': 'Имя сети Wi-Fi' }), pass = h('input', { type: 'password', placeholder: 'Пароль', 'aria-label': 'Пароль Wi-Fi' });
    const file = h('input', { type: 'file', accept: '.bin', 'aria-label': 'Файл прошивки донгла' });
    const otaNote = h('span', { class: 'note' });
    const dpFile = h('input', { type: 'file', accept: '.atk', 'aria-label': 'Файл прошивки DP100' });
    const dpNote = h('div', { class: 'note' }), dpBar = h('progress', { max: 100, value: 0, hidden: true, style: 'width:100%' });
    let dpBusy = false;
    const drawFw = fw => {
      if (!fw) return;
      const S = { recv: 'приём файла донглом по Bluetooth', queued: 'в очереди', loader: 'переход DP100 в загрузчик', send: 'передача', finish: 'завершение', boot: 'запуск программы DP100', done: 'готово', fail: 'ошибка' };
      dpBar.hidden = !['recv', 'loader', 'send', 'finish', 'boot'].includes(fw.state); dpBar.value = fw.pct;
      dpNote.textContent = fw.state === 'done' ? `Прошито: DP100 работает, версия программы ${fw.cur_app} (${fw.total} байт).`
        : fw.state === 'fail' ? `Не прошито: ${fw.msg}. Если экран DP100 тёмный — повторите прошивку; DP100 ждёт в загрузчике.`
          : `${S[fw.state] || fw.state}${['send', 'recv'].includes(fw.state) ? ` ${fw.pct} % (${fw.sent} из ${fw.total} байт)` : ''}${fw.attempt > 1 ? `, попытка ${fw.attempt}` : ''}`;
      if (dpBusy && (fw.state === 'done' || fw.state === 'fail')) {
        dpBusy = false; dev.paused = false;
        if (fw.state === 'done') toast('DP100 прошит', 'ok'); else errToast(new Error('Прошивка DP100: ' + fw.msg));
        if (fw.state === 'done') dev.readScreenColors?.().catch(() => { });
      }
    };
    const kv = (k, v) => [h('span', { class: 'note', text: k }), h('span', { class: 'num', text: v })];
    const draw = st => {
      if (!st) return;
      info.replaceChildren(
        ...kv('Прошивка донгла', st.fw), ...kv('Связь с пультом', tr instanceof DongleBleLink ? 'Bluetooth LE' : 'Wi-Fi'), ...kv('Сеть', st.ap ? 'своя точка DP100-Dongle' : st.ssid ? `${st.ssid} (${st.rssi} дБм)` : '—'), ...kv('Адрес', `${st.ip || '—'} · dp100.local`),
        ...kv('DP100 по USB', st.usb ? (st.valid ? 'на связи' : 'нет данных') : 'не подключён (USB Mode: SLAVE)'),
        ...kv('Опросы / сбои', `${st.polls} / ${st.fails}`), ...kv('Обмен с DP100', st.stage != null ? `шаг ${st.stage}, ${st.stage_age} мс${st.last_stuck ? ' · было зависание на шаге ' + st.last_stuck : ''}` : '—'), ...kv('Работает', `${Math.floor(st.uptime / 60)} мин`));
      const key = (st.speeds || []).join();
      if (key !== lastSpeeds) { lastSpeeds = key; spd.replaceChildren(seg(st.speeds.map((n, k) => [k, n]), st.speed, v => tr.cmd({ cmd: 'speed', v: +v }), 'Скорость графика')); }
      else spd.firstChild?.set?.(st.speed);
      const bk = (st.brights || []).join();
      if (bk && bk !== lastBri) { lastBri = bk; bri.replaceChildren(seg(st.brights.map((p, k) => [k, p + ' %']), st.bright, v => tr.cmd({ cmd: 'bright', v: +v }), 'Яркость экрана')); }
      else bri.firstChild?.set?.(st.bright);
      if (document.activeElement !== blPin && st.blpin != null) blPin.value = st.blpin;
      if (st.colors) for (const [k] of COLS) if (document.activeElement !== colIn[k] && st.colors[k]) colIn[k].value = st.colors[k].toLowerCase();
      const sd = st.sd || {};
      sdRow.replaceChildren(sd.card
        ? toggle('Запись на SD', sd.log, v => tr.cmd({ cmd: 'sdlog', on: v }))
        : h('span', { class: 'note', text: 'Карты microSD нет' }),
        sd.card ? h('span', { class: 'note', text: `${sd.log ? 'файл DP100/' + sd.file + ', строк ' + sd.lines : 'запись выключена'} · свободно ${sd.free_mb} из ${sd.total_mb} МБ` }) : null);
      if (st.lcd && document.activeElement?.closest?.('.dongle-lcd') == null) {
        lcdMad.value = st.lcd.mad; lcdX.value = st.lcd.x; lcdY.value = st.lcd.y; lcdInv.set(st.lcd.inv);
      }
    };
    box.append(
      info,
      h('h4', { text: 'График на экране донгла' }), spd,
      h('p', { class: 'note', text: 'Кнопка BOOT на донгле: коротко — следующая скорость, дважды — яркость, долго — адрес в сети, 4 с — запись на SD.' }),
      h('h4', { text: 'microSD' }), sdRow,
      h('h4', { text: 'Цвета на экране донгла' }),
      h('div', { class: 'row wrap' }, ...COLS.map(([k, name]) => field(name, colIn[k])),
        h('button', { class: 'btn', onclick: () => tr.cmd({ cmd: 'colors', v: '#54C6F0', i: '#F0A63A', p: '#F27BB5', t: '#A8B8C3' }) }, 'Как было')),
      h('h4', { text: 'Яркость экрана' }), bri,
      h('p', { class: 'note', text: 'Подсветка этой платы припаяна к 3,3 В, поэтому яркость меняется приглушением цветов. Если подсветку переделать на вывод ESP32 (через транзистор), укажите его номер — будет настоящий ШИМ. −1 — без вывода. Двойное нажатие BOOT тоже меняет яркость.' }),
      h('div', { class: 'row wrap' }, field('Вывод подсветки', blPin), h('button', { class: 'btn', onclick: async () => {
        const v = Math.round(parseFloat(blPin.value)); if (!Number.isFinite(v)) return toast('Номер вывода: целое число, −1 — без вывода', 'warn');
        if (!await (typeof c2Ask === 'function' ? c2Ask : async t => confirm(t))(`Донгл запомнит вывод подсветки ${v} и перезагрузится. Указывайте только вывод, к которому действительно подключена подсветка.`)) return;
        tr.cmd({ cmd: 'blpin', v });
      } }, 'Сохранить')),
      h('h4', { text: 'Экран' }), h('div', { class: 'row wrap dongle-lcd' }, field('Ориентация', lcdMad), field('Сдвиг X', lcdX), field('Сдвиг Y', lcdY), lcdInv),
      h('p', { class: 'note', text: 'Если картинка смещена, с полосой по краю или в негативе — подберите сдвиг и инверсию; донгл запоминает их.' }),
      h('h4', { text: 'Wi-Fi' }), h('div', { class: 'row wrap' }, ssid, pass, h('button', { class: 'btn', onclick: async () => {
        if (!ssid.value.trim()) return toast('Введите имя сети', 'warn');
        if (!await (typeof c2Ask === 'function' ? c2Ask : async t => confirm(t))(`Донгл подключится к сети «${ssid.value.trim()}» и перезагрузится. Если сеть не найдётся, через полминуты он снова поднимет свою точку DP100-Dongle.`)) return;
        tr.cmd({ cmd: 'wifi', ssid: ssid.value.trim(), pass: pass.value });
      } }, 'Сохранить и перезагрузить')),
      h('h4', { text: 'Прошивка DP100' }),
      h('p', { class: 'note', text: 'Файл .atk уходит на донгл по Wi-Fi или по Bluetooth (смотря как подключён пульт; по Bluetooth передача около полуминуты), дальше донгл сам прошивает DP100 по USB (около 15 с). Пока идёт прошивка, не трогайте DP100 и не отключайте донгл. Пульт заранее проверяет файл: заголовок, размер и контрольную сумму образа.' }),
      h('div', { class: 'row wrap' }, dpFile, h('button', { class: 'btn', onclick: async () => {
        const f = dpFile.files?.[0]; if (!f) return toast('Выберите файл прошивки DP100 (.atk)', 'warn');
        const buf = await f.arrayBuffer(), chk = dpAtkCheck(buf);
        if (!chk.ok) { dpNote.textContent = `Файл не годится: ${chk.err}`; return toast(dpNote.textContent, 'warn'); }
        if (!await (typeof c2Ask === 'function' ? c2Ask : async t => confirm(t))(`Прошить DP100 файлом «${f.name}» (программа ${chk.ver}, ${chk.size} байт, ${chk.date})? Выход DP100 выключится, DP100 перезагрузится. Около минуты не трогайте его и не вынимайте донгл.`)) return;
        try {
          if (dev.s?.live && dev.s.live.mode !== 2) await dev.output(false).catch(() => { });
          dev.paused = true; dpBusy = true; dpNote.textContent = 'Загрузка файла на донгл…';
          if (tr instanceof DongleBleLink) await sleep(900);                   // дождаться ответа на последний опрос
          dpNote.textContent = await tr.flashDp100(buf, (n, t) => { dpBar.hidden = false; dpBar.value = Math.round(n * 100 / t); dpNote.textContent = `Передача файла на донгл по Bluetooth: ${Math.round(n / 1024)} из ${Math.round(t / 1024)} КБ`; });
        } catch (e) { dpBusy = false; dev.paused = false; dpNote.textContent = e.message; errToast(e); }
      } }, 'Прошить DP100'), dpBar, dpNote),
      h('h4', { text: 'Прошивка донгла' }), h('div', { class: 'row wrap' }, file, h('button', { class: 'btn', onclick: async () => {
        const f = file.files?.[0]; if (!f) return toast('Выберите файл dp100_dongle.bin', 'warn');
        otaNote.textContent = `Загрузка ${(f.size / 1024).toFixed(0)} КБ…`;
        try { otaNote.textContent = await tr.ota(f) + '. Донгл перезагрузится, подключитесь заново.'; } catch (e) { otaNote.textContent = e.message; errToast(e); }
      } }, 'Обновить по Wi-Fi'), otaNote),
      h('div', { class: 'row wrap' }, h('button', { class: 'btn', onclick: () => tr.cmd({ cmd: 'reboot' }) }, 'Перезагрузить донгл')));
    draw(tr.st); drawFw(tr.st?.dpfw);
    win.body.append(box);
    win.sub(tr, 'dongle', draw);
    win.sub(tr, 'dongle', st => drawFw(st.dpfw));
    return {};
  },
});

/* ---------- Окно: калибровка по эталону ---------- */
WM.define('dp100-cal', {
  title: 'DP100: калибровка', dev: 'dp100', devName: 'DP100', w: 620, h: 640,
  make(win, dev, cfg) {
    const c = dev.s; cfg.ch ??= 'i';
    const ask = typeof c2Ask === 'function' ? c2Ask : async t => confirm(t);
    const stack = () => h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } });
    const fitNote = h('div', { class: 'note' }), table = stack(), prog = h('div', { class: 'note' });
    const onT = toggle('Поправка включена', dev.cal.on, v => { dev.cal.on = v; dev.saveCal(); });
    const chSeg = seg([['i', 'Ток'], ['v', 'Напряжение']], cfg.ch, v => { cfg.ch = v; WM.save(); draw(); }, 'Канал');
    const rawIn = elIn('', null, { step: .0001, label: 'Показание DP100', w: 100 }), refIn = elIn('', null, { step: .0001, label: 'Эталон', w: 100 });
    const grab = h('button', { class: 'btn', onclick: async () => {
      const a = []; for (let k = 0; k < 8; k++) { await sleep(Math.max(150, c.pollMs)); a.push(cfg.ch === 'i' ? c.live.iraw : c.live.vraw); }
      rawIn.value = (a.reduce((s, x) => s + x, 0) / a.length).toFixed(4);
    } }, 'Взять с DP100');
    const add = h('button', { class: 'btn', onclick: () => {
      const x = parseFloat(String(rawIn.value).replace(',', '.')), y = parseFloat(String(refIn.value).replace(',', '.'));
      if (!Number.isFinite(x) || !Number.isFinite(y)) return toast('Нужны оба числа: показание DP100 и эталон', 'warn');
      const key = cfg.ch + (kindSeg.dataset.v === 'set' ? 's' : ''); dev.cal[key].push([x, y]); dev.cal[key].sort((a, b) => a[0] - b[0]); dev.saveCal(); draw();
    } }, 'Добавить точку');
    /* Хранилище браузера своё у каждого адреса страницы (файл, localhost:порт), поэтому калибровку можно перенести файлом. */
    const fileIn = h('input', { type: 'file', accept: '.json', hidden: true, onchange: async e => {
      try {
        const x = JSON.parse(await e.target.files[0].text()), ok = a => Array.isArray(a) && a.every(p => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite));
        if (!['v', 'i', 'vs', 'is'].some(k => ok(x[k]) && x[k].length)) throw 0;
        if (x.serial && x.serial !== dev.serial && !await ask(`Калибровка снята на DP100 ${x.serial}, а подключён ${dev.serial}. Всё равно загрузить?`)) return;
        for (const k of ['v', 'i', 'vs', 'is']) dev.cal[k] = ok(x[k]) ? x[k] : [];
        dev.cal.on = x.on !== false; dev.saveCal(); draw(); toast('Калибровка DP100 загружена', 'ok');
      } catch { toast('Это не файл калибровки DP100', 'bad'); } finally { e.target.value = ''; }
    } });
    const kindSeg = seg([['meas', 'Показание'], ['set', 'Уставка']], 'meas', v => { kindSeg.dataset.v = v; }, 'Что это за точка'); kindSeg.dataset.v = 'meas';
    const els = () => Devices.list.filter(d => d.id === 'el15');
    const elInfo = h('span', { class: 'note' });
    const stepsIn = h('input', { 'aria-label': 'Шаги', style: { width: '220px' } }), voltIn = elIn(5, null, { min: 1, max: 20, step: .5, label: 'Напряжение DP100 при прогоне тока', w: 70 });
    let stopFlag = false, running = false;
    const runBtn = h('button', { class: 'btn primary', onclick: async () => {
      if (running) { stopFlag = true; return; }
      const el = els()[0]; if (!el) return toast('В пульте нет EL15: подключите его (COM-порт) и запустите снова', 'warn', 7000);
      const ch = cfg.ch, steps = stepsIn.value.split(/[;\s]+/).map(x => parseFloat(x.replace(',', '.'))).filter(x => Number.isFinite(x) && x > 0);
      if (steps.length < 2) return toast('Нужно хотя бы два шага', 'warn');
      const volt = parseFloat(voltIn.value) || 5, maxI = Math.max(...steps);
      if (ch === 'v' && steps.some(x => x > (c.live?.vmax || 0) - .3)) return toast(`Шаг выше возможного на выходе (${dpf(c.live?.vmax, 2)} В при текущем входе)`, 'warn', 7000);
      const txt = ch === 'i'
        ? `Выход DP100 включится на ${volt} В, EL15 будет тянуть ток до ${maxI} А (до ${(volt * maxI).toFixed(0)} Вт). Выход DP100 должен быть подключён к входу EL15, а источник на входе DP100 должен выдержать эту мощность. Продолжить?`
        : `Выход DP100 включится и пройдёт напряжения ${steps.join(', ')} В, вход EL15 будет выключен. Выход DP100 должен быть подключён к входу EL15. Продолжить?`;
      if (!await ask(txt)) return;
      if (el.demo && !await ask('EL15 в пульте — демо, точки будут бессмысленными. Всё равно прогнать?')) return;
      running = true; stopFlag = false; runBtn.textContent = 'Остановить'; prog.textContent = 'Прогон...';
      const got = [];
      try {
        const total = ch === 'i' && volt >= 4.5 ? steps.length * 2 : steps.length;
        const r = await dev.calSweep(ch, el, steps, { volt, stop: () => stopFlag, onStep: (what, x, p) => { got.push(p); prog.textContent = `Шаг ${got.length} из ${total} (${what}): задано ${x}, DP100 ${p[0]}, эталон ${p[1]}`; } });
        dev.cal[ch] = r.meas.sort((a, b) => a[0] - b[0]);
        if (r.set.length) dev.cal[ch + 's'] = r.set.sort((a, b) => a[0] - b[0]);
        dev.saveCal(); draw();
        prog.textContent = `Готово: ${r.meas.length} точек показаний${r.set.length ? ` и ${r.set.length} точек уставки` : ''}, выход DP100 и вход EL15 выключены.`;
      } catch (e) {
        prog.textContent = `Прервано: ${e.message}. Выход DP100 и вход EL15 выключены.` + (got.length ? ` Снятые точки (${got.length}) не сохранены.` : '');
        toast(e.message, 'bad', 7000);
      } finally { running = false; runBtn.textContent = 'Прогнать по EL15'; }
    } }, 'Прогнать по EL15');
    const fitText = (f, k, what) => !f.n ? `${what}: точек нет, поправки нет.`
      : f.n === 1 ? `${what}: одна точка, только сдвиг ${f.o >= 0 ? '+' : ''}${f.o.toFixed(4)} ${k.unit}.`
        : `${what}: настоящее = ${f.g.toFixed(5)} × DP100 ${f.o >= 0 ? '+' : '−'} ${Math.abs(f.o).toFixed(4)} ${k.unit}; точек ${f.n}, наибольшее отклонение ${(f.res * 1000).toFixed(1)} м${k.unit}.`;
    const ptsTable = (key, k, head) => {
      const f = dev.fit[key], pts = dev.cal[key];
      const box = stack(); box.append(h('div', { class: 'row', style: { fontWeight: 600 } }, h('span', { style: { width: '110px' }, text: head }), h('span', { style: { width: '110px' }, text: 'Эталон' }), h('span', { style: { width: '120px' }, text: 'После поправки' })),
        ...pts.map((p, j) => h('div', { class: 'row' },
          h('span', { class: 'digits', style: { width: '110px' }, text: p[0].toFixed(k.dig) }), h('span', { class: 'digits', style: { width: '110px' }, text: p[1].toFixed(k.dig) }),
          h('span', { class: 'digits', style: { width: '120px' }, text: f.n ? `${((f.g * p[0] + f.o - p[1]) * 1000).toFixed(1)} м${k.unit}` : '–' }),
          h('button', { class: 'wbtn', 'aria-label': 'Убрать точку', onclick: () => { pts.splice(j, 1); dev.saveCal(); draw(); } }, '×'))));
      return box;
    };
    function draw() {
      const ch = cfg.ch, k = DP_CAL_CH[ch];
      chSeg.set(ch); onT.set(dev.cal.on);
      stepsIn.value = store.get('dp100.calsteps.' + ch, ch === 'i' ? '0,1 0,5 1 2 3' : '1 3 5 10 15');
      voltIn.disabled = ch !== 'i';
      fitNote.replaceChildren(h('div', { text: fitText(dev.fit[ch], k, 'Показания') }), h('div', { text: fitText(dev.fit[ch + 's'], k, 'Уставка') + (dev.fit[ch + 's'].n ? '' : ' Пока уставка пересчитывается по прямой показаний.') }));
      table.replaceChildren(h('b', { text: 'Показания' }), ptsTable(ch, k, 'DP100 намерил'), h('b', { text: 'Уставка' }), ptsTable(ch + 's', k, 'Задано в DP100'));
      const e = els()[0]; elInfo.textContent = e ? `Эталон: EL15 ${e.demo ? '(демо)' : e.transport}` : 'EL15 в пульте не подключён: доступен только ручной ввод.';
    }
    stepsIn.addEventListener('change', () => store.set('dp100.calsteps.' + cfg.ch, stepsIn.value));
    win.body.append(h('div', { class: 'col pad scroll' },
      h('div', { class: 'row wrap' }, chSeg, onT), fitNote, table,
      h('h4', { text: 'Точка вручную' }),
      h('div', { class: 'row wrap' }, kindSeg, elField('Значение DP100', rawIn, ''), grab, elField('Эталон', refIn, ''), add),
      h('h4', { text: 'Автоматически по EL15' }), elInfo,
      h('div', { class: 'row wrap' }, field('Шаги (через пробел)', stepsIn), elField('DP100 держит', voltIn, 'В'), runBtn), prog,
      h('div', { class: 'row wrap' }, h('button', { class: 'btn', onclick: async () => { if (await ask(`Удалить все точки канала «${DP_CAL_CH[cfg.ch].name}» (показания и уставку)?`)) { dev.cal[cfg.ch] = []; dev.cal[cfg.ch + 's'] = []; dev.saveCal(); draw(); } } }, 'Очистить канал'),
        h('button', { class: 'btn', onclick: () => saveFile(`dp100-cal-${dev.serial}-${stamp()}.json`, JSON.stringify({ serial: dev.serial, ...dev.cal }, null, 1), 'application/json') }, 'Сохранить в файл'),
        h('button', { class: 'btn', onclick: () => fileIn.click() }, 'Загрузить из файла'), fileIn),
      h('p', { class: 'note', text: 'Ток: сначала DP100 держит напряжение, EL15 в CC тянет шаги (прямая показаний), затем EL15 держит 4 В в CV, а DP100 в CC отрабатывает шаги как уставки (прямая уставки); для второй фазы DP100 должен держать не меньше 4,5 В. Напряжение: вход EL15 выключен, чтобы провода не давали падения, обе прямые снимаются сразу. Показания и OVP, OCP пересчитываются по прямой показаний, уставки V и I по прямой уставки. Хранится в этом браузере для этого серийного номера.' })));
    draw();
    win.sub(dev, 'cal', draw);
    win.sub(Devices, 'change', draw);
    return {};
  },
});

const WINDOW_GROUPS = [
  ['Любой прибор', [['reading', 'Большое показание', 'Одна величина крупно, статистика'], ['table', 'Таблица величин', 'Много величин, мин, макс, среднее'], ['trend', 'Тренд', 'История на отдельных дорожках'], ['recorder', 'Запись данных', 'Выбранные величины в CSV'], ['console', 'Консоль SCPI', 'Ручные команды и ответы'], ['quantities', 'Величины', 'Добавить, изменить, убрать'], ['settings', 'Настройки прибора', 'Все параметры списком']]],
  ['LT1', [['lt1-lcr', 'Измеритель', 'R, L, C, Z, D, Q, θ и настройки'], ['lt1-sweep', 'АЧХ и ФЧХ', 'Скан на 100 точек']]],
  ['tinySA', [['sa-spectrum', 'Анализатор спектра', 'Скан до 100000 точек, пики, водопад'], ['sa-screen', 'Экран', 'Трансляция экрана и нажатия'], ['sa-settings', 'Настройки', 'Режим, приём, генератор, команды']]],
  ['C2', [['c2-main', 'Тестер', 'U, I, P, D+, D−, CC, температура, протоколы, счёт Ah и Wh, тревоги'], ['c2-graph', 'Графики', 'Кривые до 1000 Гц, масштаб, курсоры, пульсации, CSV'], ['c2-trigger', 'Триггер и протоколы', 'PD, QC, FCP, SCP, AFC, UFCS и другие; автоопределение'], ['c2-pd', 'Анализатор PD', 'Прослушка линии CC и разбор сообщений'], ['c2-emarker', 'E-marker', 'Чтение, правка и запись'], ['c2-offline', 'Записи в приборе', 'Офлайн-группы в графики и CSV'], ['c2-cal', 'Калибровка', 'Самопотребление, усреднение, V и I по DM40, резервная копия'], ['c2-fw', 'Прошивка', 'Версия и дамп загрузчика']]],
  ['EL15', [['el15-main', 'Нагрузка', 'U, I, P, R, температура, Ah и Wh; CC, CV, CR, CP, уставка, вход, 2W и 4W'], ['el15-modes', 'Режимы', 'Список, динамика, скан, разряд АКБ, DCR, LED, MPPT, срабатывание защиты, тест БП'], ['el15-curve', 'Кривые', 'V от Ah, I от V, P от V; опорная кривая, CSV'], ['el15-prot', 'Защиты и настройки', 'OVP, OCP, OPP, OTP, UVP, плавный старт, вентилятор, экран'], ['el15-log', 'Журнал прибора', 'До 8000 точек без компьютера'], ['el15-cal', 'Калибровка', 'Напряжение 2W и 4W, ток по DM40; резервная копия']]],
  ['DP100', [['dp100-main', 'Источник', 'U, I, P на выходе, вход, температура; уставки, OVP, OCP, выход, группы'], ['dp100-sys', 'Защиты и настройки', 'OTP, OPP, яркость, звук, переполюсовка, автовыход'], ['dp100-cal', 'Калибровка', 'Ток и напряжение по EL15 или вручную; поправка показаний и уставок'], ['dp100-dongle', 'Донгл', 'Экран 0,96″, график, microSD, Wi-Fi, Bluetooth и прошивка донгла']]],
  ['DM40', [['dm40-dmm', 'Мультиметр', 'Функции, пределы, скорость'], ['dm40-scope', 'Осциллограф', 'Живой сигнал, спектр, курсоры, запись'], ['dm40-gen', 'Генератор', 'Форма, частота, размах'], ['dm40-power', 'Ваттметр', 'P, S, Q, PF, энергия'], ['dm40-stream', 'Поток преобразователя', 'Каждый отсчёт AD1 или AD2'], ['dm40-decode', 'Декодер', 'UART, Modbus, DALI'], ['dm40-inrush', 'Пусковой ток', 'Захват броска тока'], ['dm40-files', 'Файлы', 'Снимки, записи, журналы'], ['dm40-screen', 'Экран прибора', 'Управление касанием через USB'], ['dm40-tcor', 'Температурная коррекция', 'Коэффициенты ppm/°C по диапазонам DC V и Ω, нагрев шунта 10 A, T0, вкл/выкл']]],
];

const DEFAULT_LAYOUT = () => [
  { name: 'Обзор', wins: [
    { type: 'lt1-lcr', cfg: {}, g: { x: 16, y: 16, w: 568, h: 448 } },
    { type: 'dm40-dmm', cfg: {}, g: { x: 600, y: 16, w: 520, h: 400 } },
    { type: 'trend', cfg: { ids: ['lt1.z', 'dm40.main'], span: 60 }, g: { x: 600, y: 432, w: 520, h: 280 } },
    { type: 'table', cfg: { ids: ['lt1.z', 'lt1.theta', 'lt1.d', 'dm40.main'] }, g: { x: 16, y: 480, w: 568, h: 232 } },
  ] },
  { name: 'Осциллограф', wins: [
    { type: 'dm40-scope', cfg: {}, g: { x: 16, y: 16, w: 864, h: 560 } },
    { type: 'dm40-gen', cfg: {}, g: { x: 896, y: 16, w: 400, h: 336 } },
    { type: 'reading', cfg: { q: 'dm40.freq', digits: 6 }, g: { x: 896, y: 368, w: 400, h: 208 } },
  ] },
  { name: 'АЧХ и ФЧХ', wins: [
    { type: 'lt1-sweep', cfg: {}, g: { x: 16, y: 16, w: 856, h: 560 } },
    { type: 'lt1-lcr', cfg: {}, g: { x: 888, y: 16, w: 440, h: 560 } },
  ] },
  { name: 'Спектр', wins: [
    { type: 'sa-spectrum', cfg: {}, g: { x: 16, y: 16, w: 880, h: 696 } },
    { type: 'sa-screen', cfg: {}, g: { x: 912, y: 16, w: 560, h: 384 } },
    { type: 'sa-settings', cfg: {}, g: { x: 912, y: 416, w: 560, h: 296 } },
  ] },
  { name: 'C2', wins: [
    { type: 'c2-main', cfg: {}, g: { x: 16, y: 16, w: 520, h: 600 } },
    { type: 'c2-graph', cfg: { keys: ['v', 'i', 'p'], span: 30 }, g: { x: 552, y: 16, w: 840, h: 600 } },
  ] },
  { name: 'C2: PD', wins: [
    { type: 'c2-trigger', cfg: {}, g: { x: 16, y: 16, w: 560, h: 600 } },
    { type: 'c2-pd', cfg: {}, g: { x: 592, y: 16, w: 800, h: 600 } },
  ] },
  { name: 'C2: сервис', wins: [
    { type: 'c2-cal', cfg: {}, g: { x: 16, y: 16, w: 760, h: 600 } },
    { type: 'c2-emarker', cfg: {}, g: { x: 792, y: 16, w: 600, h: 360 } },
    { type: 'c2-offline', cfg: {}, g: { x: 792, y: 392, w: 600, h: 224 } },
  ] },
  ...EL15_DESKS(),
  { name: 'Данные', wins: [
    { type: 'recorder', cfg: {}, g: { x: 16, y: 16, w: 384, h: 344 } },
    { type: 'console', cfg: {}, g: { x: 416, y: 16, w: 560, h: 344 } },
    { type: 'quantities', cfg: {}, g: { x: 16, y: 376, w: 480, h: 336 } },
    { type: 'dm40-files', cfg: {}, g: { x: 512, y: 376, w: 464, h: 336 } },
  ] },
];

const App = {
  dlg(title, body, wide) {
    const d = h('dialog', { 'aria-label': title }, h('div', { class: 'dlg-head' }, h('h3', { text: title }), h('button', { class: 'wbtn', 'aria-label': 'Закрыть', onclick: () => d.close() }, '×')), h('div', { class: 'dlg-body' }, body));
    d.addEventListener('close', () => d.remove());
    d.addEventListener('click', e => { if (e.target === d) d.close(); });
    document.body.append(d); d.showModal();
    return d;
  },
  async connect(fn) {
    try {
      const tr = await fn();
      const dev = await Devices.attach(tr);
      toast(`Подключён ${dev.title}: ${dev.transport}. ${dev.fw}`, 'ok');
      return dev;
    } catch (e) {
      if (e.name === 'NotFoundError' || /cancel/i.test(e.message)) return null;
      if (e.name === 'SecurityError') toast('Браузер запретил доступ к устройству на этой странице. Откройте файл pult.html напрямую в Chrome или Edge.', 'bad', 9000);
      else if (e.name === 'NetworkError' || /Access denied|Unable to claim|Failed to open/i.test(e.message)) toast('Не удалось занять интерфейс USB. В Windows нужен драйвер WinUSB (см. справку в окне подключения), либо устройство занято другой программой.', 'bad', 9000);
      else toast(e.message, 'bad', 7000);
      return null;
    }
  },
  connectDialog() {
    const card = (cls, title, desc, fn) => h('button', { class: 'card', disabled: !cls, onclick: () => { d.close(); this.connect(fn); } }, h('b', { text: title }), h('small', { text: cls ? desc : 'Этот браузер не умеет работать с таким подключением. Нужны Chrome или Edge, страница открыта файлом или по https.' }));
    const wsUrl = h('input', { value: store.get('wsUrl', 'ws://localhost:8765'), 'aria-label': 'Адрес моста' });
    const baud = select([[115200, '115200'], [921600, '921600'], [230400, '230400'], [57600, '57600'], [9600, '9600']], 115200, () => { }, 'Скорость порта');
    const body = h('div', { class: 'col' },
      h('div', { class: 'cards' },
        card(UsbTmc.available, 'USB-кабель', 'USBTMC: LT1, DM40 и другие SCPI-приборы. Самая высокая скорость.', () => UsbTmc.pick()),
        card(SerialLink.available, 'COM-порт и Bluetooth SPP', 'tinySA и EL15 по USB (виртуальный COM-порт). DM40 по классическому Bluetooth: сначала сопрягите его в системе. Подходит и для адаптеров USB-UART.', () => SerialLink.pick(+baud.value)),
        card(BleLink.available, 'Bluetooth LE', 'Прямое подключение без сопряжения: DM40, LT1, EL15. Канал обмена ищется автоматически.', () => BleLink.pick()),
        card(UsbVendor.available, 'C2 по USB', 'ALIENTEK C2 Lite, Std, Pro. Bulk 64 байта с непрерывным чтением: самая высокая скорость. Драйвер WinUSB Windows ставит сама.', () => UsbVendor.pick()),
        card(HidLink.available, 'DP100 по USB', 'ALIENTEK DP100: источник питания, USB HID 2E3C:AF01. Драйвер не нужен.', () => HidLink.pick()),
        card(DongleLink.available, 'DP100 через Wi-Fi-донгл', 'ESP32-S3 в USB-A DP100 (режим USB: SLAVE): всё управление и калибровка по Wi-Fi, экран и microSD на донгле.', () => DongleLink.pick()),
        card(DongleBleLink.available, 'DP100 через донгл по Bluetooth', 'Тот же донгл по Bluetooth LE, без Wi-Fi-сети: управление, калибровка, настройки донгла. Имя DP100-Dongle.', () => DongleBleLink.pick()),
        card(BleLink.available, 'C2 по Bluetooth LE', 'C2 Std и Pro без сопряжения: измерения и протоколы зарядки. Управление и прошивка только по USB. Bluetooth включается в настройках C2. В C2 Lite Bluetooth нет.', async () => { const t = await BleLink.pickAny(); t.proto = 'c2'; return t; }),
        card(SerialLink.available, 'C2 через COM или SPP', 'Классический Bluetooth C2 после сопряжения в системе или адаптер USB-UART.', async () => { const t = await SerialLink.pick(+baud.value); t.proto = 'c2'; return t; }),
        h('button', { class: 'card', onclick: () => { d.close(); store.set('wsUrl', wsUrl.value); this.connect(async () => new WsLink(wsUrl.value)); } }, h('b', { text: 'Мост WebSocket' }), h('small', { text: 'Для Firefox и Safari: прибор подключается через bridge.py.' })),
        h('button', { class: 'card', onclick: () => { d.close(); store.set('wsUrl', wsUrl.value); this.connect(async () => { const t = new WsLink(wsUrl.value); t.proto = 'c2'; return t; }); } }, h('b', { text: 'C2 через мост' }), h('small', { text: 'bridge.py c2: C2 по USB для любого браузера, нужен Python.' })),
        h('button', { class: 'card', onclick: () => { d.close(); this.startDemo(); } }, h('b', { text: 'Демо' }), h('small', { text: 'Симуляторы LT1, DM40, tinySA, C2, EL15 и DP100 со случайными данными.' }))),
      h('div', { class: 'row wrap' }, field('Скорость COM-порта', baud), field('Адрес моста', wsUrl)),
      h('details', {}, h('summary', { text: 'DM40 не появляется в списке USB (Windows)' }),
        h('p', { text: 'Windows не содержит драйвера USBTMC, поэтому браузер не может открыть этот интерфейс. Сборка opendm40 с поддержкой этой программы подключает WinUSB сама. На более старых сборках установите WinUSB один раз через Zadig: Options > List All Devices, выберите интерфейс USBTMC устройства DM40 (не mass storage), WinUSB, Install Driver. Диск при этом продолжит работать.' })),
      h('details', {}, h('summary', { text: 'Какие браузеры подходят' }),
        h('p', { text: 'USB, COM-порт и Bluetooth работают в Chrome, Edge и Opera на Windows, macOS, Linux и ChromeOS. На Android работают USB и Bluetooth LE. Firefox и Safari этих функций не имеют, для них есть мост. В Linux для USB нужно правило udev для 1209:d040, 2e3c:5721, 2e88:c2c2 (C2) и hidraw 2e3c:af01 (DP100).' })));
    const d = this.dlg('Подключить прибор', body);
  },
  windowsDialog() {
    const body = h('div', { class: 'col' });
    for (const [g, items] of WINDOW_GROUPS) {
      body.append(h('h4', { text: g }), h('div', { class: 'cards' }, ...items.map(([t, name, desc]) => h('button', { class: 'card', onclick: () => { WM.open(t); d.close(); } }, h('b', { text: name }), h('small', { text: desc })))));
    }
    const d = this.dlg('Добавить окно', body);
  },
  themeDialog() {
    const grid = h('div', { class: 'themes' });
    const fill = () => {
      grid.replaceChildren(...THEMES.map(t => {
        const [bg, panel, , line, ink, , , , , screen, sink, , a, b, c, e] = t.t;
        return h('button', { class: 'th' + (Theme.cur.id === t.id ? ' on' : ''), style: { background: panel, color: ink, borderColor: Theme.cur.id === t.id ? '' : line }, onclick: () => { Theme.pick(t.id); fill(); } },
          h('span', { class: 'th-view', style: { background: screen, color: sink } }, '1.234', h('i', {}, ...[a, b, c, e].map(x => h('u', { style: { background: x } })))), h('span', { class: 'th-name', text: t.name }));
      }));
    };
    fill();
    const units = seg([['1', 'Русские: кОм, мкФ'], ['0', 'Латинские: kΩ, µF']], opts.ruUnits ? '1' : '0', v => { opts.ruUnits = v === '1'; store.set('ruUnits', opts.ruUnits); Hub.list().forEach(q => { q.cnt = q.cnt; }); Theme.rev++; }, 'Единицы');
    const scale = h('input', { type: 'range', min: '.8', max: '1.6', step: '.05', value: store.get('ui', 1), 'aria-label': 'Масштаб интерфейса', oninput: () => { document.documentElement.style.setProperty('--ui', scale.value); store.set('ui', +scale.value); } });
    this.dlg('Оформление', h('div', { class: 'col' }, grid, field('Единицы', units), field('Масштаб интерфейса', scale)));
  },
  layoutDialog() {
    const area = h('textarea', { rows: 8, style: { width: '100%', fontFamily: 'var(--f-mono)' }, 'aria-label': 'Раскладка' });
    const name = h('input', { placeholder: 'Название нового стола', 'aria-label': 'Название стола' });
    const body = h('div', { class: 'col' },
      h('div', { class: 'row wrap' }, name, h('button', { class: 'btn', onclick: () => { WM.addDesk(name.value.trim() || `Стол ${WM.desks.length + 1}`); Bus.emit('desks'); WM.show(WM.desks.length - 1); WM.save(); d.close(); } }, 'Добавить стол'),
        h('button', { class: 'btn', onclick: () => { WM.removeDesk(WM.cur); Bus.emit('desks'); d.close(); } }, 'Удалить текущий стол')),
      h('div', { class: 'row wrap' }, h('button', { class: 'btn', onclick: () => saveFile(`pult-layout-${stamp()}.json`, JSON.stringify(WM.layout(), null, 1), 'application/json') }, 'Сохранить раскладку в файл'),
        h('button', { class: 'btn', onclick: () => { area.value = JSON.stringify(WM.layout()); area.select(); } }, 'Показать как текст'),
        h('button', { class: 'btn', onclick: () => { try { WM.load(JSON.parse(area.value)); WM.save(); d.close(); } catch { toast('В поле не раскладка', 'bad'); } } }, 'Применить из поля'),
        h('button', { class: 'btn', onclick: () => { WM.load(DEFAULT_LAYOUT()); WM.save(); d.close(); } }, 'Вернуть стандартную')), area);
    const d = this.dlg('Рабочие столы', body);
  },
  drawDevs() {
    const box = $('#devs');
    box.replaceChildren(...Devices.list.map(d => {
      const lamp = h('i', { class: 'lamp ' + d.state });
      d.on('state', () => { lamp.className = 'lamp ' + d.state; lamp.title = d.lastErr; });
      return h('span', { class: 'devchip', title: d.idn }, lamp, h('b', { text: d.title }), d.demo ? h('span', { class: 'tag', text: 'ДЕМО' }) : h('small', { text: d.transport }),
        h('button', { class: 'wbtn', 'aria-label': `Отключить ${d.title}`, title: 'Отключить', onclick: () => Devices.remove(d) }, '×'));
    }));
    $('#connect').classList.toggle('primary', !Devices.list.some(d => !d.demo));
  },
  drawTabs() {
    const t = $('#tabs');
    t.replaceChildren(...WM.desks.map((d, i) => h('button', { class: i === WM.cur ? 'on' : '', 'aria-current': i === WM.cur ? 'page' : null, onclick: () => WM.show(i) }, d.name)));
  },
  async startDemo() {
    for (const Sim of [SimLT1, SimDM40]) {
      const tr = new SimLink(new Sim());
      await Devices.attach(tr).catch(e => toast(e.message, 'bad'));
    }
    await Devices.attach(new SimSaLink()).catch(e => toast(e.message, 'bad'));
    await Devices.attach(new SimC2()).catch(e => toast(e.message, 'bad'));
    await Devices.attach(new SimLink(new SimEL15())).catch(e => toast(e.message, 'bad'));
    await Devices.attach(new SimDp100()).catch(e => toast(e.message, 'bad'));
  },
  addCalc(c, keep) {
    const q = Hub.define({ id: c.id, name: c.name, unit: c.unit, dev: 'calc', group: 'Формулы', digits: 5 });
    q.calc = true; c.fn = Calc.compile(c.expr);
    if (!keep) { Calc.items.push({ id: c.id, name: c.name, unit: c.unit, expr: c.expr }); Calc.save(); }
    this.calcs.push(c);
  },
  calcs: [],
  frame(now) {
    for (const w of WM.desk?.wins || []) { try { w.api?.tick?.(now); } catch (e) { console.error(e); } }
    requestAnimationFrame(t => this.frame(t));
  },
  calcTick() {
    for (const c of this.calcs) {
      if (!Hub.q.has(c.id)) continue;
      try { const v = c.fn(id => Hub.q.get(id)?.last ?? NaN); if (Number.isFinite(v)) Hub.push(c.id, v); } catch { }
    }
  },
  async autoReconnect() {
    try {
      const pick = d => UsbVendor.match(d) ? new UsbVendor(d) : new UsbTmc(d);
      for (const d of (await navigator.usb?.getDevices()) || []) await this.connect(async () => pick(d));
      navigator.usb?.addEventListener('connect', e => { if (!C2FW.busy) this.connect(async () => pick(e.device)); });   // во время прошивки C2 USB занимает сама прошивка
      navigator.usb?.addEventListener('disconnect', e => { if (C2FW.busy) return; const d = Devices.list.find(x => x.link.tr.dev === e.device); if (d) { toast(`${d.title}: кабель отключён`, 'warn'); Devices.remove(d); } });
      for (const d of (await navigator.hid?.getDevices()) || []) if (HidLink.match(d)) await this.connect(async () => new HidLink(d));
      /* Wi-Fi-донгл DP100: тихо, если не на связи */
      const dh = store.get('dp100.dongle', ''); if (dh && !Devices.get('dp100')) Devices.attach(new DongleLink(dh)).then(d => toast(`Подключён DP100 через Wi-Fi-донгл ${dh}`, 'ok')).catch(() => { });
      /* Без автоподключения по событию connect: при обновлении прошивки DP100 перезапускается в загрузчик, и пульт мешал бы программе обновления. */
    } catch { }
  },
  async start() {
    Theme.start();
    document.documentElement.style.setProperty('--ui', store.get('ui', 1));
    /* Демо-приборы при запуске только там, где настоящих не подключить (нет
       WebUSB / Serial / Bluetooth); иначе их включает «Подключить прибор» → «Демо». */
    const noHw = !navigator.usb && !navigator.serial && !navigator.bluetooth;
    if (noHw) setTimeout(() => toast('В этом окне браузер не даёт доступа к USB и Bluetooth. Работают демо-приборы. Для настоящих приборов откройте pult.html в Chrome или Edge.', 'warn', 12000), 800);
    $('#connect').addEventListener('click', () => this.connectDialog());
    $('#addwin').addEventListener('click', () => this.windowsDialog());
    $('#theme').addEventListener('click', () => this.themeDialog());
    $('#layout').addEventListener('click', () => this.layoutDialog());
    Devices.on('change', () => this.drawDevs());
    Bus.on('desk', () => this.drawTabs()); Bus.on('desks', () => this.drawTabs());
    if (noHw) await this.startDemo();
    for (const c of Calc.items) { try { this.addCalc({ ...c }, true); } catch { } }
    let lay = store.get('layout', null);
    /* Столы EL15 появились в 1.3.0: добавить их к сохранённой раскладке один раз. */
    if (lay && !store.get('el15.desks', false) && !lay.some(d => d.wins.some(w => w.type.startsWith('el15-')))) { const i = lay.findIndex(d => d.name === 'Данные'); lay.splice(i < 0 ? lay.length : i, 0, ...EL15_DESKS()); }
    store.set('el15.desks', true);
    WM.load(lay || DEFAULT_LAYOUT());
    setInterval(() => this.calcTick(), 100);
    requestAnimationFrame(t => this.frame(t));
    this.autoReconnect();
    addEventListener('keydown', e => {
      if (e.target.closest('input,textarea,select')) return;
      if (e.key >= '1' && e.key <= '9' && !e.ctrlKey && !e.metaKey) { const i = +e.key - 1; if (i < WM.desks.length) WM.show(i); }
    });
  },
};
App.start();
