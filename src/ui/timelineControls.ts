import type { ClipExtractorElements } from "./elements";
import { rulerLabel } from "../lib/format";
import {
  clamp,
  frameAt,
  fractionOf,
  hourMarks,
  rulerMarks,
  showsWindow,
  windowFor,
  windowHalfFrames,
  type TimelineView,
} from "../lib/timeline";
import type { SelectorMode, SleapVideoBackend } from "../lib/types";

// The controls under the player that say where in the recording things are: the trim track with its
// three markers and the band between them, the overview of the whole recording beneath it, and the
// three frame fields. The arithmetic is lib/timeline.ts's; everything here is the drawing of it and
// the pointer and keyboard handling. What a moved mark means for the rest of the page (the delivery
// card, the lighter playback copy, the address bar) stays with the host, which is told through
// `selectionChanged`.

/** What the controls read of the page's state, and the four fields they write. The host hands over
 * the one object its own code reads and writes, so a mark dragged here is the mark a delivery reads. */
export interface TimelineControlsState {
  readonly backend: SleapVideoBackend | null;
  readonly totalFrames: number;
  readonly fps: number;
  readonly mode: SelectorMode;
  readonly windowHalf: number;
  /** Written here: the playhead and the two marks, which travel with a panned window, and where the
   * window sits. */
  cur: number;
  inF: number | null;
  outF: number | null;
  viewCenter: number;
}

/** What the controls need from the page around them. */
export interface TimelineControlsHost {
  state: TimelineControlsState;
  /** True while a delivery is running, which leaves the delivery card's preview alone. */
  busy: () => boolean;
  /** The index of the recording's last frame; 0 while nothing is loaded. */
  lastFrame: () => number;
  /** The marked range, lowest frame first. */
  selRange: () => [number, number];
  /** Called after either mark has moved: what the rest of the page has to do about it, which ends
   * with `updateSelUI` below. */
  selectionChanged: () => void;
  seek: (frame: number, force?: boolean, extend?: boolean) => Promise<void>;
  stopPlay: () => void;
  /** Keeps the address bar in step with the marks and the playhead. */
  syncUrl: () => void;
  /** Re-derives what the delivery card says it will produce. */
  updateDeliveryPreview: () => void;
  /** Takes down the delivery card's line about the last delivery. */
  clearDeliveryOutcomes: () => void;
}

export interface TimelineControls {
  /** What the trim track currently spans. */
  view: () => TimelineView;
  /** Keeps a playing head inside the window by paging the window forward. */
  followPlayhead: () => void;
  /** Redraws the fields, the markers, the band and the overview from the host's state. */
  updateSelUI: () => void;
  /** Lays out the time gradations under the track. */
  buildRuler: () => void;
  /** Shows or hides the overview, and lays out its gradations. */
  refreshOverview: () => void;
}

/**
 * Wires the trim track, the overview and the frame fields into `els` and returns the handful of
 * things the host drives them by. Called once at boot; every listener below lives for the life of
 * the page.
 */
