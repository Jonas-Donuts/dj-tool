// "Show descriptions" mode: hover anything to see what it does. Off by default; toggled from the header.

const RULES: [string, string][] = [
  ["#autosplit", "Automatically separate every loaded file into vocals, melody, bass and drums (stems) right after it loads."],
  ["label.auto", "Automatically separate every loaded file into vocals, melody, bass and drums (stems) right after it loads."],
  ["#helpMode", "Turn these hover descriptions on or off."],
  ["#recBtn", "Record everything you hear (both decks, EQ, effects, crossfader) to a WAV file. Press again to stop and save."],
  ["#recSave", "Save the finished recording to your computer."],
  ["#recDiscard", "Throw the recording away without saving."],
  ["#recMeter", "Level of the recording."],
  ["#recTime", "Length of the recording so far."],
  ["#fsBtn", "Switch the app to full screen (press Esc to leave)."],
  ["#spBtn", "Connect Spotify to fetch album covers for tracks that have no artwork. No music is played or downloaded from Spotify."],
  ["[id$=-title]", "Track title (from the file's tags, or the file name)."],
  ["[id$=-artist]", "Track artist."],
  ["[id$=-thumb]", "Track artwork."],
  [".badge", "Deck letter."],
  ["[id$=-bpm]", "Current tempo in beats per minute, including any tempo-slider change."],
  ["[id$=-tempo]", "How far the tempo is from the track's native speed."],
  ["[id$=-time]", "Position in the track / total length."],
  ["[id$=-keystat]", "Musical key of the track (Camelot code and name), detected from the audio. If key lock is off, it shows the key you actually hear after a tempo change."],
  ["[id$=-wave]", "Scrolling waveform: red = bass, green = mids, blue = treble. Drag it to scrub with sound. Scroll the mouse wheel to zoom."],
  ["[id$=-zoom]", "Scrolling waveform: red = bass, green = mids, blue = treble. Drag it to scrub with sound. Scroll the mouse wheel to zoom."],
  ["[id$=-over]", "Whole-track overview. Click or drag to jump anywhere. The lighter box is what the big waveform shows."],
  ["[id$=-practice]", "Load one of the built-in practice tracks (original, copyright-free)."],
  ["[id$=-drop]", "Click to browse for audio files, or drag files onto the window."],
  ["[id$=-zin]", "Zoom the waveform in (shorter time span)."],
  ["[id$=-zout]", "Zoom the waveform out (longer time span)."],
  ["[id$=-zlbl]", "How many seconds the waveform shows."],
  ["[id$=-phase]", "Beat alignment against the other deck. Centre = beats land together."],
  ["[id$=-jog]", "Jog wheel with the track's cover art. Drag left/right to nudge the speed (pitch bend). The centre shows BPM and time; it pulses red in the last 30 seconds."],
  ["[id$=-jbpm]", "Current BPM."],
  ["[id$=-jtime]", "Time played. The smaller number is time remaining."],
  ["[id$=-tempoSlider]", "Tempo slider, ±8%. Moving it breaks any sync lock."],
  ["[id$=-keylock]", "Key lock: keeps the song's pitch/key the same when you change the tempo. Off = pitch rises and falls with speed, like a record."],
  ["[id$=-reset]", "Return the tempo to the track's native BPM, using the speed chosen on the right."],
  ["[id$=-ramp]", "How fast the tempo returns to native: Immediate, or gradually over 4, 8 or 16 beats."],
  ["[id$=-cue]", "Cue: when stopped, sets the cue point; hold to preview and release to return. When playing, jumps back and stops."],
  ["[id$=-play]", "Play / pause."],
  ["[id$=-sync]", "Lock tempo and beats to the other deck. Moving the tempo slider unlocks."],
  ["[id$=-bendL]", "Hold to slow the deck down briefly."],
  ["[id$=-bendR]", "Hold to speed the deck up briefly."],
  ["[id$=-split]", "Separate this track into vocals, melody, bass and drums with an AI model running on your computer."],
  ["[id$=-stemsOn]", "Switch between the four stems and the original mix."],
  ["[id$=-stemStatus]", "Progress and status of the stem separation."],
  ["[id$=-modeCue]", "Pads set and trigger hot cues."],
  ["[id$=-modeLoop]", "Pads start automatic loops of 1/4 up to 32 beats."],
  ["[id$=-gL]", "Move the beat grid 5 ms earlier."],
  ["[id$=-gR]", "Move the beat grid 5 ms later."],
  ["[id$=-gAnchor]", "Snap the nearest beat to the playhead."],
  ["[id$=-gHalf]", "Halve the BPM (grid every second beat)."],
  ["[id$=-gDouble]", "Double the BPM."],
  ["[id$=-gOne]", "Mark the nearest beat as the first beat of a bar. Shortcut: Z (deck A) or M (deck B) while the track plays. Automix trusts a marked bar 1 and the library remembers it, even when the track is analysed again."],
  [".fx-row select:nth-of-type(1)", "Effect type."],
  [".fx-row select:nth-of-type(2)", "Effect length in beats (follows the track's tempo)."],
  [".fx-row input[type=range]", "Effect amount."],
  [".fx-on", "Turn this effect slot on or off."],
  ["[id$=-high]", "High (treble) EQ. Centre = flat, bottom = cut completely."],
  ["[id$=-mid]", "Mid EQ. Centre = flat, bottom = cut completely."],
  ["[id$=-low]", "Low (bass) EQ. Centre = flat, bottom = cut completely."],
  ["[id$=-filter]", "Filter knob. Turn left for a low-pass filter (LPF, removes highs), right for a high-pass filter (HPF, removes bass). Double-click to reset."],
  ["[id$=-lpf]", "LPF: low-pass filter. Lets low sounds through and removes highs."],
  ["[id$=-hpf]", "HPF: high-pass filter. Lets high sounds through and removes bass."],
  ["[id$=-fval]", "Current filter cutoff."],
  ["[id$=-vol]", "Channel volume fader."],
  ["#xfade", "Crossfader: blend between deck A and deck B. Double-click to centre."],
];

