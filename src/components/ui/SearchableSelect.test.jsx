// @vitest-environment jsdom
import { useState } from "react";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import ModalBackdrop from "../layout/ModalBackdrop.jsx";
import { SearchableMultiSelect } from "./SearchableSelect.jsx";

const OPTIONS = [
  { value: "A", label: "Alpha" },
  { value: "B", label: "Bravo" },
  { value: "C", label: "Charlie" }
];

function StatefulMultiSelect() {
  const [selectedValues, setSelectedValues] = useState([]);

  return (
    <SearchableMultiSelect
      label="Aircraft"
      placeholder="Search aircraft"
      emptyLabel="No aircraft"
      options={OPTIONS}
      selectedValues={selectedValues}
      onChange={setSelectedValues}
    />
  );
}

describe("SearchableMultiSelect interactions", () => {
  afterEach(cleanup);

  it("filters options, adds a selection, and removes it from the rendered chip", () => {
    render(<StatefulMultiSelect />);

    fireEvent.click(screen.getByRole("button", { name: "Aircraft All" }));
    const search = screen.getByPlaceholderText("Search aircraft");
    fireEvent.change(search, { target: { value: "bra" } });

    expect(screen.getByRole("button", { name: "Bravo" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Alpha" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Bravo" }));
    expect(screen.getByText("1 selected")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "B, remove" }));
    expect(screen.getByText("All")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "B, remove" })).toBeNull();
  });

  it("closes the selection dialog with Escape without changing values", () => {
    render(<StatefulMultiSelect />);

    fireEvent.click(screen.getByRole("button", { name: "Aircraft All" }));
    expect(screen.getByRole("dialog", { name: "Select Aircraft" })).toBeTruthy();

    fireEvent.keyDown(document.activeElement, { key: "Escape" });

    expect(screen.queryByRole("dialog", { name: "Select Aircraft" })).toBeNull();
    expect(screen.getByText("All")).toBeTruthy();
  });
});

describe("SearchableMultiSelect accessibility", () => {
  afterEach(cleanup);

  it.each([true, false])("keeps focus in the picker after pinning a focused option (searchable=%s)", (searchable) => {
    function PinnedSelect() {
      const [selectedValues, setSelectedValues] = useState([]);
      return <SearchableMultiSelect label="Aircraft" options={OPTIONS} selectedValues={selectedValues}
        onChange={setSelectedValues} showPinnedSelectedBlockForMultiple hideChips searchable={searchable} />;
    }
    render(<PinnedSelect />);
    const trigger = screen.getByRole("button", { name: "Aircraft All" });
    fireEvent.click(trigger);
    const option = screen.getByRole("button", { name: "Alpha" });
    option.focus();
    fireEvent.click(option);
    expect(option.isConnected).toBe(false);
    expect(document.activeElement).toBe(searchable
      ? screen.getByRole("searchbox")
      : screen.getByRole("button", { name: "Bravo" }));

    fireEvent.keyDown(document.activeElement, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Select Aircraft" })).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it.each(["anchored", "popover"])("keeps the %s portal interactive inside a modal", (presentation) => {
    const closeModal = vi.fn();
    const change = vi.fn();
    render(
      <ModalBackdrop onEscape={closeModal}>
        <section role="dialog" aria-modal="true" aria-label="Settings">
          <div className="overflow-hidden">
            <SearchableMultiSelect
              label="Aircraft" presentation={presentation} allowMultiple={false}
              placeholder="Search aircraft" emptyLabel="No aircraft" options={OPTIONS}
              selectedValues={[]} onChange={change}
            />
          </div>
        </section>
      </ModalBackdrop>
    );
    const trigger = screen.getByRole("button", { name: "Aircraft All" });
    fireEvent.click(trigger);
    const popup = within(screen.getByRole("dialog", { name: "Settings" })).getByRole("dialog", { name: "Select Aircraft" });
    expect(popup.closest("[inert]")).toBeNull();
    const first = popup.querySelector("button:not([disabled]), input");
    const last = within(popup).getByRole("button", { name: "Charlie" });
    expect(document.activeElement).toBe(within(popup).getByRole("searchbox"));
    last.focus();
    fireEvent.keyDown(last, { key: "Tab" });
    expect(document.activeElement).toBe(first);
    fireEvent.keyDown(first, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(last);
    fireEvent.keyDown(last, { key: "Escape" });
    expect(closeModal).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(trigger);
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("button", { name: "Alpha" }));
    expect(change).toHaveBeenCalledExactlyOnceWith(["A"]);
    expect(document.activeElement).toBe(trigger);
    fireEvent.keyDown(trigger, { key: "Escape" });
    expect(closeModal).toHaveBeenCalledOnce();
  });

  it("names the trigger from its label and value, and reports the popup state", () => {
    render(<StatefulMultiSelect />);
    const trigger = screen.getByRole("button", { name: "Aircraft All" });

    expect(trigger.getAttribute("aria-haspopup")).toBe("dialog");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("searchbox", { name: "Search Aircraft" })).toBeTruthy();
  });

  it("exposes the selected state of each option", () => {
    render(<StatefulMultiSelect />);
    fireEvent.click(screen.getByRole("button", { name: "Aircraft All" }));
    fireEvent.click(screen.getByRole("button", { name: "Bravo" }));

    const option = (name) => screen.getAllByRole("button", { name: new RegExp("^" + name) })
      .find((button) => button.classList.contains("multi-select__option"));
    expect(option("Bravo").getAttribute("aria-pressed")).toBe("true");
    expect(option("Alpha").getAttribute("aria-pressed")).toBe("false");
  });

  it("keeps a hidden label when the visible label is hidden", () => {
    render(
      <SearchableMultiSelect label="VATSIM Coverage" hideLabel options={OPTIONS} selectedValues={[]}
        onChange={() => {}} placeholder="Search" emptyLabel="None" />
    );

    expect(screen.getByRole("button", { name: "VATSIM Coverage All" })).toBeTruthy();
  });

  it("moves between options with the arrow keys", () => {
    render(<StatefulMultiSelect />);
    fireEvent.click(screen.getByRole("button", { name: "Aircraft All" }));
    const search = screen.getByRole("searchbox", { name: "Search Aircraft" });

    fireEvent.keyDown(search, { key: "ArrowDown" });
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Alpha" }));
    fireEvent.keyDown(document.activeElement, { key: "ArrowDown" });
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Bravo" }));
  });
});
