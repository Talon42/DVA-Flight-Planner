import { useRef } from "react";
import { cn } from "../ui/cn";
import { modalBackdropClassName } from "../ui/patterns";
import { useModalFocus } from "./useModalFocus";

// Provides the shared backdrop used by app-level dialogs and embedded overlays.
// Every dialog rendered inside it gets modal focus handling: focus moves in, Tab stays in,
// the rest of the page is inert, Escape closes (via onEscape, else onClick), and focus returns.
export default function ModalBackdrop({
  children,
  onClick,
  onEscape,
  className = "",
  variant = "fullscreen"
}) {
  const backdropRef = useRef(null);
  useModalFocus(backdropRef, {
    onEscape: onEscape ?? (onClick ? () => onClick() : undefined),
    layer: variant === "embedded" ? 0 : 1
  });

  const variantClassName =
    variant === "embedded"
      ? "absolute inset-0 z-[60] flex min-h-full w-full items-center-safe justify-center overflow-auto p-4 data-[modal-active]:z-[75] bp-1024:p-3"
      : "fixed inset-0 z-50 grid place-items-center-safe overflow-auto p-4 data-[modal-active]:z-[90] bp-1024:p-3";

  return (
    <div
      ref={backdropRef}
      className={cn(variantClassName, modalBackdropClassName, className)}
      role="presentation"
      onClick={(event) => {
        if (event.target !== event.currentTarget || !event.currentTarget.hasAttribute("data-modal-active")) return;
        event.stopPropagation();
        onClick?.(event);
      }}
    >
      {children}
    </div>
  );
}
