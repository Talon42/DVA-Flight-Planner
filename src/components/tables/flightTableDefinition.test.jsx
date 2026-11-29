import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { getFlightTableColumns } from "./flightTableDefinition.jsx";
import { applyOptionalColumnGroups, resolveColumnsForPreset } from "../data-table/tableUtils.js";
import { sortFlights } from "../../features/schedule/scheduleSort.selectors.js";

describe("schedule airport indicators", () => {
  it("preserves status labels and the original indicators outside the cell layout", () => {
    const departure = getFlightTableColumns({
      addonAirports: new Set(["KATL", "KSEA"]),
      vatsimCoverageIndex: { coveredAirports: new Set(["KATL", "KJFK"]) }
    }).find((column) => column.key === "from");

    for (const [code, status, cue] of [
      ["KATL", "Addon Airport & VATSIM ATC", "border-[rgba(22,132,95,0.35)]"],
      ["KSEA", "Addon Airport", "border-[rgba(47,143,203,0.35)]"],
      ["KJFK", "VATSIM ATC", "border-[rgba(183,121,31,0.35)]"],
      ["ZZZZ", "Unknown Airport", "repeating-linear-gradient"]
    ]) {
      const row = { from: code, missingAirportIcaos: ["ZZZZ"] };
      expect(departure.cellAriaLabel(row)).toContain(`${code}, ${status}`);
      const indicator = renderToStaticMarkup(departure.renderCell(row));
      expect(indicator).toContain("absolute -inset-x-1.5 -inset-y-1");
      expect(indicator).toContain(cue);
      expect(indicator).not.toMatch(/border-(double|dashed|solid|\[3px\])/);
    }
    expect(departure.cellAriaLabel({ from: "KLAX" })).toBe("KLAX. Show departure airport info");
  });
});

function getTimeColumns() {
  return getFlightTableColumns({ addonAirports: new Set() }).filter(
    (column) => column.role === "time" && column.key !== "blockMinutes"
  );
}

describe("schedule flight time columns", () => {
  it("presents and sorts schedule times using airport-local values", () => {
    const [departure, arrival] = getTimeColumns();
    const row = {
      localDepartureClock: "21:30",
      localArrivalClock: "10:59",
      stdLocal: "2026-08-11T21:30:00-04:00",
      staLocal: "2026-08-12T10:59:00+02:00"
    };

    expect(departure.label).toBe("STD Local");
    expect(departure.ariaLabel).toBe("Scheduled Time of Departure Local");
    expect(departure.sortKey).toBe("localDepartureClock");
    expect(departure.renderCell(row)).toBe("21:30");

    expect(arrival.label).toBe("STA Local");
    expect(arrival.ariaLabel).toBe("Scheduled Time of Arrival Local");
    expect(arrival.sortKey).toBe("localArrivalClock");
    expect(arrival.renderCell(row)).toBe("10:59");
  });

  it("sorts by the same local wall-clock values that are displayed", () => {
    const rows = [
      { flightId: "late-local", localDepartureClock: "21:30", stdUtcMillis: 1 },
      { flightId: "early-local", localDepartureClock: "06:00", stdUtcMillis: 2 }
    ];

    expect(sortFlights(rows, { key: "localDepartureClock", direction: "asc" }).map((row) => row.flightId)).toEqual([
      "early-local",
      "late-local"
    ]);
  });
});

describe("schedule flight aircraft column", () => {
  it("appears after Arrival with the standard and compact labels", () => {
    const columns = getFlightTableColumns({ addonAirports: new Set() });
    const arrivalIndex = columns.findIndex((column) => column.key === "to");
    const aircraft = columns[arrivalIndex + 1];
    const standardAircraft = resolveColumnsForPreset(columns, 1400, "standard").find(
      (column) => column.key === "equipmentType"
    );
    const compactAircraft = resolveColumnsForPreset(columns, 1024, "compact").find(
      (column) => column.key === "equipmentType"
    );

    expect(aircraft.key).toBe("equipmentType");
    expect(aircraft.label).toBe("Aircraft");
    expect(aircraft.compactLabel).toBe("Type");
    expect(standardAircraft.label).toBe("Aircraft");
    expect(compactAircraft.label).toBe("Type");
    expect(aircraft.ariaLabel).toBe("Aircraft Type");
    expect(aircraft.sortKey).toBe("equipmentType");
    expect(aircraft.role).toBe("shortCode");
  });

  it("renders the parsed equipment type without mapping and falls back when missing", () => {
    const aircraft = getFlightTableColumns({ addonAirports: new Set() }).find(
      (column) => column.key === "equipmentType"
    );

    expect(aircraft.renderCell({ equipmentType: "B738" })).toBe("B738");
    expect(aircraft.renderCell({})).toBe("—");
  });

  it("uses the shared non-Airline sizing profile", () => {
    const columns = getFlightTableColumns({ addonAirports: new Set() });
    const airline = columns.find((column) => column.key === "airlineName");
    const nonAirline = columns.filter((column) => column.key !== "airlineName");

    expect(airline.minWidth).toBe(176);
    expect(airline.fr).toBe(1.2);
    expect(nonAirline.every((column) => column.compactMinWidth === 72)).toBe(true);
    expect(nonAirline.every((column) => column.minWidth === 96)).toBe(true);
    expect(nonAirline.every((column) => column.fr === 0.75)).toBe(true);
  });

  it("is the first optional schedule group removed by measured-width fitting", () => {
    const columns = getFlightTableColumns({ addonAirports: new Set() });
    const aircraft = columns.find((column) => column.key === "equipmentType");
    const compactColumns = resolveColumnsForPreset(columns, 1024, "compact");
    const retainedColumns = applyOptionalColumnGroups(compactColumns, 744, 0);

    expect(aircraft.required).toBe(false);
    expect(aircraft.optionalGroup).toBe("aircraft");
    expect(aircraft.optionalPriority).toBeGreaterThan(
      columns.find((column) => column.key === "departureTime").optionalPriority
    );
    expect(retainedColumns.some((column) => column.key === "equipmentType")).toBe(false);
    expect(retainedColumns.some((column) => column.key === "departureTime")).toBe(true);
    expect(retainedColumns.some((column) => column.key === "arrivalTime")).toBe(true);
  });
});
