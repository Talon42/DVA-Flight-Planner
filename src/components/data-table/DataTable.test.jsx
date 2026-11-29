// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import DataTable from "./DataTable.jsx";

const columns = [
  { key: "date", label: "Date", minWidth: 120, sortable: true, sortKey: "date" },
  { key: "grade", label: "Landing grade", compactLabel: "Grade", minWidth: 200 },
  { key: "extra", label: "Optional", minWidth: 100, required: false, optionalGroup: "extra" }
];

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe.each([true, false])("DataTable horizontal fallback (virtualized=%s)", (virtualized) => {
  it("keeps required columns on one shared canvas and preserves interactions", () => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(267);
    const onSort = vi.fn();
    const onSelectRow = vi.fn();
    const { container } = render(<DataTable rows={[{ id: "one", date: "10-20-26", grade: "Optimal" }]}
      columns={columns} viewportWidth={1024} virtualized={virtualized} enableRowSelection
      selectedRowId="one" onSort={onSort} onSelectRow={onSelectRow} />);
    const region = screen.getByRole("region", { name: "Table columns" });
    expect(region.tabIndex).toBe(0);
    expect(region.firstElementChild.style.minWidth).toBe("320px");
    expect(screen.queryByText("Optional")).toBeNull();
    expect(screen.getByText("Optimal")).toBeTruthy();
    const row = screen.getAllByRole("row")[1];
    const header = container.querySelector('[data-layout-mode="fill"]');
    expect(header.style.gridTemplateColumns).toBe(row.style.gridTemplateColumns);
    expect(region.contains(header)).toBe(true);
    expect(region.contains(row)).toBe(true);
    expect(row.getAttribute("aria-selected")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "Date" }));
    expect(onSort).toHaveBeenCalledWith("date");
    fireEvent.keyDown(row, { key: "Enter" });
    expect(onSelectRow).toHaveBeenCalledWith("one", expect.objectContaining({ grade: "Optimal" }));
  });
});

describe("DataTable focus across virtual windows and result changes", () => {
  const rows = Array.from({ length: 16000 }, (_, index) => ({ id: index, date: String(index) }));
  const activeRow = () => screen.getAllByRole("row").slice(1).find((row) => row.tabIndex === 0);
  const press = (key) => fireEvent.keyDown(document.activeElement, { key });

  it("pages beyond the initial subset and reaches both ends without rendering the schedule", () => {
    const onActivateRow = vi.fn();
    render(<DataTable rows={rows} columns={columns} viewportWidth={1024} initialVisibleRows={4}
      visibleRowPage={4} visibleRowThreshold={1} onActivateRow={onActivateRow} />);
    act(() => activeRow().focus());
    press("PageDown");
    press("PageDown");
    press("PageDown");
    expect(Number(document.activeElement.dataset.rowIndex)).toBeGreaterThan(4);
    press("PageUp");
    press("End");
    expect(document.activeElement.dataset.rowIndex).toBe("15999");
    press("Enter");
    expect(onActivateRow).toHaveBeenCalledExactlyOnceWith(15999, rows[15999]);
    expect(screen.getAllByRole("row").length).toBeLessThan(40);
    press("Home");
    expect(document.activeElement.dataset.rowIndex).toBe("0");
  });

  it("keeps a tab stop after wheel scrolling and recovers the focused flight after sorting and filtering", () => {
    const displayedRows = rows.slice(0, 120);
    const table = (result) => <DataTable rows={result} columns={columns} viewportWidth={1024} />;
    const { container, rerender } = render(table(displayedRows));
    const scroller = container.querySelector(".flight-list");
    Object.defineProperties(scroller, {
      scrollHeight: { value: 4200 },
      clientHeight: { value: 140 }
    });
    fireEvent.scroll(scroller, { target: { scrollTop: 900 } });
    expect(Number(activeRow().dataset.rowIndex)).toBeGreaterThan(0);
    act(() => activeRow().focus());
    const focusedFlight = document.activeElement.textContent;
    rerender(table([...displayedRows].reverse()));
    expect(document.activeElement.textContent).toBe(focusedFlight);
    rerender(table([rows[0], rows[1]]));
    expect(document.activeElement).toBe(activeRow());
    expect(document.activeElement.textContent).toBe("0");
    rerender(table([]));
    expect(document.activeElement).toBe(screen.getByRole("region", { name: "Table columns" }));
  });

  it("keeps cell actions available from the active row without making every airport a tab stop", () => {
    const onAirport = vi.fn();
    render(<DataTable rows={rows.slice(0, 3)} columns={[{ ...columns[0], onCellClick: onAirport }]}
      viewportWidth={1024} />);
    const airportButton = (name) => within(screen.getByRole("grid")).getByRole("button", { name });
    expect(airportButton("0").tabIndex).toBe(0);
    expect(airportButton("1").tabIndex).toBe(-1);
    act(() => activeRow().focus());
    press("ArrowDown");
    expect(airportButton("0").tabIndex).toBe(-1);
    expect(airportButton("1").tabIndex).toBe(0);
    fireEvent.click(airportButton("1"));
    expect(onAirport).toHaveBeenCalledWith(rows[1], expect.any(Object), expect.any(Object));
  });

  it.each([true, false])("leaves focus outside after an intentional blur and refresh (virtualized=%s)", (virtualized) => {
    const table = (result) => (
      <DataTable rows={result} columns={columns} viewportWidth={1024} virtualized={virtualized} />
    );
    const { rerender } = render(table(rows.slice(0, 3)));
    act(() => activeRow().focus());
    act(() => document.activeElement.blur());
    expect(document.activeElement).toBe(document.body);
    rerender(table(rows.slice(1, 3)));
    expect(document.activeElement).toBe(document.body);
    expect(activeRow().textContent).toBe("1");
  });
});