let on = false;
let tip: HTMLDivElement;
let current: HTMLElement | null = null;

function place(e: PointerEvent) {
  const pad = 16;
  const w = tip.offsetWidth, h = tip.offsetHeight;
  let x = e.clientX + pad, y = e.clientY + pad;
  if (x + w > innerWidth - 8) x = e.clientX - w - pad;
  if (y + h > innerHeight - 8) y = e.clientY - h - pad;
  tip.style.transform = `translate(${Math.max(8, x)}px, ${Math.max(8, y)}px)`;
}

/** Attach descriptions to every control (moves any native title into data-help) and wire up the hover bubble. */
export function initHelp(checkbox: HTMLInputElement) {
  for (const [sel, text] of RULES) document.querySelectorAll<HTMLElement>(sel).forEach((el) => { if (!el.dataset.help) el.dataset.help = text; });
  document.querySelectorAll<HTMLElement>("[title]").forEach((el) => {
    if (!el.dataset.help) el.dataset.help = el.title;
    el.removeAttribute("title"); // descriptions only appear when the mode is on
  });
  tip = document.createElement("div");
  tip.className = "helptip";
  document.body.appendChild(tip);
  checkbox.onchange = () => {
    on = checkbox.checked;
    document.body.classList.toggle("help-on", on);
    if (!on) hide();
  };
  document.addEventListener("pointermove", (e) => {
    if (!on) return;
    const el = (e.target as HTMLElement).closest?.("[data-help]") as HTMLElement | null;
    if (el !== current) {
      current?.classList.remove("help-target");
      current = el;
      if (el) { el.classList.add("help-target"); tip.textContent = el.dataset.help!; tip.classList.add("show"); }
      else tip.classList.remove("show");
    }
    if (el) place(e);
  });
  document.addEventListener("pointerleave", hide);
}

function hide() {
  current?.classList.remove("help-target");
  current = null;
  tip.classList.remove("show");
}
