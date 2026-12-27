#!/usr/bin/env python3
"""The dashboard's Drop In card (custom_components/echo_local/frontend/echo-local-call-card.js), through node: the room's
voices brought to one loud level whatever they came in at, a room without voices not pumped up, nothing clipped; the
microphone on from the start of every call, off with start_muted, and what is sent while muted is silence."""
import json, os, subprocess, sys

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
JS = r"""
const fs = require('fs');
let Card;
global.HTMLElement = class {}; global.window = { customElements: { get: () => null, define: (n, c) => { Card = c; } } };
global.customElements = { whenDefined: () => ({ then: (f) => f() }) };
const core = new Function(fs.readFileSync(process.argv[1], 'utf8') + '\nreturn core;')();
const { PlayerCore, Leveler } = core(), out = {};
const db = (x) => 10 * Math.log10(x.reduce((a, v) => a + v * v, 0) / x.length + 1e-12);
let seed = 1; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647 * 2 - 1;
// speech: syllables of a 180 Hz tone with harmonics, 4 a second, 2 s on and 1 s off, over a room's noise
function run(speech, noise, secs) {
  const p = new PlayerCore(16000), res = { on: [], off: [], peak: 0 };
  let t = 0;
  for (let n = 0; n < secs * 50; n++) {
    const f = new Int16Array(320), talk = speech !== null && (n % 150) < 100;
    for (let i = 0; i < 320; i++, t++) {
      const env = talk ? Math.abs(Math.sin(Math.PI * 4 * t / 16000)) : 0, w = 2 * Math.PI * 180 * t / 16000;
      const s = talk ? env * (Math.sin(w) + 0.5 * Math.sin(2 * w) + 0.3 * Math.sin(3 * w)) * 10 ** (speech / 20) * 1.73 : 0;
      f[i] = Math.max(-32768, Math.min(32767, Math.round((s + rnd() * 1.73 * 10 ** (noise / 20)) * 32768)));
    }
    p.push(f); const o = new Float32Array(320); p.fill(o);
    for (const v of o) res.peak = Math.max(res.peak, Math.abs(v));
    if (n > secs * 25) (talk ? res.on : (n % 150) > 110 ? res.off : []).push(...o);
  }
  return { on: res.on.length ? db(res.on) : null, off: res.off.length ? db(res.off) : null, peak: res.peak };
}
out.m45 = run(-45, -75, 12); out.m30 = run(-30, -65, 12); out.m20 = run(-20, -55, 12); out.m8 = run(-8, -55, 12);
out.room = run(null, -55, 12);
// the microphone
const el = () => ({ classList: { toggle() {} }, querySelector: () => ({ setAttribute() {}, textContent: '' }) });
function card(cfg) {
  const c = new Card(); c.config = cfg; c.legs = {}; c.$ = { mute: el() };
  c.render = Card.prototype.render; return c;
}
const start = (c) => c.setMuted(c.muted === undefined ? !!c.config.start_muted : c.muted);
const sent = (c) => { let got; c.legs = { a: { state: 'connected', ws: { readyState: 1, send: (b) => { got = b; } } } }; c.send(new Int16Array(320).fill(1000).buffer); return got.slice(1).some((v) => v); };
{ const c = card({}); start(c); out.first = sent(c); c.setMuted(true); out.muted = sent(c); c.release(); out.next = sent(c); }
{ const c = card({ start_muted: true }); start(c); out.sm = sent(c); c.setMuted(false); out.smOn = sent(c); c.release(); out.smNext = sent(c); }
console.log(JSON.stringify(out));
"""
r = subprocess.run(["node", "-e", JS, os.path.join(ROOT, "custom_components/echo_local/frontend/echo-local-call-card.js")], capture_output=True, text=True)
if r.returncode:
    sys.exit("card: node failed\n" + r.stderr)
o = json.loads(r.stdout); fails = 0
def check(ok, what):
    global fails
    print("ok  " if ok else "FAIL", what); fails += not ok
for k, came in (("m45", -45), ("m30", -30), ("m20", -20)):
    check(-19 < o[k]["on"] < -9, f"speech that came at {came} dBFS plays at {o[k]['on']:.1f}")
check(o["m8"]["on"] > -13, f"loud speech (-8 dBFS) is not turned down much: {o['m8']['on']:.1f}")
check(all(o[k]["peak"] <= 1 for k in o if isinstance(o[k], dict)), "nothing over full scale")
check(o["room"]["off"] is not None and o["room"]["off"] < -44, f"a room without voices (-55 dBFS) stays quiet: {o['room']['off']:.1f}")
check(o["m20"]["on"] - o["m20"]["off"] > 20, "the pauses stay well under the voice")
check(o["first"] and not o["muted"] and o["next"], "the microphone is on from the start, muted sends silence, the next call is on again")
check(not o["sm"] and o["smOn"] and not o["smNext"], "start_muted: off until Unmute, at every call")
print("call card:", "all passed" if not fails else f"{fails} failed"); sys.exit(1 if fails else 0)
