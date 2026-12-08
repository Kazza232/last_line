// All sound is synthesised with Web Audio: a stadium crowd bed that swells with the
// action, plus the whistle, the kick, glove and post impacts and the net.
export function createAudio() {
  let ctx = null, master = null, crowdGain = null, crowdFilter = null, enabled = true;
  let hype = 0;

  function noiseBuffer(seconds) {
    const buf = ctx.createBuffer(1, Math.floor(ctx.sampleRate * seconds), ctx.sampleRate), d = buf.getChannelData(0);
    for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
    return buf;
  }

  function start() {
    if (ctx) { if (ctx.state === 'suspended') ctx.resume(); return; }
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    ctx = new AC();
    master = ctx.createGain(); master.gain.value = enabled ? 0.9 : 0; master.connect(ctx.destination);
    // crowd: looping noise through a band-pass, two layers slightly detuned for width
    crowdGain = ctx.createGain(); crowdGain.gain.value = 0.05; crowdGain.connect(master);
    crowdFilter = ctx.createBiquadFilter(); crowdFilter.type = 'bandpass'; crowdFilter.frequency.value = 520; crowdFilter.Q.value = 0.5;
    crowdFilter.connect(crowdGain);
    for (const rate of [1, 0.83]) {
      const src = ctx.createBufferSource(); src.buffer = noiseBuffer(4); src.loop = true; src.playbackRate.value = rate;
      src.connect(crowdFilter); src.start();
    }
    const lfo = ctx.createOscillator(), lfoGain = ctx.createGain();
    lfo.frequency.value = 0.11; lfoGain.gain.value = 0.012; lfo.connect(lfoGain); lfoGain.connect(crowdGain.gain); lfo.start();
  }

  const ready = () => ctx && enabled;

  function tone(freq, at, dur, type, vol, slideTo) {
    const o = ctx.createOscillator(), g = ctx.createGain();
    o.type = type; o.frequency.setValueAtTime(freq, at);
    if (slideTo) o.frequency.exponentialRampToValueAtTime(slideTo, at + dur);
    g.gain.setValueAtTime(0.0001, at);
    g.gain.exponentialRampToValueAtTime(vol, at + 0.01);
    g.gain.exponentialRampToValueAtTime(0.0001, at + dur);
    o.connect(g); g.connect(master); o.start(at); o.stop(at + dur + 0.05);
  }
  function burst(at, dur, freq, q, vol, type = 'bandpass') {
    const src = ctx.createBufferSource(); src.buffer = noiseBuffer(dur + 0.05);
    const f = ctx.createBiquadFilter(); f.type = type; f.frequency.value = freq; f.Q.value = q;
    const g = ctx.createGain(); g.gain.setValueAtTime(vol, at); g.gain.exponentialRampToValueAtTime(0.0001, at + dur);
    src.connect(f); f.connect(g); g.connect(master); src.start(at); src.stop(at + dur + 0.05);
  }

  return {
    start,
    /** 0..1: how worked up the crowd is; call every frame. */
    setHype(v) {
      hype = v;
      if (!ctx) return;
      const t = ctx.currentTime;
      crowdGain.gain.setTargetAtTime(0.05 + 0.30 * v, t, 0.12);
      crowdFilter.frequency.setTargetAtTime(520 + 900 * v, t, 0.2);
    },
    whistle() { if (!ready()) return; const t = ctx.currentTime; tone(2350, t, 0.5, 'triangle', 0.22); tone(2385, t, 0.5, 'sine', 0.12); },
    kick(power = 0.7) { if (!ready()) return; const t = ctx.currentTime; tone(170, t, 0.12, 'sine', 0.5 + 0.3 * power, 55); burst(t, 0.05, 1500, 0.7, 0.4); },
    glove(strength = 0.7) { if (!ready()) return; const t = ctx.currentTime; burst(t, 0.09, 900, 0.8, 0.5 + 0.4 * strength); tone(120, t, 0.1, 'sine', 0.4, 60); },
    post() { if (!ready()) return; const t = ctx.currentTime; tone(830, t, 0.5, 'triangle', 0.3); tone(1240, t, 0.35, 'sine', 0.2); burst(t, 0.03, 2500, 1, 0.3); },
    net() { if (!ready()) return; const t = ctx.currentTime; burst(t, 0.35, 3200, 0.4, 0.22, 'highpass'); },
    bounce() { if (!ready()) return; const t = ctx.currentTime; tone(110, t, 0.07, 'sine', 0.25, 60); },
    click() { if (!ready()) return; tone(660, ctx.currentTime, 0.05, 'square', 0.08); },
    groan() { if (!ready()) return; const t = ctx.currentTime; burst(t, 1.1, 260, 0.9, 0.5, 'lowpass'); },
    toggle() { enabled = !enabled; if (master) master.gain.setTargetAtTime(enabled ? 0.9 : 0, ctx.currentTime, 0.03); return enabled; },
    get enabled() { return enabled; },
  };
}
