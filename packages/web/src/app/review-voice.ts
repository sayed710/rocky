import { el } from './dom.js';

/** Reads the coach's words with a voice installed on this device; nothing is sent anywhere. */
export function reviewVoice(doc: Document, ar: boolean, words: () => string, pause: () => void) {
  const t = (en: string, arabic: string): string => (ar ? arabic : en);
  const win = doc.defaultView;
  const speech = win?.speechSynthesis;
  const listen = t('Listen to explanation', 'اسمع الشرح');
  const status = el(doc, 'small', { class: 'rg-voice-status', role: 'status' });
  const button = el(doc, 'button', { type: 'button', class: 'button rg-icon' });
  let active: SpeechSynthesisUtterance | undefined;
  let cancelWait: (() => void) | undefined;
  const face = (name: string, busy: boolean): void => {
    button.textContent = busy ? '◼' : '🔊';
    button.title = name;
    button.setAttribute('aria-label', name);
  };
  function stop(): void {
    cancelWait?.();
    const playing = active;
    active = undefined;
    face(listen, false);
    status.textContent = '';
    if (playing) speech?.cancel();
  }
  /** `wait` allows one pause for voices that are still loading. */
  function read(wait: boolean): void {
    if (!speech || !win) return;
    const voices = speech.getVoices();
    if (wait && !voices.length) {
      status.textContent = t('Loading voices…', 'جارٍ تحميل الأصوات…');
      face(t('Cancel', 'إلغاء'), true);
      const retry = (): void => { stop(); read(false); };
      const timeout = setTimeout(retry, 3000);
      speech.addEventListener('voiceschanged', retry);
      cancelWait = () => {
        clearTimeout(timeout);
        speech.removeEventListener('voiceschanged', retry);
        cancelWait = undefined;
      };
      return;
    }
    const lang = ar ? 'ar' : 'en';
    const voice = voices.find((v) => v.localService && v.lang.toLowerCase().split(/[-_]/)[0] === lang);
    if (!voice) {
      status.textContent = t('No local English voice available. Check your device speech settings.',
        'لا يوجد صوت عربي محلي متاح. راجع إعدادات النطق على جهازك.');
      return;
    }
    const utterance = new win.SpeechSynthesisUtterance(words().replace(/[\u2066-\u2069]/g, ''));
    utterance.voice = voice;
    utterance.lang = voice.lang;
    utterance.onend = utterance.onerror = (event: SpeechSynthesisEvent) => {
      if (active !== utterance) return;
      active = undefined;
      stop();
      if (event.type === 'error') status.textContent = t('Playback failed. Try again.', 'تعذّر تشغيل الصوت. حاول مرة أخرى.');
    };
    active = utterance;
    status.textContent = '';
    face(t('Stop narration', 'أوقف الشرح الصوتي'), true);
    speech.speak(utterance);
  }
  button.addEventListener('click', () => {
    pause();
    if (active || cancelWait) stop();
    else read(true);
  });
  button.hidden = !speech || !win?.SpeechSynthesisUtterance;
  stop();
  return { button, status, stop, read: () => { stop(); if (!button.hidden) read(true); } };
}
