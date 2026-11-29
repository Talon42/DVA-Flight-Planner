// @vitest-environment jsdom

import { useState } from "react";
import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import DetailsPanel from "../../components/DetailsPanel";
import { createFlightBoard } from "./flightBoard.model.js";
import { useFlightBoards, useFlightBoardsState } from "./useFlightBoards.hooks.js";
import { announcerListeners } from "../../components/layout/announcer";

afterEach(cleanup);

function buildFlight(flightId = "flight-1") {
  return {
    flightId,
    flightCode: "PAH103",
    flightNumber: "103",
    airline: "PAH",
    airlineName: "PNG Air",
    from: "AGGH",
    to: "AYPY",
    route: "AGGH-AYPY"
  };
}

function renderFlightBoardHook({
  entries = [],
  isScheduleCurrent,
  scheduleView = "flights",
  activeTourRows = [],
  scheduleFlights = [buildFlight()]
}) {
  const onOpenStaleScheduleBlocked = vi.fn();
  const initialBoard = createFlightBoard("Board 1", entries);

  const hook = renderHook(() => {
    const { flightBoards, getFlightBoards, setFlightBoards } = useFlightBoardsState([initialBoard]);
    const boardState = useFlightBoards({
      activeFlightBoardId: initialBoard.id,
      activeTourRows,
      flightBoards,
      isScheduleCurrent,
      onOpenStaleScheduleBlocked,
      schedule: { flights: scheduleFlights },
      scheduleView,
      getFlightBoards,
      setFlightBoards,
      tourFlightsByKey: new Map()
    });

    return { ...boardState, flightBoards };
  });

  return { hook, onOpenStaleScheduleBlocked };
}

function addFlight(hook, flightId, clickedRow = null) {
  let didAdd;
  act(() => {
    didAdd = hook.result.current.handleAddToFlightBoard(flightId, clickedRow);
  });
  return didAdd;
}

