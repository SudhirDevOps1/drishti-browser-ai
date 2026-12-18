export interface VoiceCandidate {
  name: string;
  lang: string;
}

export function cleanSpeechText(raw: string): string {
  return String(raw || '')
    .replace(/https?:\/\/\S+/gi, '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[*_`#>|[\]]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 1400);
}

export function pickBestVoice<T extends VoiceCandidate>(voices: T[], preferredLang: 'hi-IN' | 'en-IN'): T | null {
  if (!Array.isArray(voices) || voices.length === 0) return null;
  const isHindi = preferredLang === 'hi-IN';

  const priorityPatterns = isHindi
    ? [
        /google\s*हिन्दी/i,
        /google\s*hindi/i,
        /microsoft\s*swara.*natural/i,
        /microsoft\s*madhur.*natural/i,
        /^hi[-_]?in$/i,
        /^hi/i,
      ]
    : [
        /google\s*हिन्दी/i,
        /google\s*uk\s*english/i,
        /google\s*us\s*english/i,
        /microsoft\s*neerja.*natural/i,
        /^en[-_]?in$/i,
        /^hi[-_]?in$/i,
        /^en/i,
      ];

  for (const rx of priorityPatterns) {
    const match = voices.find((v) => rx.test(v.name) || rx.test(v.lang));
    if (match) return match;
  }
  return voices[0] || null;
}

let activeAudio: HTMLAudioElement | null = null;
let speechRequestSeq = 0;

function pcmL16ToWavDataUrl(base64Pcm: string, sampleRate = 24000): string {
  const bin = atob(base64Pcm);
  const pcmBytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) pcmBytes[i] = bin.charCodeAt(i);
  const wavHeader = new ArrayBuffer(44);
  const view = new DataView(wavHeader);
  const writeStr = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + pcmBytes.length, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, pcmBytes.length, true);
  const combined = new Uint8Array(44 + pcmBytes.length);
  combined.set(new Uint8Array(wavHeader), 0);
  combined.set(pcmBytes, 44);
  let out = '';
  for (let i = 0; i < combined.length; i++) out += String.fromCharCode(combined[i]);
  return `data:audio/wav;base64,${btoa(out)}`;
}

export function stopSpeaking(): void {
  speechRequestSeq += 1;
  try {
    if (activeAudio) {
      activeAudio.pause();
      activeAudio = null;
    }
  } catch {}
  try {
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      window.speechSynthesis.cancel();
    }
  } catch {}
  try {
    if (typeof chrome !== 'undefined' && chrome.tts?.stop) {
      chrome.tts.stop();
    }
  } catch {}
}

export async function speakNaturalReply(
  rawText: string,
  lang: 'hi-IN' | 'en-IN' = 'hi-IN',
  callbacks?: { onStart?: () => void; onEnd?: () => void; rate?: number }
): Promise<void> {
  const rate = typeof callbacks?.rate === 'number' && callbacks.rate >= 0.7 && callbacks.rate <= 1.6 ? callbacks.rate : 1.0;
  const text = cleanSpeechText(rawText);
  if (!text) {
    callbacks?.onEnd?.();
    return;
  }
  stopSpeaking();
  const mySeq = ++speechRequestSeq;

  // 1. Try Google Gemini Native TTS via background vault if Gemini key is configured
  try {
    if (typeof chrome !== 'undefined' && chrome.runtime?.sendMessage) {
      const geminiAudio = await new Promise<{ ok?: boolean; mimeType?: string; data?: string } | null>((resolve) => {
        chrome.runtime.sendMessage({ type: 'GEMINI_TTS', text }, (res) => resolve(res || null));
      });
      if (mySeq !== speechRequestSeq) return;
      if (geminiAudio?.ok && geminiAudio.data) {
        const src = /L16/i.test(geminiAudio.mimeType || '')
          ? pcmL16ToWavDataUrl(geminiAudio.data, 24000)
          : `data:${geminiAudio.mimeType || 'audio/wav'};base64,${geminiAudio.data}`;
        const audio = new Audio(src);
        audio.playbackRate = rate;
        activeAudio = audio;
        audio.onplay = () => callbacks?.onStart?.();
        audio.onended = () => {
          activeAudio = null;
          callbacks?.onEnd?.();
        };
        audio.onerror = () => {
          activeAudio = null;
          callbacks?.onEnd?.();
        };
        await audio.play();
        return;
      }
    }
  } catch {}

  if (mySeq !== speechRequestSeq) return;
  const hasDevanagari = /[\u0900-\u097F]/.test(text);
  const effectiveLang: 'hi-IN' | 'en-IN' = hasDevanagari ? 'hi-IN' : lang;

  const tryChromeTts = () => {
    try {
      if (typeof chrome !== 'undefined' && chrome.tts?.speak) {
        callbacks?.onStart?.();
        chrome.tts.speak(text, {
          lang: effectiveLang,
          rate,
          onEvent: (ev) => {
            if (ev.type === 'end' || ev.type === 'interrupted' || ev.type === 'cancelled' || ev.type === 'error') {
              callbacks?.onEnd?.();
            }
          },
        });
        return true;
      }
    } catch {}
    return false;
  };

  if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
    try {
      const synth = window.speechSynthesis;
      const voices = synth.getVoices();
      const chosen = pickBestVoice(voices, effectiveLang);
      if (voices.length > 0 || !chrome?.tts?.speak) {
        const utter = new SpeechSynthesisUtterance(text);
        if (chosen) {
          utter.voice = chosen;
          utter.lang = chosen.lang || effectiveLang;
        } else {
          utter.lang = effectiveLang;
        }
        utter.rate = rate;
        utter.pitch = 1.0;
        utter.onstart = () => callbacks?.onStart?.();
        utter.onend = () => callbacks?.onEnd?.();
        utter.onerror = () => callbacks?.onEnd?.();
        synth.speak(utter);
        return;
      }
    } catch {}
  }

  if (!tryChromeTts()) {
    callbacks?.onEnd?.();
  }
}
