// Drop In on an Echo from a dashboard: the Echo's sound here, this device's microphone there (on from the start;
// start_muted: true for off until Unmute is pressed).
// custom_components/echo_local/call.py is the other end of the websocket (its comment has the frames), web.c
// GET /api/call the Echo's.
//
//   type: custom:echo-local-call-card
//   echo: echo-show-5-5695c4          # the Echo's node (Echo Local's panel lists them; its ESPHome device's name, slugged)
//   (or echos: [node, node, ...] for several, with an All button: see the class below)
//
// Sound: 16 kHz PCM both ways, through AudioWorklets (a ScriptProcessor where there are none).  The microphone needs a
// secure page (https, or the Companion app); over plain http the call is the Echo's sound only and says so.
// The sound's two ends, as plain classes: run in an AudioWorklet where there is one, else on the page's own thread
// through a ScriptProcessorNode.  AudioWorklet exists only on secure pages: over plain http Firefox and Chrome both
// leave ctx.audioWorklet undefined ("No sound here: can't access property addModule"), so the Echo's side would not
// play at all.  The context runs at the browser's own rate and these resample to the call's 16 kHz: Firefox refuses to
// connect a microphone to a context of another rate (NotSupportedError), the call was listen-only there.
function core() {
  // The Echo's frames, behind a jitter buffer: they come over TCP through Home Assistant, beside the picture's key
  // frames, in bursts.  Played the moment each came (the first version), every late frame was a hole: the wave cut to
  // zero and back, a pop, many a second.  So: PRE frames (60 ms) before it plays; when it runs dry it fades out over
  // FADE and waits for PRE again, then fades in; more than MAX waiting (the two clocks drift, a stall caught up) drops
  // one frame at a time, crossfaded, never a jump of hundreds of ms.  16 kHz up to the output's rate: linear.
  const PRE = 3, MAX = 8, FADE = 80;                     // frames (20 ms), frames, samples at 16 kHz (5 ms)
  // The room's voices brought up to one loud level: a phone turns a page's sound down while its microphone is in use (a
  // call's volume, not the media's), and speech at the Echo's -20 dBFS was very soft there on four Echos of two models
  // (2026-12-27).  The gain follows speech only (SPEECH_DB over the room's floor), quickly down and slowly up, so a pause
  // does not pump the room's noise up; what passes KNEE is bent, never clipped.
  const TARGET_DB = -12, GAIN_MAX = 30, GAIN_START = 8, SPEECH_DB = 10, SPEECH_MIN_DB = -60, KNEE = 0.6;
  class Leveler {
    constructor() { this.floor = -50; this.level = TARGET_DB - GAIN_START; this.g = 10 ** (GAIN_START / 20); }
    run(f) {                                             // a frame of 16 bit samples in, one out
      let e = 0;
      for (let i = 0; i < f.length; i++) e += f[i] * f[i];
      const db = 10 * Math.log10(e / f.length / 1073741824 + 1e-10);
      this.floor = db < this.floor ? Math.max(db, -90) : this.floor + 0.03;          // falls at once, rises 1.5 dB/s
      if (db > this.floor + SPEECH_DB && db > SPEECH_MIN_DB) this.level += (db - this.level) * (db > this.level ? 0.3 : 0.03);
      const to = 10 ** (Math.min(GAIN_MAX, Math.max(0, TARGET_DB - this.level)) / 20), d = (to - this.g) / f.length;
      const out = new Int16Array(f.length);
      for (let i = 0; i < f.length; i++) {
        this.g += d;
        let x = f[i] / 32768 * this.g; const a = Math.abs(x);
        if (a > KNEE) x = Math.sign(x) * (KNEE + (1 - KNEE) * Math.tanh((a - KNEE) / (1 - KNEE)));
        out[i] = Math.round(x * 32767);
      }
      return out;
    }
  }
  class PlayerCore {
    constructor(rate) { this.lv = new Leveler(); this.q = []; this.cur = null; this.at = 0; this.g = 0; this.on = false;
      this.step = 16000 / rate; this.ph = 0; this.prev = 0; this.last = 0; this.dg = 1 / (FADE / this.step); }
    push(f) { this.q.push(this.lv.run(f)); }
    next() {                                             // the next frame; one dropped, crossfaded, when too many wait
      let f = this.q.shift() || null;
      if (f && this.q.length > MAX) {
        const n = this.q.shift(), x = new Int16Array(f.length);
        for (let i = 0; i < f.length; i++) { const t = i / f.length; x[i] = f[i] * (1 - t) + n[i] * t; }
        f = x;
      }
      return f;
    }
    fill(o) {
      if (!this.on && this.q.length >= PRE) this.on = true;
      for (let i = 0; i < o.length; i++) {
        if (this.on) {
          this.ph += this.step;
          while (this.ph >= 1) {                         // the next 16 kHz sample is due
            if (!this.cur || this.at >= this.cur.length) { this.cur = this.next(); this.at = 0; }
            if (!this.cur) { this.on = false; this.prev = this.last; this.ph = 0; break; }
            this.prev = this.last; this.last = this.cur[this.at++] / 32768; this.ph -= 1;
          }
        }
        // dry: the last sample fades out, no step to zero
        this.g = this.on ? Math.min(1, this.g + this.dg) : Math.max(0, this.g - this.dg);
        o[i] = (this.prev + (this.last - this.prev) * this.ph) * this.g;
      }
    }
  }
  // this side's microphone in 20 ms frames of 16 kHz: each output sample the mean of the input samples since the last
  // (3 at 48 kHz): a crude low-pass, enough for a voice the browser already cleaned up
  class MicCore {
    constructor(rate, out) { this.buf = new Int16Array(320); this.n = 0; this.step = 16000 / rate; this.ph = 0;
      this.acc = 0; this.k = 0; this.out = out; }
    feed(x) {
      for (let i = 0; i < x.length; i++) {
        this.acc += x[i]; this.k++; this.ph += this.step;
        if (this.ph < 1) continue;
        this.ph -= 1;
        this.buf[this.n++] = Math.max(-32768, Math.min(32767, Math.round(this.acc / this.k * 32767)));
        this.acc = 0; this.k = 0;
        if (this.n === 320) { this.out(this.buf.buffer.slice(0)); this.n = 0; }
      }
    }
  }
  return { PlayerCore, MicCore, Leveler };
}
const WORKLET = `
const { PlayerCore, MicCore } = (${core.toString()})();
class Player extends AudioWorkletProcessor {
  constructor() { super(); this.c = new PlayerCore(sampleRate); this.port.onmessage = (e) => this.c.push(e.data); }
  process(_, outs) { this.c.fill(outs[0][0]); return true; }
}
class Mic extends AudioWorkletProcessor {
  constructor() { super(); this.c = new MicCore(sampleRate, (b) => this.port.postMessage(b)); }
  process(ins) { const x = ins[0] && ins[0][0]; if (x) this.c.feed(x); return true; }
}
registerProcessor('echo-local-player', Player);
registerProcessor('echo-local-mic', Mic);
`;


