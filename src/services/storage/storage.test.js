// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@tauri-apps/api/path", () => ({ appDataDir: vi.fn(async () => "C:/AppData"), join: vi.fn(async (...parts) => parts.join("/")) }));

const appStorage = vi.hoisted(() => ({
  clearUserData: vi.fn(),
  ensureAppLogFile: vi.fn(),
  quarantineAppStorageFile: vi.fn(),
  readAppStorageFile: vi.fn(),
  writeAppStorageFile: vi.fn()
}));

vi.mock("../tauri/storage.client.js", () => appStorage);

async function loadStorage() {
  vi.resetModules();
  return import("./storage.js");
}

describe("storage runtime boundaries", () => {
  beforeEach(() => {
    window.localStorage.clear();
    invoke.mockReset().mockResolvedValue(undefined);
    delete window.__TAURI_INTERNALS__;
    for (const mock of Object.values(appStorage)) mock.mockReset();
  });

  it("preserves browser localStorage fallback and saved-schedule compatibility", async () => {
    const storage = await loadStorage();
    await storage.writeSavedSchedule({
      importedAt: "2026-07-20T12:00:00Z",
      sourceFileName: "schedule.xml",
      flights: [],
      shortlist: []
    });

    const restored = await storage.readSavedSchedule();
    expect(restored).toMatchObject({
      importedAt: "2026-07-20T12:00:00Z",
      sourceFileName: "schedule.xml",
      flights: []
    });
    expect(appStorage.writeAppStorageFile).not.toHaveBeenCalled();
  });

  it("quarantines corrupt desktop schedule JSON through the narrow Rust command", async () => {
    Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {}, configurable: true });
    appStorage.readAppStorageFile.mockResolvedValue("not-json");
    const storage = await loadStorage();

    await expect(storage.readSavedSchedule()).resolves.toBeNull();
    expect(appStorage.quarantineAppStorageFile).toHaveBeenCalledWith("savedSchedule");
    expect(invoke).toHaveBeenCalledWith("append_app_log_text", { text: expect.stringContaining("recovery=quarantined-defaults-used") });
    expect(invoke.mock.calls[0][1].text).toContain("[WARN] [App Storage] corrupt-file-recovered");
  });

  it("records failed quarantine once while preserving the safe fallback", async () => {
    Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {}, configurable: true });
    appStorage.readAppStorageFile.mockResolvedValue("not-json");
    appStorage.quarantineAppStorageFile.mockRejectedValue(new Error("access denied"));
    const storage = await loadStorage();
    await expect(storage.readSavedSchedule()).resolves.toBeNull();
    await expect(storage.readSavedSchedule()).resolves.toBeNull();
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke.mock.calls[0][1].text).toContain("recovery=quarantine-failed-defaults-used");
  });

  it("distinguishes a missing desktop UI state file from unreadable or invalid state", async () => {
    Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {}, configurable: true });
    const storage = await loadStorage();
    appStorage.readAppStorageFile.mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error("File temporarily locked"))
      .mockResolvedValueOnce("")
      .mockResolvedValueOnce("null")
      .mockResolvedValueOnce('{"flightBoards":[]}');

    await expect(storage.readSavedUiState()).resolves.toBeNull();
    await expect(storage.readSavedUiState()).rejects.toThrow("File temporarily locked");
    await expect(storage.readSavedUiState()).rejects.toThrow(SyntaxError);
    await expect(storage.readSavedUiState()).rejects.toThrow("not a JSON object");
    await expect(storage.readSavedUiState()).resolves.toEqual({ flightBoards: [] });
    expect(appStorage.quarantineAppStorageFile).not.toHaveBeenCalled();
  });

  it("preserves unusable browser UI state for recovery", async () => {
    const storage = await loadStorage();
    window.localStorage.setItem("flight-planner.ui-state", "not-json");
    await expect(storage.readSavedUiState()).rejects.toThrow(SyntaxError);
    expect(window.localStorage.getItem("flight-planner.ui-state")).toBe("not-json");
  });

  it("writes fixed desktop settings without frontend filesystem access", async () => {
    Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {}, configurable: true });
    const storage = await loadStorage();
    await storage.writeSimBriefSettings({ username: "pilot", dispatchUnits: "KGS" });

    expect(appStorage.writeAppStorageFile).toHaveBeenCalledWith(
      "simbriefSettings",
      expect.stringContaining('"username":"pilot"')
    );
  });

  it("round-trips airline overrides and supplies compatible defaults for old profiles", async () => {
    const storage = await loadStorage();
    await storage.writeSimBriefSettings({ username: "pilot" });
    expect((await storage.readSimBriefSettings()).airlineOverrides).toEqual({
      historicFlights: "real", deltaConnection: "default"
    });
    await storage.writeSimBriefSettings({ airlineOverrides: {
      historicFlights: "schedule", deltaConnection: "random"
    } });
    expect((await storage.readSimBriefSettings()).airlineOverrides).toEqual({
      historicFlights: "schedule", deltaConnection: "random"
    });
    expect(storage.normalizeSimBriefSettingsSnapshot({ airlineOverrides: {
      historicFlights: "unknown", deltaConnection: "unknown"
    } }).airlineOverrides).toEqual({ historicFlights: "real", deltaConnection: "default" });
  });

  it("returns the structured desktop deletion result and clears browser compatibility keys", async () => {
    Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {}, configurable: true });
    window.localStorage.setItem("flight-planner.saved-schedule", "saved");
    const clearResult = {
      ok: false,
      clearedTargets: ["savedSchedule"],
      missingTargets: [],
      failures: [{ target: "deltavaCredentials", reasonCode: "credential_error" }]
    };
    appStorage.clearUserData.mockResolvedValue(clearResult);
    const storage = await loadStorage();

    await expect(storage.deleteStoredUserData()).resolves.toEqual(clearResult);
    expect(window.localStorage.getItem("flight-planner.saved-schedule")).toBeNull();
  });
});
