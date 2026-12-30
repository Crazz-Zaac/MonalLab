// MonalLab's spell checker (#253): nspell (MIT) in a worker, with a Hunspell
// dictionary from SCOWL (MIT AND BSD), so typing never waits for it.
import nspell from "nspell";

let spell = null;
self.onmessage = async (e) => {
  const m = e.data || {};
  try {
    if (m.type === "load") {
      const get = (f) => fetch(`${m.base}/${f}`).then((r) => { if (!r.ok) throw new Error(`${f}: ${r.status}`); return r.text(); });
      const [aff, dic] = await Promise.all([get("index.aff"), get("index.dic")]);
      spell = nspell(aff, dic);
      for (const w of m.personal || []) spell.add(w);
      self.postMessage({ type: "ready", lang: m.lang });
    } else if (!spell) {
      self.postMessage({ type: "error", message: "no dictionary yet" });
    } else if (m.type === "check") {
      self.postMessage({ type: "checked", words: m.words, bad: m.words.filter((w) => !spell.correct(w)) });
    } else if (m.type === "suggest") {
      self.postMessage({ type: "suggested", id: m.id, word: m.word, list: spell.suggest(m.word).slice(0, 6) });
    } else if (m.type === "add") {
      spell.add(m.word);
    } else if (m.type === "remove") {
      spell.remove(m.word);
    }
  } catch (err) {
    self.postMessage({ type: "error", message: String(err && err.message || err) });
  }
};