export function createTimelineControls(els: ClipExtractorElements, host: TimelineControlsHost): TimelineControls {
  const { state } = host;

  // ---- The stretch of the recording the trim track covers ----
  /** The window's half-width for the loaded source, in frames. */
  function halfFrames(): number {
    return windowHalfFrames(state.windowHalf, state.fps);
  }
  /** What the trim track currently spans: the whole video, or a window inside it once the video is
   * long enough that one track across all of it stops being a control anyone can aim. */
  function view(): TimelineView {
    return windowFor(state.totalFrames, state.viewCenter, halfFrames());
  }
  /** Moves the window, carrying the playhead and the snippet's ends along with it.
   *
   * The markers hold their place on the track while the recording slides underneath, rather than the
   * window sliding over markers pinned to the video: a snippet of the right length can then be pushed
   * across a day to find the moment it belongs to, which is the way a range this short is found in a
   * recording this long. Everything moves by the window's own travel, so a pan that runs into either
   * end of the recording stops the whole assembly together instead of squashing the range against the
   * boundary.
   *
   * Cheap by design: it moves indices and decodes nothing, so it can run on every pointer move of a
   * drag across a day-long recording. The frame the playhead lands on is decoded once, by settleView,
   * when the drag ends. */
  function setViewCenter(frame: number): void {
    const from = view().start;
    state.viewCenter = clamp(Math.round(frame), 0, host.lastFrame());
    const travel = view().start - from;
    if (travel !== 0) shiftMarkers(travel);
    buildRuler();
    updateSelUI();
  }

  /** Slides the playhead and either marked end by the window's own travel.
   *
   * A mark inside the window can never leave the recording this way: the window is itself clamped to
   * the video, so a mark at some offset into it lands inside wherever the window comes to rest. That
   * is what keeps the playhead exactly where the window left it, and keeps its two drawings, the
   * marker on the track and the hairline on the overview, reading the same frame.
   *
   * The clamp below therefore only ever bites on a mark that was already outside the window, which in
   * practice means an end still sitting on the video's own boundary because nothing has been marked
   * there yet. Such an end stays put while the rest travels, rather than holding the whole group
   * back: bounding the travel by the most constrained mark would freeze the playhead against a window
   * that kept moving, and the two drawings of it would then disagree. */
  function shiftMarkers(travel: number): void {
    const last = host.lastFrame();
    const slide = (frame: number): number => clamp(frame + travel, 0, last);
    state.cur = slide(state.cur);
    if (state.inF != null) state.inF = slide(state.inF);
    if (state.outF != null) state.outF = slide(state.outF);
  }

  /** Ends a pan of the window. The frames the markers have come to rest on are the snippet now, and
   * the playhead's frame is decoded: one decode for the whole drag, rather than one per pointer
   * move into a recording that is streamed a range request at a time. */
  function settleView(): void {
    if (!state.backend) return;
    host.selectionChanged();
    // Already on state.cur, so only a forced seek will fetch it; and never as a shift-extend, since a
    // pan is not the shift-held scrub that grows a range.
    void host.seek(state.cur, true, false);
  }
  /** Keeps a playing head inside the window by paging the window forward, rather than letting
   * playback run out through the edge of a track that then stops showing where it is. */
  function followPlayhead(): void {
    const { start, len } = view();
    if (state.cur >= start && state.cur < start + len) return;
    // Landing the playhead on the window's leading edge rather than at its centre: playback carries
    // on into fresh video instead of re-centring, and pages again when it reaches the end.
    state.viewCenter = state.cur + Math.floor(len / 2);
    // The gradations belong to the window, so they move with it; the markers and the overview are
    // redrawn by the updateSelUI() that every seek ends with.
    buildRuler();
  }

  /** Refreshes one of the editable readouts, unless it is the field being typed into: overwriting a
   * half-typed frame index mid-keystroke would make the field unusable. Its own commit handler puts it
   * back in step when the entry lands. */
  function setFrameField(input: HTMLInputElement, value: number | null): void {
    if (document.activeElement === input) return;
    input.value = value == null ? "" : String(value);
  }

  /** Places one trim handle and tells assistive technology where it now sits. `unset` marks an end
   * that is only sitting at the video's own boundary because nothing has been marked there yet.
   *
   * A frame outside the stretch the track covers is pinned to the edge it left through and flagged,
   * rather than positioned off the end of a track that does not reach it. The value it reports stays
   * the frame itself: the marker's range is the whole video however little of it is on screen. */
  function positionHandle(handle: HTMLElement, frame: number, at: TimelineView, unset: boolean): void {
    const t = fractionOf(at, frame);
    const outside = t < 0 || t > 1;
    handle.style.left = `${clamp(t, 0, 1) * 100}%`;
    handle.classList.toggle("unset", unset);
    handle.classList.toggle("outside", outside);
    handle.setAttribute("aria-valuemax", String(host.lastFrame()));
    handle.setAttribute("aria-valuenow", String(frame));
    handle.setAttribute("aria-valuetext", outside ? `frame ${frame}, outside the visible range` : `frame ${frame}`);
  }

  function updateSelUI(): void {
    // Every move of the marks, the playhead, the selector mode or the loaded video ends up here, so
    // this is where the address is kept in step with them.
    host.syncUrl();
    setFrameField(els.curVal, state.backend ? state.cur : null);
    setFrameField(els.inVal, state.inF);
    setFrameField(els.outVal, state.outF);
    const at = view();
    const [lo, hi] = host.selRange();
    // The band is hidden by an inline style rather than by `.video-only`, which a live inline display
    // would outrank; the markers beside it carry no inline display, so the class is enough for them.
    const banded = state.mode === "video" && (state.inF != null || state.outF != null);
    els.selfill.style.display = banded ? "block" : "none";
    // Clipped to the track, since either end may sit outside the stretch it covers. The border on a
    // clipped side comes off with it (see #selfill.clip-l/-r): the band stops at the edge of the
    // window there, not at the end of the snippet.
    const a = clamp(fractionOf(at, lo), 0, 1);
    const b = clamp(fractionOf(at, hi), 0, 1);
    els.selfill.style.left = `${a * 100}%`;
    els.selfill.style.width = `${(b - a) * 100}%`;
    els.selfill.classList.toggle("clip-l", fractionOf(at, lo) < 0);
    els.selfill.classList.toggle("clip-r", fractionOf(at, hi) > 1);
    positionHandle(els.inHandle, lo, at, state.inF == null);
    positionHandle(els.outHandle, hi, at, state.outF == null);
    // The playhead draws its own line through the track, so positioning the marker positions both.
    positionHandle(els.playHandle, state.cur, at, false);
    updateOverview(at);
    // Frame mode's output name tracks the current frame, so the preview follows every seek.
    if (!host.busy()) {
      host.updateDeliveryPreview();
      // In frame mode the playhead *is* the selection, so moving it retires an outcome describing
      // where the last frame went. (A snippet's in/out points go through selectionChanged instead.)
      if (state.mode === "frame") host.clearDeliveryOutcomes();
    }
  }

  // ---- Trim track: the two range handles that bound a snippet ----
  // The playhead keeps the native range input above this track, so scrubbing and trimming never
  // compete for the same drag: the top row only ever moves where you are looking, and this one only
  // ever moves what will be extracted.

  /** Lays out the time gradations under the track. Rebuilt whenever the stretch it covers changes,
   * since the spacing that suits a thirty-second clip is unreadable on a ten-minute one: the step is
   * chosen to land near six labelled divisions whatever the duration, then subdivided into fifths. */
  /** How a ruler draws one gradation: which classes its tick and label take. */
  interface RulerStyle {
    tickClass: string;
    labelClass: string;
  }

  /** How far across a ruler a label has to sit before it aligns inwards rather than centring on its
   * tick. One value for both rulers: their labels are set in the same type and aligned by the same
   * rule, so there is nothing for the two to differ on. */
  const LABEL_AT_END = 0.96;

  /** Appends one gradation (always a tick, and a label too when `text` is given) placed at `t`
   * across the ruler.
   *
   * `edgeAt` is the fraction the inward-alignment decision is made on, which is not always `t`: the
   * overview caps its ticks at the right-hand end but still asks whether the mark was past it, so an
   * hour landing beyond the recording reads as an end label rather than a centred one. It defaults to
   * `t`, which is what the trim track wants. */
  function appendTick(
    marks: DocumentFragment,
    style: RulerStyle,
    t: number,
    major: boolean,
    text: string | null,
    edgeAt: number = t,
  ): void {
    const position = `${t * 100}%`;
    const tick = document.createElement("div");
    tick.className = major ? `${style.tickClass} major` : style.tickClass;
    tick.style.left = position;
    marks.append(tick);
    if (text === null) return;
    const label = document.createElement("span");
    // The outermost labels align inwards; centred, they would hang off the ends of the track.
    const edge = edgeAt < 0.02 ? " at-start" : edgeAt > LABEL_AT_END ? " at-end" : "";
    label.className = `${style.labelClass}${edge}`;
    label.style.left = position;
    label.textContent = text;
    marks.append(label);
  }

  const SEL_RULER_STYLE: RulerStyle = { tickClass: "sel-tick", labelClass: "sel-tick-label" };
  const OVER_RULER_STYLE: RulerStyle = { tickClass: "over-tick", labelClass: "over-tick-label" };

  function buildRuler(): void {
    els.selRuler.replaceChildren();
    if (!state.backend || state.totalFrames <= 1 || !state.fps) return;
    const at = view();
    const marks = document.createDocumentFragment();
    for (const { frame, seconds, major } of rulerMarks(at, state.fps)) {
      appendTick(marks, SEL_RULER_STYLE, fractionOf(at, frame), major, major ? rulerLabel(seconds) : null);
    }
    els.selRuler.append(marks);
  }

  // ---- Overview: the whole recording, under the track that trims part of it ----
  /** Shows or hides the overview, and lays out its gradations for what it now spans. It arrives with
   * its width control, on the transport row, at the same length of recording: a width means nothing
   * without a window to apply it to, and a window means nothing without a width to set. */
  function refreshOverview(): void {
    const windowed = !!state.backend && showsWindow(state.totalFrames, state.fps);
    els.overviewWrap.hidden = !windowed;
    els.windowGroup.hidden = !windowed;
    buildOverviewRuler();
  }

  /** Lays out the hour gradations under the overview bar. Depends on how wide the bar is, so it is
   * rebuilt whenever that changes as well as when a recording opens. */
  function buildOverviewRuler(): void {
    els.overRuler.replaceChildren();
    if (els.overviewWrap.hidden) return;
    const marks = document.createDocumentFragment();
    for (const { frame, hour, labelled } of hourMarks(state.totalFrames, state.fps, els.overBar.clientWidth)) {
      const t = frame / Math.max(1, state.totalFrames - 1);
      appendTick(marks, OVER_RULER_STYLE, Math.min(1, t), labelled, labelled ? `${hour}:00` : null, t);
    }
    els.overRuler.append(marks);
  }

  /** Draws the window, the snippet and the playhead onto the whole recording. */
  function updateOverview(at: TimelineView): void {
    if (els.overviewWrap.hidden) return;
    const den = Math.max(1, state.totalFrames - 1);
    const pos = (frame: number) => `${clamp(frame / den, 0, 1) * 100}%`;
    els.overWin.style.left = pos(at.start);
    // Spans the frames it covers, first to last, on the same scale the marks below are placed on: a
    // width taken over the frame count rather than the span between them would leave the band and the
    // playhead inside it disagreeing about where the window ends.
    els.overWin.style.width = `${(Math.max(0, at.len - 1) / den) * 100}%`;
    els.overBar.setAttribute("aria-valuemax", String(den));
    els.overBar.setAttribute("aria-valuenow", String(at.start));
    els.overBar.setAttribute("aria-valuetext", `frames ${at.start} to ${Math.min(den, at.start + at.len - 1)} of ${state.totalFrames}`);
    const marked = state.mode === "video" && (state.inF != null || state.outF != null);
    els.overSel.style.display = marked ? "block" : "none";
    if (marked) {
      const [lo, hi] = host.selRange();
      els.overSel.style.left = pos(lo);
      els.overSel.style.width = `${((hi - lo) / den) * 100}%`;
    }
    els.overPlay.style.left = pos(state.cur);
  }

  /** Which frame a page x-coordinate on the overview bar falls on. */
  function overFrameAtClientX(clientX: number): number {
    const rect = els.overBar.getBoundingClientRect();
    if (rect.width <= 0) return 0;
    const t = clamp((clientX - rect.left) / rect.width, 0, 1);
    return Math.round(t * host.lastFrame());
  }

  // Pressing the bar outside the window sends the window there: the quick way across a recording,
  // and it takes the snippet with it, since the window and what it holds travel together. Pressing
  // inside it keeps the grab's offset, so the window slides with the pointer instead of jumping its
  // centre under it.
  let overGrab: number | null = null;
  els.overBar.addEventListener("pointerdown", (e) => {
    if (!state.backend) return;
    e.preventDefault();
    els.overBar.setPointerCapture(e.pointerId);
    els.overBar.classList.add("dragging");
    els.overBar.focus();
    host.stopPlay();
    const at = view();
    const frame = overFrameAtClientX(e.clientX);
    overGrab = frame >= at.start && frame < at.start + at.len ? state.viewCenter - frame : null;
    if (overGrab === null) setViewCenter(frame);
  });
  els.overBar.addEventListener("pointermove", (e) => {
    if (!els.overBar.hasPointerCapture(e.pointerId)) return;
    setViewCenter(overFrameAtClientX(e.clientX) + (overGrab ?? 0));
  });
  const releaseOverview = (e: PointerEvent): void => {
    if (!els.overBar.hasPointerCapture(e.pointerId)) return;
    els.overBar.releasePointerCapture(e.pointerId);
    els.overBar.classList.remove("dragging");
    overGrab = null;
    settleView();
  };
  els.overBar.addEventListener("pointerup", releaseOverview);
  els.overBar.addEventListener("pointercancel", releaseOverview);
  els.overBar.addEventListener("keydown", (e) => {
    if (!state.backend) return;
    const at = view();
    const last = host.lastFrame();
    // A minute, an hour, or the whole window: the three distances worth crossing on a bar that spans
    // a recording running for hours.
    const step = e.key === "PageUp" || e.key === "PageDown" ? at.len : Math.round(state.fps * (e.shiftKey ? 3600 : 60));
    const dir =
      e.key === "ArrowLeft" || e.key === "ArrowDown" || e.key === "PageDown"
        ? -1
        : e.key === "ArrowRight" || e.key === "ArrowUp" || e.key === "PageUp"
          ? 1
          : 0;
    const next = dir ? state.viewCenter + dir * step : e.key === "Home" ? 0 : e.key === "End" ? last : null;
    if (next === null) return;
    e.preventDefault();
    // The window-level shortcut handler would otherwise read the same arrow key as a seek too.
    e.stopPropagation();
    host.stopPlay();
    setViewCenter(next);
    settleView();
  });

  // The gradations under the overview are thinned to what the bar is wide enough to hold, so they
  // are laid out again whenever its width changes. It is the bar that is watched rather than the
  // window: while the player is still put away the bar has no width at all, which is how things
  // stand when a recording's marks are first asked for, and it is the bar coming into the page that
  // gives them something to be fitted to.
  new ResizeObserver(buildOverviewRuler).observe(els.overBar);

  /** Which frame a page x-coordinate falls on, across whatever stretch the track covers. */
  function frameAtClientX(clientX: number): number {
    const rect = els.selbar.getBoundingClientRect();
    if (rect.width <= 0) return 0;
    return frameAt(view(), (clientX - rect.left) / rect.width, state.totalFrames);
  }

  /** Writes both ends at once, materializing whichever was still unmarked: once a handle has been
   * dragged the range is a real one, and a band with a "—" at one end of it reads as a bug. */
  function setSelection(lo: number, hi: number): void {
    const last = host.lastFrame();
    const held = (frame: number) => clamp(Math.round(frame), 0, last);
    const nextIn = held(Math.min(lo, hi));
    const nextOut = held(Math.max(lo, hi));
    if (nextIn === state.inF && nextOut === state.outF) return;
    state.inF = nextIn;
    state.outF = nextOut;
    host.selectionChanged();
  }

  /** Moves one end to `frame`, stopping at the other rather than crossing it: a handle dragged past
   * its partner collapses the range instead of silently swapping the two.
   *
   * Moving one end also materializes the other, if nothing has been marked there yet, and it does so
   * at the edge of what the timeline covers rather than at the edge of the recording. On a whole-video
   * timeline those are the same frame and this is what it has always done; on a windowed one the
   * video's end is hours past the right of the track, and seeding from it would turn the first drag of
   * a marker into a snippet running from here to the end of the day. */
  function moveHandle(which: "in" | "out", frame: number): void {
    const at = view();
    const lo = state.inF ?? at.start;
    const hi = state.outF ?? at.start + at.len - 1;
    if (which === "in") setSelection(Math.min(frame, hi), hi);
    else setSelection(lo, Math.max(frame, lo));
  }

  /** Wires one marker: `read` is the frame it currently sits on, `move` is what dragging or arrowing it
   * does. All three markers on the track go through here, which is what makes the playhead behave like
   * the trim ends rather than like a second kind of control. */
  function wireHandle(handle: HTMLElement, read: () => number, move: (frame: number) => void): void {
    handle.addEventListener("pointerdown", (e) => {
      if (!state.backend) return;
      // Deliberately does not move the handle yet: a press that lands off-centre would jump it, and
      // the first pointermove is close enough behind to feel immediate anyway.
      e.preventDefault();
      handle.setPointerCapture(e.pointerId);
      handle.classList.add("dragging");
      handle.focus();
      host.stopPlay();
    });
    handle.addEventListener("pointermove", (e) => {
      if (!handle.hasPointerCapture(e.pointerId)) return;
      move(frameAtClientX(e.clientX));
    });
    const release = (e: PointerEvent) => {
      if (handle.hasPointerCapture(e.pointerId)) handle.releasePointerCapture(e.pointerId);
      handle.classList.remove("dragging");
    };
    handle.addEventListener("pointerup", release);
    handle.addEventListener("pointercancel", release);
    handle.addEventListener("keydown", (e) => {
      if (!state.backend) return;
      const last = host.lastFrame();
      const at = read();
      const step = e.shiftKey ? 10 : 1;
      const next =
        e.key === "ArrowLeft" || e.key === "ArrowDown"
          ? at - step
          : e.key === "ArrowRight" || e.key === "ArrowUp"
            ? at + step
            : e.key === "Home"
              ? 0
              : e.key === "End"
                ? last
                : null;
      if (next === null) return;
      e.preventDefault();
      // The window-level shortcut handler would otherwise read the same arrow key as a seek too.
      e.stopPropagation();
      move(clamp(next, 0, last));
    });
  }
  wireHandle(
    els.inHandle,
    () => host.selRange()[0],
    (frame) => moveHandle("in", frame),
  );
  wireHandle(
    els.outHandle,
    () => host.selRange()[1],
    (frame) => moveHandle("out", frame),
  );
  wireHandle(
    els.playHandle,
    () => state.cur,
    (frame) => void host.seek(frame),
  );

  // Pressing the bare track moves the playhead there: the thing most often moved, and the only one of
  // the three whose meaning does not depend on which mode the selector is in.
  els.selbar.addEventListener("pointerdown", (e) => {
    if (!state.backend || e.target !== els.selbar) return;
    host.stopPlay();
    void host.seek(frameAtClientX(e.clientX));
  });

  // Dragging the band between the handles slides the whole range, keeping its length: the usual way
  // to move a clip of the right duration onto the right moment.
  let bandDrag: { grabbedAt: number; lo: number; hi: number; moved: boolean } | null = null;
  els.selfill.addEventListener("pointerdown", (e) => {
    if (!state.backend) return;
    e.preventDefault();
    els.selfill.setPointerCapture(e.pointerId);
    const [lo, hi] = host.selRange();
    bandDrag = { grabbedAt: frameAtClientX(e.clientX), lo, hi, moved: false };
    host.stopPlay();
  });
  els.selfill.addEventListener("pointermove", (e) => {
    if (!bandDrag) return;
    const last = host.lastFrame();
    // Clamp the shift rather than either end, so sliding into a boundary stops the band there instead
    // of squashing it against the edge.
    const shift = clamp(frameAtClientX(e.clientX) - bandDrag.grabbedAt, -bandDrag.lo, last - bandDrag.hi);
    if (shift !== 0) bandDrag.moved = true;
    setSelection(bandDrag.lo + shift, bandDrag.hi + shift);
  });
  const releaseBand = (e: PointerEvent): void => {
    if (els.selfill.hasPointerCapture(e.pointerId)) els.selfill.releasePointerCapture(e.pointerId);
    // A press that never became a drag is a press on the track, and a press on the track means the
    // playhead. The band covers the middle of the track from the moment a video opens (see
    // resetSelection), so without this most of a seek control would quietly stop answering clicks.
    if (e.type === "pointerup" && bandDrag && !bandDrag.moved) void host.seek(bandDrag.grabbedAt);
    bandDrag = null;
  };
  els.selfill.addEventListener("pointerup", releaseBand);
  els.selfill.addEventListener("pointercancel", releaseBand);

  // ---- Frame-index entry ----
  /** Wires one readout as an entry field: `read` is what it shows, `apply` what a committed index
   * does. Anything unparseable or out of range is clamped or discarded, and the field is written back
   * either way, so what it shows is never a value the player is not actually on. */
  function wireFrameField(input: HTMLInputElement, read: () => number | null, apply: (frame: number) => void): void {
    const refresh = (): void => {
      const value = read();
      input.value = value == null ? "" : String(value);
    };
    const commit = (): void => {
      const typed = parseInt(input.value.trim(), 10);
      if (Number.isFinite(typed)) apply(clamp(typed, 0, host.lastFrame()));
      refresh();
    };
    input.addEventListener("change", commit);
    input.addEventListener("keydown", (e) => {
      if (e.key !== "Enter") return;
      e.preventDefault();
      commit();
    });
    // A field left mid-edit and abandoned goes back to what the player is on.
    input.addEventListener("blur", refresh);
  }

  wireFrameField(
    els.curVal,
    () => (state.backend ? state.cur : null),
    (frame) => {
      host.stopPlay();
      void host.seek(frame);
    },
  );
  wireFrameField(
    els.inVal,
    () => state.inF,
    (frame) => moveHandle("in", frame),
  );
  wireFrameField(
    els.outVal,
    () => state.outF,
    (frame) => moveHandle("out", frame),
  );

  return { view, followPlayhead, updateSelUI, buildRuler, refreshOverview };
}