// One card, one or several Echos: a button for each, and with two or more an "All" button that drops in on every one
// at once.  Each Echo is a call of its own (its own websocket through Home Assistant, its own player); this device's
// microphone goes to every call that is connected, and the Echos' sound is mixed here by the browser.
//
//   type: custom:echo-local-call-card
//   echos: [echo-dot-2-90d67f, echo-dot-2-ef0ce6]   # or echo: <one node>
//   names: { echo-dot-2-90d67f: Lounge }            # optional labels (else the "Drop In" sensor's name)
//   start_muted: true                               # optional: your microphone off until Unmute is pressed
class EchoLocalCallCard extends HTMLElement {
  setConfig(config) {
    const list = config.echos || (config.echo ? [config.echo] : []);
    if (!list.length || list.some((e) => typeof e !== 'string' || !e))
      throw new Error('echos: the Echos\' nodes, e.g. [echo-dot-2-90d67f] (Echo Local\'s panel lists them), or echo: one node');
    this.config = { ...config, echos: list };
    if (!this.shadowRoot) this.attachShadow({ mode: 'open' });
    this.legs = this.legs || {};
    this.rendered = false;
    this.render();
  }

  set hass(h) { this._hass = h; if (!this.rendered) this.render(); }
  getCardSize() { return 1 + this.config.echos.length; }
  // the Echos' nodes from their "Drop In" sensors (sensor.echo_dot_2_90d67f_drop_in: ESPHome's entity, node slugged)
  static getStubConfig(hass) {
    const s = Object.keys(hass.states).filter((k) => /^sensor\..*_drop_in$/.test(k)).map((k) => k.slice(7, -8).replace(/_/g, '-'));
    return { echos: s.length ? s : ['echo-dot-3-000000'] };
  }

