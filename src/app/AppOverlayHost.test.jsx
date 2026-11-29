// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import AppOverlayHost from "./AppOverlayHost.jsx";
import ModalBackdrop from "../components/layout/ModalBackdrop.jsx";

afterEach(cleanup);

describe("AppOverlayHost flight board repair prompt", () => {
  it("shows the proposed alternate flight and resolves Yes or Escape", () => {
    const onResolveRepairPrompt = vi.fn();
    const { rerender } = render(
      <AppOverlayHost
        repairPrompt={{
          type: "alternate-airline",
          airline: "DVA",
          from: "KLGA",
          to: "KDCA",
          candidateAirline: "AAL",
          candidateFlightCode: "AAL200",
          candidateDepartureLabel: "12:20 PM"
        }}
        onResolveRepairPrompt={onResolveRepairPrompt}
      />
    );

    expect(
      screen.getByRole("dialog", { name: "Use alternate airline for flight repair" }).textContent
    ).toContain("AAL200 departing at 12:20 PM");
    fireEvent.click(screen.getByRole("button", { name: "Yes" }));
    expect(onResolveRepairPrompt).toHaveBeenLastCalledWith(true);

    rerender(
      <AppOverlayHost
        repairPrompt={{
          type: "alternate-airline",
          airline: "DVA",
          from: "KLGA",
          to: "KDCA",
          candidateAirline: "AAL",
          candidateFlightCode: "AAL200",
          candidateDepartureLabel: "12:20 PM"
        }}
        onResolveRepairPrompt={onResolveRepairPrompt}
      />
    );
    fireEvent.keyDown(document.activeElement, { key: "Escape" });
    expect(onResolveRepairPrompt).toHaveBeenLastCalledWith(false);
  });

  it("shows a close-only message when the route is absent", () => {
    const onResolveRepairPrompt = vi.fn();
    render(
      <AppOverlayHost
        repairPrompt={{ type: "missing-route", from: "KLGA", to: "KDCA" }}
        onResolveRepairPrompt={onResolveRepairPrompt}
      />
    );

    expect(
      screen.getByRole("dialog", { name: "Flight not on today's schedule" }).textContent
    ).toContain("No flight from KLGA to KDCA exists on today’s schedule.");
    expect(screen.queryByRole("button", { name: "Yes" })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Close" }));
    fireEvent.click(document.activeElement);
    expect(onResolveRepairPrompt).toHaveBeenCalledWith(false);
  });
});

describe("modal dialog focus handling", () => {
  afterEach(cleanup);

  it("moves focus in, keeps Tab inside, makes the page inert and restores focus on close", () => {
    const opener = document.createElement("button");
    opener.textContent = "Open";
    document.body.appendChild(opener);
    opener.focus();

    const onResolveRepairPrompt = vi.fn();
    const { rerender } = render(
      <AppOverlayHost
        repairPrompt={{ type: "missing-route", from: "KLGA", to: "KDCA" }}
        onResolveRepairPrompt={onResolveRepairPrompt}
      />
    );

    const close = screen.getByRole("button", { name: "Close" });
    expect(document.activeElement).toBe(close);
    expect(opener.closest("[inert]")).toBeTruthy();

    fireEvent.keyDown(close, { key: "Tab" });
    expect(document.activeElement).toBe(close);

    rerender(<AppOverlayHost repairPrompt={null} onResolveRepairPrompt={onResolveRepairPrompt} />);
    expect(opener.closest("[inert]")).toBeNull();
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });

  it("keeps only the top sibling interactive and preserves independently inert elements", () => {
    const closeSettings = vi.fn();
    const resolveDelete = vi.fn();
    function Overlays({ settings, confirmation, sync }) {
      return (
        <>
          <div inert="keep"><button>Unavailable workspace</button></div>
          <button>Open workspace settings</button>
          <AppOverlayHost
            isSettingsOpen={settings}
            settingsTab="general"
            onCloseSettings={closeSettings}
            isDeleteUserDataConfirmOpen={confirmation}
            onResolveDeleteUserDataConfirmation={resolveDelete}
            isSyncing={sync}
          />
        </>
      );
    }
    const { rerender } = render(<Overlays />);
    const background = screen.getByRole("button", { name: "Open workspace settings" });
    background.focus();
    rerender(<Overlays settings confirmation />);
    const settings = screen.getByRole("dialog", { name: "Settings" });
    const confirmation = screen.getByRole("alertdialog");
    expect(settings.closest("[inert]")).toBeTruthy();
    expect(confirmation.closest("[inert]")).toBeNull();
    expect(confirmation.contains(document.activeElement)).toBe(true);

    rerender(<Overlays settings confirmation sync />);
    expect(confirmation.closest("[inert]")).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole("dialog", { name: "Delta Virtual sync in progress" }));
    fireEvent.keyDown(document.activeElement, { key: "Escape" });
    expect(resolveDelete).not.toHaveBeenCalled();
    expect(closeSettings).not.toHaveBeenCalled();

    rerender(<Overlays settings confirmation />);
    fireEvent.keyDown(document.activeElement, { key: "Escape" });
    expect(resolveDelete).toHaveBeenCalledExactlyOnceWith(false);
    expect(closeSettings).not.toHaveBeenCalled();
    rerender(<Overlays settings />);
    expect(settings.closest("[inert]")).toBeNull();
    expect(settings.contains(document.activeElement)).toBe(true);
    fireEvent.keyDown(document.activeElement, { key: "Escape" });
    expect(closeSettings).toHaveBeenCalledOnce();
    rerender(<Overlays />);
    expect(document.activeElement).toBe(background);
    expect(background.closest("[inert]")).toBeNull();
    expect(screen.getByText("Unavailable workspace").closest("[inert]")?.getAttribute("inert")).toBe("keep");
  });

  it("keeps a nested dialog active and restores its opener in the parent", () => {
    const closeParent = vi.fn();
    const closeChild = vi.fn();
    function Dialogs({ nested }) {
      return (
        <ModalBackdrop onEscape={closeParent}>
          <section role="dialog" aria-label="Parent">
            <button>Open child</button>
            {nested ? (
              <ModalBackdrop variant="embedded" onEscape={closeChild}>
                <section role="alertdialog" aria-label="Child"><button>Close child</button></section>
              </ModalBackdrop>
            ) : null}
          </section>
        </ModalBackdrop>
      );
    }
    const { rerender } = render(<Dialogs />);
    const opener = screen.getByRole("button", { name: "Open child" });
    expect(document.activeElement).toBe(opener);
    rerender(<Dialogs nested />);
    expect(opener.closest("[inert]")).toBeTruthy();
    fireEvent.keyDown(document.activeElement, { key: "Escape" });
    expect(closeChild).toHaveBeenCalledOnce();
    expect(closeParent).not.toHaveBeenCalled();
    rerender(<Dialogs />);
    expect(document.activeElement).toBe(opener);
    expect(opener.closest("[inert]")).toBeNull();
  });
});