describe.each([true, false])("DataTable grid semantics (virtualized=%s)", (virtualized) => {
  const rows = [
    { id: "a", date: "1", grade: "A" },
    { id: "b", date: "2", grade: "B" },
    { id: "c", date: "3", grade: "C" }
  ];

  it("exposes a named grid with column headers, sort state and a row count", () => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1024);
    render(<DataTable rows={rows} columns={columns} viewportWidth={1024} virtualized={virtualized}
      sort={{ key: "date", direction: "asc" }} onSort={() => {}} ariaLabel="Flight schedule"
      rowActionHint="Press Enter to add the focused flight." />);

    const grid = screen.getByRole("grid", { name: "Flight schedule" });
    expect(grid.getAttribute("aria-rowcount")).toBe("4");
    expect(grid.getAttribute("aria-describedby")).toBeTruthy();
    const dateHeader = screen.getAllByRole("columnheader")[0];
    expect(dateHeader.getAttribute("aria-sort")).toBe("ascending");
    expect(screen.getAllByRole("columnheader")[1].hasAttribute("aria-sort")).toBe(false);
  });

  it("keeps one row in the tab order and moves focus with the arrow keys", () => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1024);
    const onActivateRow = vi.fn();
    render(<DataTable rows={rows} columns={columns} viewportWidth={1024} virtualized={virtualized}
      onActivateRow={onActivateRow} />);

    const bodyRows = () => screen.getAllByRole("row").slice(1);
    expect(bodyRows().map((row) => row.tabIndex)).toEqual([0, -1, -1]);

    bodyRows()[0].focus();
    fireEvent.keyDown(bodyRows()[0], { key: "ArrowDown" });
    expect(bodyRows().map((row) => row.tabIndex)).toEqual([-1, 0, -1]);
    expect(document.activeElement).toBe(bodyRows()[1]);

    fireEvent.keyDown(bodyRows()[1], { key: "End" });
    expect(document.activeElement).toBe(bodyRows()[2]);

    fireEvent.keyDown(bodyRows()[2], { key: "Enter" });
    expect(onActivateRow).toHaveBeenCalledWith("c", expect.objectContaining({ grade: "C" }));
  });
});
