import { useLayoutEffect, useRef } from "react";

const FOCUSABLE_SELECTOR = "a[href], area[href], button, input:not([type='hidden']), select, textarea, iframe, [contenteditable='true'], [tabindex]";
const modalStack = [];
const ownedInert = new Set();
let observer;

function canFocus(element) {
  return element instanceof HTMLElement &&
    element.isConnected &&
    !element.matches(":disabled") &&
    !element.closest("[inert], [hidden], [aria-hidden='true']") &&
    (element.checkVisibility?.({ visibilityProperty: true }) ??
      (getComputedStyle(element).display !== "none" && getComputedStyle(element).visibility !== "hidden"));
}

function getTabStops(container) {
  return [...container.querySelectorAll(FOCUSABLE_SELECTOR)].filter(
    (element) => element.tabIndex >= 0 && canFocus(element)
  );
}

function getTopModal() {
  // A fullscreen overlay covers embedded workspace dialogs. A child covers its own parent.
  return modalStack.reduce((top, modal) => {
    if (!top || top.container.contains(modal.container)) return modal;
    if (modal.container.contains(top.container)) return top;
    return modal.layer >= top.layer ? modal : top;
  }, null);
}

function syncInert(top) {
  const blocked = new Set();
  observer?.disconnect();
  for (let node = top?.container; node?.parentElement && node !== document.body; node = node.parentElement) {
    const parent = node.parentElement;
    observer?.observe(parent, { childList: true });
    for (const sibling of parent.children) {
      if (sibling !== node && !sibling.matches("script, style, [data-a11y-live]")) {
        blocked.add(sibling);
      }
    }
  }

  // Release only attributes this manager added, including when a covered dialog becomes active.
  for (const element of ownedInert) {
    if (!blocked.has(element)) {
      element.removeAttribute("inert");
      ownedInert.delete(element);
    }
  }
  for (const element of blocked) {
    if (!element.hasAttribute("inert")) {
      element.setAttribute("inert", "");
      ownedInert.add(element);
    }
  }
}

function focusModal(modal, preferred) {
  const { container } = modal;
  if (container.contains(preferred) && canFocus(preferred)) {
    preferred.focus({ preventScroll: true });
    return;
  }
  const initial = [...container.querySelectorAll("[data-autofocus]")].find(canFocus);
  (initial || getTabStops(container)[0] || container).focus();
}

function handleKeyDown(event) {
  const top = getTopModal();
  if (!top || event.defaultPrevented) return;

  if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat) top.onEscape.current?.(event);
    return;
  }
  if (event.key !== "Tab") return;

  const stops = getTabStops(top.container);
  const first = stops[0];
  const last = stops.at(-1);
  const current = document.activeElement;
  if (!first) {
    event.preventDefault();
    if (!top.container.contains(current)) focusModal(top);
    return;
  }
  if (!stops.includes(current) || current === (event.shiftKey ? first : last)) {
    event.preventDefault();
    (event.shiftKey ? last : first).focus();
  }
}

function handleFocusIn(event) {
  const top = getTopModal();
  if (top && !top.container.contains(event.target)) focusModal(top);
}

// Keeps blocking overlays in one focus stack, including overlays mounted in a portal.
export function useModalFocus(containerRef, { onEscape, layer = 1 } = {}) {
  const onEscapeRef = useRef(onEscape);
  useLayoutEffect(() => {
    onEscapeRef.current = onEscape;
  }, [onEscape]);

  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container) return undefined;

    const previous = getTopModal();
    const activeElement = document.activeElement;
    const opener = container.contains(activeElement) ? null : activeElement;
    const tabIndexAdded = !container.hasAttribute("tabindex");
    if (tabIndexAdded) container.tabIndex = -1;
    const modal = { container, layer, onEscape: onEscapeRef, opener };
    modalStack.push(modal);

    if (!previous) {
      document.addEventListener("keydown", handleKeyDown);
      document.addEventListener("focusin", handleFocusIn);
      // A new sibling can mount without opening a dialog. Cover it while the stack is active.
      observer = new MutationObserver(() => syncInert(getTopModal()));
    }

    const top = getTopModal();
    if (top !== previous) {
      previous?.container.removeAttribute("data-modal-active");
      top.container.setAttribute("data-modal-active", "");
    }
    syncInert(top);
    if (top !== previous && !top.container.contains(document.activeElement)) focusModal(top);

    return () => {
      const wasTop = getTopModal() === modal;
      modalStack.splice(modalStack.indexOf(modal), 1);
      container.removeAttribute("data-modal-active");
      if (tabIndexAdded) container.removeAttribute("tabindex");
      for (const remaining of modalStack) {
        if (container.contains(remaining.opener)) remaining.opener = modal.opener;
      }
      const next = getTopModal();
      syncInert(next);
      if (wasTop && next) {
        next.container.setAttribute("data-modal-active", "");
        focusModal(next, modal.opener);
      } else if (!next) {
        observer = null;
        document.removeEventListener("keydown", handleKeyDown);
        document.removeEventListener("focusin", handleFocusIn);
        if (canFocus(modal.opener)) modal.opener.focus({ preventScroll: true });
      }
    };
  }, [containerRef, layer]);
}