  name(echo) {
    if (this.config.names && this.config.names[echo]) return this.config.names[echo];
    if (this.config.name && this.config.echos.length === 1) return this.config.name;
    const s = this._hass && this._hass.states[`sensor.${echo.replace(/-/g, '_')}_drop_in`];
    return s && s.attributes.friendly_name ? s.attributes.friendly_name.replace(/ Drop In$/, '') : echo;
  }

  render() {
    if (!this._hass || !this.config) return;
    this.rendered = true;
    const many = this.config.echos.length > 1;
    const row = (e, i) => `<div class="bar" data-i="${i}"><ha-icon icon="mdi:speaker"></ha-icon><span class="name"></span>
          <span class="st"></span><button class="go">Drop In</button><button class="end" hidden>Hang up</button></div>`;
    this.shadowRoot.innerHTML = `
      <style>
        .msg { padding: 0 16px; color: var(--secondary-text-color); font-size: 14px; min-height: 20px; }
        .bar { display: flex; gap: 8px; align-items: center; padding: 8px 16px; }
        .bar.top { padding-top: 12px; }
        .name { flex: 1; font-weight: 500; font-size: 16px; }
        .st { color: var(--secondary-text-color); font-size: 13px; }
        button { border: 0; border-radius: 18px; padding: 8px 16px; font: inherit; cursor: pointer; color: #fff; background: var(--success-color, #2e7d32); display: inline-flex; align-items: center; gap: 6px; }
        button.end { background: var(--error-color, #c62828); }
        button.mute { background: var(--secondary-background-color, #555); color: var(--primary-text-color); }
        button.mute.on { background: var(--success-color, #2e7d32); color: #fff; }
        button ha-icon { --mdc-icon-size: 20px; }
        button[hidden] { display: none !important; }
      </style>
      <ha-card>
        <div class="bar top"><ha-icon icon="mdi:phone-in-talk"></ha-icon><span class="name">${this.config.title || 'Drop In'}</span>
          <button class="mute" hidden><ha-icon icon="mdi:microphone-off"></ha-icon><span>Unmute</span></button>
          <button class="all"${many ? '' : ' hidden'}>All</button><button class="endall" hidden>Hang up all</button></div>
        ${this.config.echos.map(row).join('')}
        <div class="msg"></div><div style="height:12px"></div>
      </ha-card>`;
    const $ = (s) => this.shadowRoot.querySelector(s);
    this.$ = { msg: $('.msg'), mute: $('.mute'), all: $('.all'), endall: $('.endall'), rows: {} };
    this.config.echos.forEach((e, i) => {
      const r = this.shadowRoot.querySelector(`.bar[data-i="${i}"]`);
      const x = this.$.rows[e] = { go: r.querySelector('.go'), end: r.querySelector('.end'), st: r.querySelector('.st') };
      r.querySelector('.name').textContent = this.name(e);
      x.go.onclick = () => this.call([e]);
      x.end.onclick = () => this.hangup(e, '');
    });
    this.$.all.onclick = () => this.call(this.config.echos);
    this.$.endall.onclick = () => this.stopAll('');
    this.$.mute.onclick = () => this.setMuted(!this.muted);
    this.setMuted(this.muted === undefined ? !!this.config.start_muted : this.muted);
    this.refresh();
  }