describe("useFlightBoards stale schedule add behavior", () => {
  it.each(["flights", "tours"])("reports the actual result for batched %s adds", (scheduleView) => {
    const tourFlight = {
      ...buildFlight(), isTourFlight: true, tourPath: "tour-1", tourRowId: "tour-row-1", tourLabel: "Pacific Tour"
    };
    const { hook, onOpenStaleScheduleBlocked } = renderFlightBoardHook({
      activeTourRows: [tourFlight],
      isScheduleCurrent: false,
      scheduleView
    });
    const listener = vi.fn();
    announcerListeners.add(listener);
    try {
      const id = scheduleView === "tours" ? "tour-row-1" : "flight-1";
      const board = scheduleView === "tours" ? "Pacific Tour" : "Board 1";
      const results = [];
      act(() => {
        results.push(hook.result.current.handleAddToFlightBoard(id));
        results.push(hook.result.current.handleAddToFlightBoard(id));
        hook.result.current.handleAddToFlightBoard("missing");
      });
      expect(results).toEqual([true, false]);
      expect(hook.result.current.flightBoard).toHaveLength(1);
      expect(onOpenStaleScheduleBlocked).toHaveBeenCalledOnce();
      expect(listener.mock.calls.map(([message]) => message.text)).toEqual([
        `PAH103 added to ${board}.`,
        `PAH103 is already on ${board}.`
      ]);
    } finally {
      announcerListeners.delete(listener);
    }
  });

  it("reports committed positions and rejects ineffective reorders and repeated removals", () => {
    const { hook } = renderFlightBoardHook({
      entries: [
        { boardEntryId: "a", linkedFlightId: "flight-a" },
        { boardEntryId: "b", linkedFlightId: "flight-b" },
        { boardEntryId: "c", linkedFlightId: "flight-c" }
      ]
    });

    act(() => {
      const { handleReorderFlightBoard: reorder, handleRemoveFromFlightBoard: remove } = hook.result.current;
      expect(reorder("a", "b", "before")).toBeNull();
      expect(reorder("a", "b", "after")).toEqual({ position: 2, total: 3 });
      expect(reorder("a", "c", "after")).toEqual({ position: 3, total: 3 });
      expect(remove("c")).toBe(true);
      expect(remove("c")).toBe(false);
    });
    expect(hook.result.current.flightBoard.map((entry) => entry.boardEntryId)).toEqual(["b", "a"]);
  });

  it("moves an expanded card with buttons and arrow keys, then focuses its neighbor after removal", () => {
    const initialBoard = createFlightBoard("Board 1", [
      { ...buildFlight(), boardEntryId: "a", flightCode: "PAH101", isStale: true },
      { ...buildFlight("flight-2"), boardEntryId: "b", flightCode: "PAH102", isStale: true }
    ]);
    function Board() {
      const boardState = useFlightBoardsState([initialBoard]);
      const [expandedId, setExpandedId] = useState("a");
      const board = useFlightBoards({
        ...boardState, activeFlightBoardId: initialBoard.id, expandedBoardFlightId: expandedId,
        setExpandedBoardFlightId: setExpandedId
      });
      return <DetailsPanel shortlist={board.shortlist} flightBoards={boardState.flightBoards}
        activeFlightBoardId={initialBoard.id} expandedBoardFlightId={expandedId}
        onToggleBoardFlight={board.handleToggleBoardFlight}
        onReorderFlightBoard={board.handleReorderFlightBoard}
        onRemoveFromFlightBoard={board.handleRemoveFromFlightBoard} />;
    }
    const { container } = render(<Board />);
    const handle = screen.getByRole("button", { name: "Reorder PAH101" });
    const moveDown = screen.getByRole("button", { name: "Move down" });
    expect(screen.getByRole("button", { name: "Move up" }).disabled).toBe(true);
    fireEvent.click(moveDown);
    expect(moveDown.disabled).toBe(true);
    expect(document.activeElement).toBe(handle);
    fireEvent.keyDown(handle, { key: "ArrowUp" });
    expect(document.activeElement).toBe(handle);
    expect(moveDown.disabled).toBe(false);
    expect(container.querySelector(".shortlist-item [data-reorder-handle]")).toBe(handle);

    fireEvent.click(screen.getByRole("button", { name: "Remove from Board" }));
    expect(document.activeElement).toBe(container.querySelector('[data-board-entry-trigger="b"]'));
    expect(screen.queryByRole("button", { name: "Reorder PAH101" })).toBeNull();
  });
  it("adds a flight without warning when the schedule is current", () => {
    const { hook, onOpenStaleScheduleBlocked } = renderFlightBoardHook({
      isScheduleCurrent: true
    });

    expect(addFlight(hook, "flight-1")).toBe(true);
    expect(hook.result.current.flightBoard).toHaveLength(1);
    expect(onOpenStaleScheduleBlocked).not.toHaveBeenCalled();
  });

  it("adds a regular flight before warning for a stale schedule", () => {
    const { hook, onOpenStaleScheduleBlocked } = renderFlightBoardHook({
      isScheduleCurrent: false
    });

    expect(addFlight(hook, "flight-1")).toBe(true);
    expect(hook.result.current.flightBoard).toHaveLength(1);
    expect(onOpenStaleScheduleBlocked).toHaveBeenCalledOnce();
  });

  it("adds a tour flight before warning for a stale schedule", () => {
    const tourFlight = {
      ...buildFlight("tour-flight-1"),
      isTourFlight: true,
      tourPath: "tour-1",
      tourRowId: "tour-row-1",
      tourLabel: "Pacific Tour"
    };
    const { hook, onOpenStaleScheduleBlocked } = renderFlightBoardHook({
      activeTourRows: [tourFlight],
      isScheduleCurrent: false,
      scheduleView: "tours",
      scheduleFlights: []
    });

    expect(addFlight(hook, "tour-row-1")).toBe(true);
    expect(hook.result.current.flightBoard).toHaveLength(1);
    expect(onOpenStaleScheduleBlocked).toHaveBeenCalledOnce();
  });

  it("does not warn when a stale-schedule flight is already on the board", () => {
    const { hook, onOpenStaleScheduleBlocked } = renderFlightBoardHook({
      entries: [{ linkedFlightId: "flight-1" }],
      isScheduleCurrent: false
    });

    expect(addFlight(hook, "flight-1")).toBe(false);
    expect(hook.result.current.flightBoard).toHaveLength(1);
    expect(onOpenStaleScheduleBlocked).not.toHaveBeenCalled();
  });

  it("does not warn when a stale-schedule flight cannot be matched", () => {
    const { hook, onOpenStaleScheduleBlocked } = renderFlightBoardHook({
      isScheduleCurrent: false
    });

    expect(addFlight(hook, "missing-flight")).toBe(false);
    expect(hook.result.current.flightBoard).toHaveLength(0);
    expect(onOpenStaleScheduleBlocked).not.toHaveBeenCalled();
  });

  it("does not warn when a completed DVA tour leg is rejected", () => {
    const tourFlight = {
      ...buildFlight("tour-flight-1"),
      isCompleted: true,
      completionSource: "deltava-logbook",
      isTourFlight: true,
      tourPath: "tour-1",
      tourRowId: "tour-row-1"
    };
    const { hook, onOpenStaleScheduleBlocked } = renderFlightBoardHook({
      activeTourRows: [tourFlight],
      isScheduleCurrent: false,
      scheduleView: "tours",
      scheduleFlights: []
    });

    expect(addFlight(hook, "tour-row-1")).toBe(false);
    expect(hook.result.current.flightBoard).toHaveLength(0);
    expect(onOpenStaleScheduleBlocked).not.toHaveBeenCalled();
  });
});
