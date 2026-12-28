import { useEffect, useRef } from "react";

/**
 * Keyboard and focus rules for the side panels, Settings and Task info.
 *
 * 1. Escape closes one panel, the topmost that is open. Settings lies above Task info.
 * 2. Escape never discards what a person is typing or choosing. In a field that holds text, and on a
 *    selection list whose list may be open, the key is left to the field and no panel closes. A selection
 *    list that merely has focus keeps nothing, so Escape closes the panel from there. A native dialog
 *    keeps the key itself.
 * 3. Opening a panel moves focus to the panel. Closing it gives focus back to the control that opened it,
 *    or to the panel's own button in the top bar when that control has gone or the panel was opened with
 *    nothing focused. Focus that a person has already moved elsewhere is left where it is.
 * 4. An open panel holds focus: Tab and Shift+Tab go round its controls and do not reach the page behind it.
 */
export type PanelName = "settings" | "task-info";

export interface PanelEntry {
  name: PanelName;
  open: boolean;
  close(): void;
}

const TEXT_FREE_INPUT_TYPES = new Set(["checkbox", "radio", "button", "submit", "reset", "file", "range", "color", "image", "hidden"]);

const FOCUSABLE = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled]):not([type='hidden'])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "[tabindex]:not([tabindex='-1'])",
].join(", ");

/**
 * Selection lists a person has opened and, as far as the page can tell, not yet closed. The page is not
 * told when a list opens or closes, so it is worked out from what opens one (a click, Space, Enter, F4,
 * Alt with an arrow) and what ends it (a choice, focus leaving, Escape).
 */
const listsThatMayBeOpen = new WeakSet<HTMLSelectElement>();

function opensList(event: KeyboardEvent): boolean {
  return event.key === " " || event.key === "Enter" || event.key === "F4" || (event.altKey && (event.key === "ArrowDown" || event.key === "ArrowUp"));
}

/** True when Escape pressed on this element belongs to the element, so that no panel may close on it. */
export function escapeBelongsTo(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  // An open list takes Escape to close itself. A list that only has focus has nothing to close.
  if (target instanceof HTMLSelectElement) return listsThatMayBeOpen.has(target);
  if (target instanceof HTMLTextAreaElement) return target.value.length > 0;
  if (target instanceof HTMLInputElement) return !TEXT_FREE_INPUT_TYPES.has(target.type) && target.value.length > 0;
  if (target.isContentEditable) return (target.textContent ?? "").length > 0;
  return false;
}

function panelElement(name: PanelName): HTMLElement | null {
  return document.querySelector<HTMLElement>(`[data-panel="${name}"]`);
}

function controlsIn(panel: HTMLElement): HTMLElement[] {
  return [...panel.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((element) => element.getClientRects().length > 0);
}

/**
 * Listens for Escape and Tab while a panel is open. `panels` is ordered from the topmost down, and
 * closing goes through each panel's own `close`, the same path its close button takes.
 */
export function usePanelKeys(panels: PanelEntry[]): void {
  const latest = useRef(panels);
  latest.current = panels;
  const anyOpen = panels.some((panel) => panel.open);

  useEffect(() => {
    if (!anyOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const top = latest.current.find((panel) => panel.open);
      if (!top) return;

      if (event.target instanceof HTMLSelectElement && opensList(event)) listsThatMayBeOpen.add(event.target);

      if (event.key === "Escape") {
        if (event.defaultPrevented || event.isComposing) return;
        if (escapeBelongsTo(event.target)) {
          // This Escape closes the list. The next one finds nothing open and closes the panel.
          if (event.target instanceof HTMLSelectElement) listsThatMayBeOpen.delete(event.target);
          return;
        }
        event.preventDefault();
        top.close();
        return;
      }

      if (event.key !== "Tab") return;
      const panel = panelElement(top.name);
      if (!panel) return;
      const controls = controlsIn(panel);
      const active = document.activeElement;
      if (!controls.length) {
        event.preventDefault();
        panel.focus({ preventScroll: true });
        return;
      }
      const first = controls[0]!;
      const last = controls[controls.length - 1]!;
      if (!active || !panel.contains(active)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      } else if (event.shiftKey && (active === first || active === panel)) {
        event.preventDefault();
        last.focus();
      }
    };
    const listOpened = (event: Event) => {
      if (event.target instanceof HTMLSelectElement) listsThatMayBeOpen.add(event.target);
    };
    const listEnded = (event: Event) => {
      if (event.target instanceof HTMLSelectElement) listsThatMayBeOpen.delete(event.target);
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("mousedown", listOpened, true);
    window.addEventListener("change", listEnded, true);
    window.addEventListener("focusout", listEnded, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("mousedown", listOpened, true);
      window.removeEventListener("change", listEnded, true);
      window.removeEventListener("focusout", listEnded, true);
    };
  }, [anyOpen]);
}

/** Moves focus into a panel when it opens and gives it back when the panel closes. */
export function usePanelFocus(name: PanelName, open: boolean): void {
  const opener = useRef<HTMLElement | null>(null);
  const wasOpen = useRef(false);

  useEffect(() => {
    if (open === wasOpen.current) return;
    wasOpen.current = open;
    const panel = panelElement(name);

    if (open) {
      const active = document.activeElement;
      opener.current = active instanceof HTMLElement && active !== document.body && !panel?.contains(active) ? active : null;
      panel?.focus({ preventScroll: true });
      return;
    }

    const active = document.activeElement;
    const leftBehind = !active || active === document.body || Boolean(active.closest(`[data-panel="${name}"], [data-panel-part="${name}"]`));
    const remembered = opener.current;
    opener.current = null;
    if (!leftBehind) return;
    const usable = (element: HTMLElement | null): element is HTMLElement =>
      Boolean(element) && element!.isConnected && !element!.matches(":disabled") && element!.getClientRects().length > 0;
    const target = usable(remembered) ? remembered : document.querySelector<HTMLElement>(`[data-opens="${name}"]`);
    target?.focus({ preventScroll: true });
  }, [name, open]);
}