  setMuted(m) {
    this.muted = m;
    this.$.mute.classList.toggle('on', !m);
    this.$.mute.querySelector('ha-icon').setAttribute('icon', m ? 'mdi:microphone-off' : 'mdi:microphone');
    this.$.mute.querySelector('span').textContent = m ? 'Unmute' : 'Mute';
  }

  say(t) { this.$.msg.textContent = t || ''; }

  // the buttons and each row's word, from the calls there are
  refresh() {
    const any = Object.keys(this.legs).length > 0, many = this.config.echos.length > 1;
    for (const e of this.config.echos) {
      const leg = this.legs[e], x = this.$.rows[e];
      x.go.hidden = !!leg; x.end.hidden = !leg;
      x.st.textContent = !leg ? '' : leg.state === 'connected' ? 'Connected' : leg.state === 'ringing' ? 'Ringing…' : 'Calling…';
    }
    this.$.all.hidden = !many || this.config.echos.every((e) => this.legs[e]);
    this.$.endall.hidden = !many || Object.keys(this.legs).length < 2;
    this.$.mute.hidden = !any || !this.mic;
  }

  // the sound's two ends, once for all the calls: the microphone (asked for once) and the context the players run in
  async audio() {
    if (this.ctx) return true;
    this.listenOnly = ''; this.mic = null;
    try {
      this.ctx = new AudioContext();
      if (this.ctx.audioWorklet)
        await this.ctx.audioWorklet.addModule(URL.createObjectURL(new Blob([WORKLET], { type: 'application/javascript' })));
    } catch (e) { this.ctx = null; this.say('No sound here: ' + e.message); return false; }
    if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
      try {
        this.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
        const src = this.ctx.createMediaStreamSource(this.stream);
        if (this.ctx.audioWorklet) {
          this.mic = new AudioWorkletNode(this.ctx, 'echo-local-mic');
          this.mic.port.onmessage = (e) => this.send(e.data);
        } else {
          const { MicCore } = core(), c = new MicCore(this.ctx.sampleRate, (b) => this.send(b));
          this.mic = this.ctx.createScriptProcessor(1024, 1, 1);
          this.mic.onaudioprocess = (e) => c.feed(e.inputBuffer.getChannelData(0));
          this.mic.connect(this.ctx.destination);                // it runs only when connected; its output is silence
        }
        src.connect(this.mic);
      } catch (e) { this.listenOnly = 'Your microphone is off for this page (' + e.name + '): listening only'; }
    } else if (!window.isSecureContext) this.listenOnly = 'Plain http: the Echos\' sound only. Your microphone needs Home Assistant over https, or the app';
    else this.listenOnly = 'This browser has no microphone for the page: listening only';
    if (!this.mic) this.keep = setInterval(() => this.send(new ArrayBuffer(640)), 20);   // silence: the calls' keepalive
    return true;
  }

  player() {
    if (this.ctx.audioWorklet) {
      const n = new AudioWorkletNode(this.ctx, 'echo-local-player');
      n.connect(this.ctx.destination);
      return { push: (f) => n.port.postMessage(f), node: n };
    }
    const { PlayerCore } = core(), c = new PlayerCore(this.ctx.sampleRate), n = this.ctx.createScriptProcessor(1024, 0, 1);
    n.onaudioprocess = (e) => c.fill(e.outputBuffer.getChannelData(0));
    n.connect(this.ctx.destination);
    return { push: (f) => c.push(f), node: n };
  }

  async call(echos) {
    echos = echos.filter((e) => !this.legs[e]);
    if (!echos.length) return;
    for (const e of echos) this.legs[e] = { state: '' };       // reserved at once: a second press does not call twice
    this.refresh(); this.say('Calling…');
    if (!(await this.audio())) { for (const e of echos) delete this.legs[e]; this.refresh(); return; }
    await Promise.all(echos.map((e) => this.open(e)));
  }

  async open(echo) {
    const leg = this.legs[echo];
    if (!leg || !this.ctx) return;
    let signed;
    try { signed = await this._hass.callWS({ type: 'auth/sign_path', path: `/api/echo_local/call/${encodeURIComponent(echo)}`, expires: 30 }); }
    catch (e) { this.hangup(echo, `${this.name(echo)}: Home Assistant refused: ` + (e.message || e.code)); return; }
    if (this.legs[echo] !== leg) return;                         // hung up meanwhile
    leg.player = this.player();
    const url = new URL(signed.path, location.href); url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = leg.ws = new WebSocket(url.href); ws.binaryType = 'arraybuffer';
    ws.onmessage = (e) => this.onMessage(echo, leg, e.data);
    ws.onclose = () => { if (this.legs[echo] === leg) this.hangup(echo, leg.ended || `${this.name(echo)}: the call ended`); };
  }

  send(buf) {
    let out = null;
    for (const leg of Object.values(this.legs)) {
      if (!leg.ws || leg.ws.readyState !== 1 || leg.state !== 'connected') continue;
      if (!out) { out = new Uint8Array(641); out[0] = 65; if (!this.muted) out.set(new Uint8Array(buf), 1); }   // 'A'
      leg.ws.send(out);
    }
  }

  onMessage(echo, leg, d) {
    if (typeof d === 'string') {
      const m = JSON.parse(d);
      if (m.error) { leg.ended = `${this.name(echo)} said no: ` + m.error; return; }
      if (m.state) {
        leg.state = m.state;
        if (m.state === 'ringing') this.say(`${this.name(echo)} rings: someone presses its button…`);
        else if (m.state === 'connected') this.say(this.listenOnly || (this.muted ? 'Connected: you are muted' : 'Connected: they can hear you'));
        else if (m.state === 'idle') leg.ended = `${this.name(echo)}: the call ended`;
        this.refresh();
      }
      return;
    }
    const b = new Uint8Array(d);
    if (b[0] === 65 && leg.player) leg.player.push(new Int16Array(d.slice(1)));     // 'A'
  }

  hangup(echo, why) {
    const leg = this.legs[echo];
    if (!leg) return;
    delete this.legs[echo];
    const ws = leg.ws;
    if (ws) { try { if (ws.readyState === 1) ws.send(JSON.stringify({ hangup: true })); ws.close(); } catch (e) { /* gone */ } }
    if (leg.player) { try { leg.player.node.disconnect(); } catch (e) { /* gone */ } }
    if (!Object.keys(this.legs).length) this.release();
    this.refresh();
    this.say(why || '');
  }

  stopAll(why) { for (const e of Object.keys(this.legs)) this.hangup(e, ''); this.say(why || ''); }

  // the last call gone: the microphone and the context let go of
  release() {
    clearInterval(this.keep); this.keep = null;
    if (this.stream) this.stream.getTracks().forEach((t) => t.stop());
    if (this.ctx) this.ctx.close();
    this.stream = this.ctx = this.mic = null;
    this.setMuted(!!this.config.start_muted);         // each call begins as the card says
  }

  disconnectedCallback() { if (Object.keys(this.legs || {}).length) this.stopAll(''); }
}

// once Home Assistant's root element is (Firefox: a card defined before it is not upgraded in its registry)
customElements.whenDefined('home-assistant').then(() => {
  if (!window.customElements.get('echo-local-call-card')) window.customElements.define('echo-local-call-card', EchoLocalCallCard);
});
window.customCards = window.customCards || [];
if (!window.customCards.some((c) => c.type === 'echo-local-call-card'))
  window.customCards.push({ type: 'echo-local-call-card', name: 'Echo Drop In', description: 'Talk to one or several Echos running hassmic (Echo Local), each or all at once' });
