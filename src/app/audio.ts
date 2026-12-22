// Sparse positional hum for the walk prototype: 120 Hz fixture hum with buzz and flicker.
// Voices are a small fixed pool; the nearest fixtures drive frequency, gain and stereo pan.
import type { LightState } from '../core/index';

export interface AudioVoice {
  x: number;
  y: number;
  state: LightState;
  phase: number;
}

const MAX_VOICES = 4;
const AUDIBLE_RADIUS = 18;

export class HumAudio {
  enabled = false;
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  private chains: Array<{ osc: OscillatorNode; harm: OscillatorNode; harmGain: GainNode; gain: GainNode; pan: StereoPannerNode }> = [];
  private noiseGain: GainNode | null = null;

  private build(): void {
    const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctor) throw new Error('WebAudio not supported');
    const ctx = new Ctor();
    this.ctx = ctx;
    const master = ctx.createGain();
    master.gain.value = 0;
    master.connect(ctx.destination);
    this.master = master;

    // Low brown-noise room tone.
    const len = Math.floor(ctx.sampleRate * 2);
    const noiseBuf = ctx.createBuffer(1, len, ctx.sampleRate);
    const nd = noiseBuf.getChannelData(0);
    let last = 0;
    for (let i = 0; i < len; i++) {
      const white = Math.random() * 2 - 1;
      last = (last + 0.02 * white) / 1.02;
      nd[i] = last * 3.2;
    }
    const noise = ctx.createBufferSource();
    noise.buffer = noiseBuf;
    noise.loop = true;
    const noiseLp = ctx.createBiquadFilter();
    noiseLp.type = 'lowpass';
    noiseLp.frequency.value = 240;
    const noiseGain = ctx.createGain();
    noiseGain.gain.value = 0.035;
    noise.connect(noiseLp).connect(noiseGain).connect(master);
    noise.start();
    this.noiseGain = noiseGain;

    for (let i = 0; i < MAX_VOICES; i++) {
      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.value = 120;
      const harm = ctx.createOscillator();
      harm.type = 'triangle';
      harm.frequency.value = 240;
      const harmGain = ctx.createGain();
      harmGain.gain.value = 0.25;
      const lp = ctx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.value = 620;
      const gain = ctx.createGain();
      gain.gain.value = 0;
      let pan: StereoPannerNode;
      if (typeof ctx.createStereoPanner === 'function') {
        pan = ctx.createStereoPanner();
      } else {
        // Fallback: an unused panner-like pass-through.
        pan = ctx.createGain() as unknown as StereoPannerNode;
      }
      osc.connect(lp);
      harm.connect(harmGain).connect(lp);
      lp.connect(gain).connect(pan).connect(master);
      osc.start();
      harm.start();
      this.chains.push({ osc, harm, harmGain, gain, pan });
    }
  }

  async enable(): Promise<boolean> {
    try {
      if (!this.ctx) this.build();
      await this.ctx!.resume();
      this.enabled = true;
      const t = this.ctx!.currentTime;
      this.master!.gain.cancelScheduledValues(t);
      this.master!.gain.setTargetAtTime(0.9, t, 0.12);
      return true;
    } catch (err) {
      console.warn('audio unavailable', err);
      this.enabled = false;
      return false;
    }
  }

  disable(): void {
    this.enabled = false;
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    this.master?.gain.setTargetAtTime(0, t, 0.08);
    for (const c of this.chains) c.gain.gain.setTargetAtTime(0, t, 0.05);
    void this.ctx.suspend();
  }

  /** Pause or resume output while the walk view is hidden. */
  setPaused(paused: boolean): void {
    if (!this.ctx || !this.enabled) return;
    try {
      if (paused) void this.ctx.suspend();
      else void this.ctx.resume();
    } catch {
      /* ignore */
    }
  }

  async toggle(): Promise<boolean> {
    if (this.enabled) {
      this.disable();
      return false;
    }
    return this.enable();
  }

  update(voices: AudioVoice[], listener: { x: number; y: number; angle: number }): void {
    if (!this.enabled || !this.ctx) return;
    const ctx = this.ctx;
    const t = ctx.currentTime;
    const rightX = -Math.sin(listener.angle);
    const rightY = Math.cos(listener.angle);
    const live = voices
      .filter((v) => v.state !== 'dead')
      .map((v) => {
        const dx = v.x - listener.x;
        const dy = v.y - listener.y;
        return { v, dx, dy, d: Math.hypot(dx, dy) };
      })
      .filter((o) => o.d < AUDIBLE_RADIUS)
      .sort((a, b) => a.d - b.d)
      .slice(0, MAX_VOICES);

    for (let i = 0; i < this.chains.length; i++) {
      const ch = this.chains[i];
      const o = live[i];
      if (!o) {
        ch.gain.gain.setTargetAtTime(0, t, 0.09);
        continue;
      }
      const { v, dx, dy, d } = o;
      const att = 0.13 / (1 + d * d * 0.14);
      let stateFactor = 1;
      if (v.state === 'buzz') stateFactor = 1.45;
      else if (v.state === 'flicker') stateFactor = 0.5 + 0.5 * Math.abs(Math.sin(t * 10.5 + v.phase * 6.28));
      const detune = 1 + (v.phase - 0.5) * 0.012;
      ch.osc.frequency.setTargetAtTime(120 * detune, t, 0.05);
      ch.harm.frequency.setTargetAtTime(240 * detune, t, 0.05);
      ch.harmGain.gain.setTargetAtTime(v.state === 'buzz' ? 0.6 : 0.22, t, 0.05);
      ch.gain.gain.setTargetAtTime(att * stateFactor, t, 0.07);
      if ('pan' in ch.pan) {
        const pan = Math.max(-0.85, Math.min(0.85, ((dx * rightX + dy * rightY) / Math.max(0.6, d)) * 0.8));
        ch.pan.pan.setTargetAtTime(pan, t, 0.07);
      }
    }
  }

  dispose(): void {
    this.enabled = false;
    try {
      void this.ctx?.close();
    } catch {
      /* ignore */
    }
    this.ctx = null;
    this.master = null;
    this.chains = [];
  }
}
