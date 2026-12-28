import type { ClipExtractorElements } from "./elements";
import { parseSourceSubjectSession, typedSubjectLabel } from "../lib/bidsPath";
import type { Species } from "../lib/species";
import { SEX_LEVELS, type ParticipantDetails, type Sex } from "../lib/participants";

// Who the selection shows: the delivery card's three optional fields for the subject's ID, sex and
// species. The ID names every file of a delivery (see lib/bidsPath.ts's behEntities) and the other two
// go into the dataset's participants table (see lib/participants.ts). None of the three is ever put in
// the address bar or in storage, unlike the description beside them: they can describe a person.

/** What the fields need from the page around them. */
export interface SubjectFieldsHost {
  /** Where in the archive the open video sits, or null for one that came from elsewhere. */
  sourcePath: () => string | null;
  /** True for a video on EMBER whose path the archive would not give when asked. */
  sourceUnread: () => boolean;
  /** True while a delivery is running, which holds the fields still: it names its files after them. */
  busy: () => boolean;
  /** Reads the species the archive's datasets use, to suggest beside the ones in the markup. */
  archiveSpecies: () => Promise<Species[]>;
  /** Called whenever one of the fields is edited. */
  changed: () => void;
}

export interface SubjectFields {
  /** The subject ID as typed. Whatever is in the field is safe to hand to `behEntities`, which puts the
   * video's own path first. */
  typedId: () => string;
  /** What there is to record about the subject, or null when the visitor has given nothing at all. */
  details: () => ParticipantDetails | null;
  /** Re-derives the fields, their warning signs and the line under them from the open video and the host's state. */
  render: () => void;
  /** Empties all three, for a video that is no longer open. */
  clear: () => void;
}

const FROM_ARCHIVE = "Set by the video's path on EMBER, so it cannot be changed here.";
const UNREAD = "EMBER did not say which subject this video shows. Reload the page to ask again.";
const NO_SUBJECT = "Needs a subject ID first.";

/** Puts the warning sign beside a field's name while the field cannot be set, with the reason on hover,
 * or takes it away for a null reason. */
function markLocked(sign: HTMLElement, reason: string | null): void {
  sign.hidden = reason === null;
  sign.title = reason ?? "";
  sign.setAttribute("aria-label", reason ?? "");
}

function isSex(value: string): value is Sex {
  return value in SEX_LEVELS;
}

/** Wires the fields up. Called once at boot; every listener below lives for the life of the page. */
export function createSubjectFields(els: ClipExtractorElements, host: SubjectFieldsHost): SubjectFields {
  const pathSubject = (): string | null => parseSourceSubjectSession(host.sourcePath()).sub;

  function details(): ParticipantDetails | null {
    const typed = pathSubject() === null;
    if (typed && typedSubjectLabel(els.subjectId.value) === null) return null;
    const sex = isSex(els.subjectSex.value) ? els.subjectSex.value : null;
    const species = els.subjectSpecies.value.trim() || null;
    return typed || sex || species ? { sex, species } : null;
  }

  /** Says what a typed ID comes down to, where that is not simply what was typed. */
  function renderNote(fromPath: string | null, label: string | null): void {
    const typed = els.subjectId.value.trim();
    if (fromPath !== null || !typed) els.subjectNote.textContent = "";
    else if (label === null) els.subjectNote.textContent = "This does not name a subject, so it counts as not given.";
    else if (typed === label || typed === `sub-${label}`) els.subjectNote.textContent = "";
    else {
      const saved = document.createElement("code");
      saved.textContent = `sub-${label}`;
      els.subjectNote.replaceChildren("Saved as ", saved);
    }
    els.subjectNote.hidden = els.subjectNote.textContent === "";
  }

  /** Adds the archive's species to the suggestions, under the ones already there. Asked for the first
   * time one of the fields is used, and again on the next use if that failed: the list in the markup is
   * what there is until then. */
  let speciesAsked = false;
  async function suggestArchiveSpecies(): Promise<void> {
    if (speciesAsked) return;
    speciesAsked = true;
    try {
      const listed = new Set(Array.from(els.speciesNames.options, (option) => option.value.toLowerCase()));
      const added = (await host.archiveSpecies()).filter(({ latin }) => !listed.has(latin.toLowerCase()));
      els.speciesNames.append(...added.map(({ latin, common }) => new Option(common, latin)));
    } catch {
      speciesAsked = false;
    }
  }

  function render(): void {
    const fromPath = pathSubject();
    // Not left open to be typed in: the archive may well name another.
    const unread = host.sourceUnread();
    // Read-only is also what says that the ID on screen is a path's own, and so goes when that video
    // does, where one typed by hand stays until the fields are cleared.
    if (fromPath !== null) els.subjectId.value = fromPath;
    else if (els.subjectId.readOnly) els.subjectId.value = "";
    els.subjectId.readOnly = fromPath !== null || unread;
    const label = fromPath ?? typedSubjectLabel(els.subjectId.value);
    els.subjectId.disabled = host.busy();
    // Nothing is recorded about a subject nobody named: every such animal is `sub-unknown`, and one
    // row cannot describe them all.
    for (const field of [els.subjectSex, els.subjectSpecies]) field.disabled = host.busy() || label === null;
    // Not for a running delivery: that holds every control on the card, and is over soon.
    markLocked(els.subjectIdLocked, unread ? UNREAD : fromPath === null ? null : FROM_ARCHIVE);
    for (const sign of [els.subjectSexLocked, els.subjectSpeciesLocked])
      markLocked(sign, label !== null ? null : unread ? UNREAD : NO_SUBJECT);
    renderNote(fromPath, label);
  }

  function clear(): void {
    for (const field of [els.subjectId, els.subjectSex, els.subjectSpecies]) field.value = "";
  }

  for (const field of [els.subjectId, els.subjectSex, els.subjectSpecies]) field.addEventListener("input", host.changed);
  for (const field of [els.subjectId, els.subjectSpecies]) field.addEventListener("focus", () => void suggestArchiveSpecies());

  return { typedId: () => els.subjectId.value, details, render, clear };
}
