import { forwardRef, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { FixedSizeList as List } from "react-window";
import TableHeader from "./TableHeader";
import TableRow from "./TableRow";
import {
  applyOptionalColumnGroups,
  buildContentColumnTemplate,
  buildColumnTemplate,
  getTablePresetKey,
  getResolvedColumnsMinWidth,
  resolveColumnsForPreset,
  resolvedColumnsFit
} from "./tableUtils";
import { TABLE_ROW_HEIGHT } from "./tableWidthPresets";
import { cn } from "../ui/cn";
import { tableCanvasClassName } from "../ui/patterns";

const INITIAL_VISIBLE_ROWS = 50;
const VISIBLE_ROW_PAGE = 50;
const VISIBLE_ROW_THRESHOLD = 10;
const CONTENT_FILLER_COLUMN = Object.freeze({
  key: "__content_filler",
  label: "",
  filler: true,
  sortable: false,
  required: false
});

function getDefaultRowId(row) {
  return row.id;
}

function getVirtualizedRowKey(index, data) {
  return data.getRowId(data.rows[index]) ?? index;
}

const TableListOuter = forwardRef(function TableListOuter(props, ref) {
  const { className, style, ...rest } = props;

  return (
    <div
      {...rest}
      ref={ref}
      role="rowgroup"
      className={cn(className, "app-scrollbar relative z-0", tableCanvasClassName)}
      style={{
        ...style,
        overflowX: "hidden",
        overflowY: "auto"
      }}
    />
  );
});

function RowRenderer({ index, style, data }) {
  const row = data.rows[index];

  if (!row) {
    return null;
  }

  const rowId = data.getRowId(row);
  const isSelected =
    data.enableRowSelection && data.selectedRowId != null && data.selectedRowId === rowId;

  return (
    <TableRow
      row={row}
      rowId={rowId}
      rowIndex={index}
      isActive={index === data.activeRowIndex}
      onRowFocus={data.onRowFocus}
      onRowNavigate={data.onRowNavigate}
      style={style}
      columns={data.columns}
      columnTemplate={data.columnTemplate}
      enableRowSelection={data.enableRowSelection}
      isSelected={isSelected}
      selectedRowClassName={data.selectedRowClassName}
      onSelectRow={data.onSelectRow}
      onActivateRow={data.onActivateRow}
      getRowClassName={data.getRowClassName}
      renderRowOverlay={data.renderRowOverlay}
      layoutMode={data.layoutMode}
    />
  );
}

// Renders the shared measured table shell used by schedule, tours, and logbook views.
export default function DataTable({
  rows,
  columns,
  viewportWidth,
  sort,
  onSort,
  selectedRowId,
  enableRowSelection = false,
  selectedRowClassName = "",
  onSelectRow,
  onActivateRow,
  getRowId = getDefaultRowId,
  getRowClassName,
  renderRowOverlay,
  frameClassName = "",
  layoutMode = "fill",
  activeSortClassName = "",
  rowHeight = TABLE_ROW_HEIGHT,
  virtualized = true,
  initialVisibleRows = INITIAL_VISIBLE_ROWS,
  visibleRowPage = VISIBLE_ROW_PAGE,
  visibleRowThreshold = VISIBLE_ROW_THRESHOLD,
  ariaLabel = "Table",
  rowActionHint = ""
}) {
  const tableRef = useRef(null);
  const regionRef = useRef(null);
  const listRef = useRef(null);
  const hintId = useId();
  const [activeRow, setActiveRow] = useState(null);
  const [renderedRange, setRenderedRange] = useState(null);
  const pendingFocusRef = useRef(null);
  const focusedRowControlRef = useRef(null);
  const previousRowsRef = useRef(rows);
  const [availableWidth, setAvailableWidth] = useState(0);
  // Uses the measured table width when available so label presets follow the panel, not the window.
  const tableLayoutWidth = availableWidth || viewportWidth;
  const activePresetKey = getTablePresetKey(tableLayoutWidth);
  const fullPresetColumns = useMemo(
    () => resolveColumnsForPreset(columns, tableLayoutWidth, activePresetKey),
    [columns, tableLayoutWidth, activePresetKey]
  );
  const compactPresetColumns = useMemo(
    () => resolveColumnsForPreset(columns, tableLayoutWidth, "compact"),
    [columns, tableLayoutWidth]
  );
  const resolvedColumns = useMemo(() => {
    if (resolvedColumnsFit(fullPresetColumns, tableLayoutWidth)) {
      return fullPresetColumns;
    }

    if (resolvedColumnsFit(compactPresetColumns, tableLayoutWidth)) {
      return compactPresetColumns;
    }

    return applyOptionalColumnGroups(compactPresetColumns, availableWidth, tableLayoutWidth);
  }, [availableWidth, tableLayoutWidth, fullPresetColumns, compactPresetColumns]);
  const displayColumns = useMemo(
    () => (layoutMode === "content" ? [...resolvedColumns, CONTENT_FILLER_COLUMN] : resolvedColumns),
    [layoutMode, resolvedColumns]
  );
  const columnTemplate = useMemo(
    () =>
      layoutMode === "content"
        ? buildContentColumnTemplate(resolvedColumns)
        : buildColumnTemplate(resolvedColumns),
    [layoutMode, resolvedColumns]
  );
  const bodyRef = useRef(null);
  const scrollContainerRef = useRef(null);
  const firstRowId = rows[0] ? getRowId(rows[0]) : "";
  const lastRowId = rows[rows.length - 1] ? getRowId(rows[rows.length - 1]) : "";
  const [visibleRowCount, setVisibleRowCount] = useState(() =>
    Math.min(rows.length, initialVisibleRows)
  );
  const [listHeight, setListHeight] = useState(320);
  const [headerScrollbarOffset, setHeaderScrollbarOffset] = useState(0);

  useLayoutEffect(() => {
    setVisibleRowCount(Math.min(rows.length, initialVisibleRows));
  }, [rows.length, firstRowId, lastRowId, initialVisibleRows]);

  const rememberedIndex = useMemo(() => {
    if (!activeRow) return -1;
    const row = rows[activeRow.index];
    return row && getRowId(row) === activeRow.id
      ? activeRow.index
      : rows.findIndex((candidate) => getRowId(candidate) === activeRow.id);
  }, [activeRow, getRowId, rows]);
  const firstVisibleIndex = virtualized
    ? Math.min(renderedRange?.visibleStartIndex ?? 0, Math.max(0, Math.min(rows.length, visibleRowCount) - 1))
    : 0;
  const activeRowIndex = rememberedIndex >= 0 && (!virtualized || (
    rememberedIndex >= (renderedRange?.overscanStartIndex ?? 0) &&
    rememberedIndex <= (renderedRange?.overscanStopIndex ?? 0) &&
    rememberedIndex < visibleRowCount
  )) ? rememberedIndex : firstVisibleIndex;

  const focusMountedRow = useCallback((index) => {
    const node = tableRef.current?.querySelector(`[data-row-index="${index}"]`);
    if (!node) return false;
    pendingFocusRef.current = null;
    node.focus();
    return true;
  }, []);

  const focusRow = useCallback(
    (index) => {
      if (!rows.length) return;
      const nextIndex = Math.max(0, Math.min(index, rows.length - 1));
      pendingFocusRef.current = { rows, index: nextIndex };
      setActiveRow({ index: nextIndex, id: getRowId(rows[nextIndex]) });
      if (virtualized) {
        setVisibleRowCount((current) => Math.max(current, Math.min(rows.length, nextIndex + 1 + visibleRowThreshold)));
      }
    },
    [getRowId, rows, virtualized, visibleRowThreshold]
  );

  useLayoutEffect(() => {
    const rowsChanged = previousRowsRef.current !== rows;
    previousRowsRef.current = rows;
    if (pendingFocusRef.current?.rows !== rows) pendingFocusRef.current = null;
    const pending = pendingFocusRef.current;
    if (pending && (!virtualized || pending.index < visibleRowCount)) {
      // React Window can scroll to the target only after the larger item count commits.
      listRef.current?.scrollToItem(pending.index);
      focusMountedRow(pending.index);
      return;
    }
    // The body also receives focus after an intentional blur. Recover only a removed control.
    const focusedControl = focusedRowControlRef.current;
    if (!pending && focusedControl && !focusedControl.isConnected && document.activeElement === document.body) {
      if (!rows.length) {
        focusedRowControlRef.current = null;
        regionRef.current?.focus();
      } else if (rowsChanged) {
        focusRow(Math.max(0, rememberedIndex));
      } else {
        focusMountedRow(activeRowIndex);
      }
    }
  }, [activeRow, activeRowIndex, focusMountedRow, focusRow, rememberedIndex, renderedRange, rows, virtualized, visibleRowCount]);

  const handleRowNavigate = useCallback(
    (index, key) => {
      const page = Math.max(1, Math.floor(listHeight / rowHeight) - 1);
      const targets = {
        ArrowDown: index + 1,
        ArrowUp: index - 1,
        PageDown: index + page,
        PageUp: index - page,
        Home: 0,
        End: rows.length - 1
      };

      if (!(key in targets)) {
        return false;
      }

      focusRow(targets[key]);
      return true;
    },
    [focusRow, listHeight, rowHeight, rows.length]
  );

  const handleRowFocus = useCallback((index, id) => {
    setActiveRow((current) => current?.index === index && current.id === id ? current : { index, id });
  }, []);

  useEffect(() => {
    const tableNode = tableRef.current;

    if (!tableNode) {
      return undefined;
    }

    const updateAvailableWidth = () => {
      setAvailableWidth(Math.max(0, Math.floor(tableNode.clientWidth)));
    };

    updateAvailableWidth();

    if (typeof ResizeObserver === "function") {
      const resizeObserver = new ResizeObserver(updateAvailableWidth);
      resizeObserver.observe(tableNode);
      return () => resizeObserver.disconnect();
    }

    window.addEventListener("resize", updateAvailableWidth);
    return () => window.removeEventListener("resize", updateAvailableWidth);
  }, []);

  useEffect(() => {
    const bodyNode = bodyRef.current;

    if (!bodyNode || !virtualized) {
      return undefined;
    }

    const updateListHeight = () => {
      setListHeight(Math.max(140, Math.floor(bodyNode.clientHeight)));
    };

    updateListHeight();

    if (typeof ResizeObserver === "function") {
      const resizeObserver = new ResizeObserver(updateListHeight);
      resizeObserver.observe(bodyNode);
      return () => resizeObserver.disconnect();
    }

    window.addEventListener("resize", updateListHeight);
    return () => window.removeEventListener("resize", updateListHeight);
  }, [rows.length, viewportWidth, virtualized]);

  const visibleRows = useMemo(
    () => visibleRowCount < rows.length ? rows.slice(0, visibleRowCount) : rows,
    [rows, visibleRowCount]
  );

  useEffect(() => {
    const scrollNode = scrollContainerRef.current;

    if (!scrollNode) {
      setHeaderScrollbarOffset(0);
      return undefined;
    }

    const updateHeaderScrollbarOffset = () => {
      setHeaderScrollbarOffset(
        Math.max(0, scrollNode.offsetWidth - scrollNode.clientWidth)
      );
    };

    updateHeaderScrollbarOffset();

    if (typeof ResizeObserver === "function") {
      const resizeObserver = new ResizeObserver(updateHeaderScrollbarOffset);
      resizeObserver.observe(scrollNode);
      return () => resizeObserver.disconnect();
    }

    window.addEventListener("resize", updateHeaderScrollbarOffset);
    return () => window.removeEventListener("resize", updateHeaderScrollbarOffset);
  }, [listHeight, visibleRows.length, viewportWidth, virtualized]);

  function handleItemsRendered(range) {
    setRenderedRange(range);
    const pending = pendingFocusRef.current;
    if (pending?.rows === rows && pending.index >= range.overscanStartIndex && pending.index <= range.overscanStopIndex) {
      focusMountedRow(pending.index);
    }
    if (
      range.visibleStopIndex < visibleRowCount - visibleRowThreshold ||
      visibleRowCount >= rows.length
    ) {
      return;
    }

    setVisibleRowCount((current) => Math.min(rows.length, current + visibleRowPage));
  }
  const itemData = useMemo(
    () => ({
      rows: visibleRows,
      columns: displayColumns,
      columnTemplate,
      layoutMode,
      selectedRowId,
      onSelectRow,
      onActivateRow,
      getRowId,
      enableRowSelection,
      selectedRowClassName,
      getRowClassName,
      renderRowOverlay,
      activeRowIndex,
      onRowFocus: handleRowFocus,
      onRowNavigate: handleRowNavigate
    }),
    [
      activeRowIndex,
      handleRowFocus,
      handleRowNavigate,
      visibleRows,
      displayColumns,
      columnTemplate,
      layoutMode,
      selectedRowId,
      onSelectRow,
      onActivateRow,
      getRowId,
      enableRowSelection,
      selectedRowClassName,
      getRowClassName,
      renderRowOverlay
    ]
  );

  return (
    <div
      ref={tableRef}
      className={cn(
        frameClassName ||
          "flex h-full min-h-0 w-full min-w-0 flex-1 flex-col overflow-hidden border-2 border-[color:var(--panel-border)]",
        tableCanvasClassName
      )}
    >
      {/* One horizontal viewport keeps header and body in lockstep, including keyboard focus scrolling. */}
      <div
        ref={regionRef}
        className="app-scrollbar flex min-h-0 w-full min-w-0 flex-1 overflow-x-auto overflow-y-hidden focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--focus-ring)]"
        role="region"
        aria-label={`${ariaLabel} columns`}
        tabIndex={0}
        onFocus={(event) => {
          focusedRowControlRef.current = event.target.closest("[data-row-index]") ? event.target : null;
        }}
        onBlur={(event) => {
          if (event.relatedTarget || event.target.isConnected) {
            focusedRowControlRef.current = null;
            if (!event.currentTarget.contains(event.relatedTarget)) pendingFocusRef.current = null;
          }
        }}
      >
        {rowActionHint ? (
          <p id={hintId} className="sr-only">
            {rowActionHint}
          </p>
        ) : null}
        <div
          className="flex min-h-0 min-w-full flex-1 flex-col"
          role="grid"
          aria-label={ariaLabel}
          aria-describedby={rowActionHint ? hintId : undefined}
          aria-rowcount={rows.length + 1}
          aria-readonly="true"
          style={{ minWidth: getResolvedColumnsMinWidth(resolvedColumns) + headerScrollbarOffset }}
        >
          <div className="w-full min-w-0 flex-none overflow-hidden" role="rowgroup">
            <TableHeader
              columns={displayColumns}
              columnTemplate={columnTemplate}
              sort={sort}
              onSort={onSort}
              scrollbarOffset={headerScrollbarOffset}
              layoutMode={layoutMode}
              activeSortClassName={activeSortClassName}
            />
          </div>

          {virtualized ? (
            <div ref={bodyRef} className="min-h-0 w-full min-w-0 flex-1">
              <List
                ref={listRef}
                className="flight-list"
                height={listHeight}
                itemCount={visibleRows.length}
                itemData={itemData}
                itemKey={getVirtualizedRowKey}
                itemSize={rowHeight}
                onItemsRendered={handleItemsRendered}
                outerElementType={TableListOuter}
                outerRef={scrollContainerRef}
                overscanCount={8}
                width="100%"
              >
                {RowRenderer}
              </List>
            </div>
          ) : (
            <div
              ref={scrollContainerRef}
              role="rowgroup"
              className={cn(
                "app-scrollbar relative z-0 min-h-0 w-full min-w-0 flex-1 overflow-y-auto overflow-x-hidden",
                tableCanvasClassName
              )}
            >
              {rows.map((row, index) => {
                const rowId = getRowId(row);
                return (
                  <TableRow
                    key={rowId}
                  row={row}
                  rowId={rowId}
                  rowIndex={index}
                  isActive={index === activeRowIndex}
                  onRowFocus={handleRowFocus}
                  onRowNavigate={handleRowNavigate}
                  style={{ height: rowHeight }}
                  columns={displayColumns}
                  columnTemplate={columnTemplate}
                  enableRowSelection={enableRowSelection}
                  isSelected={enableRowSelection && selectedRowId != null && selectedRowId === rowId}
                  selectedRowClassName={selectedRowClassName}
                  onSelectRow={onSelectRow}
                  onActivateRow={onActivateRow}
                  getRowClassName={getRowClassName}
                  renderRowOverlay={renderRowOverlay}
                  layoutMode={layoutMode}
                />
              );
            })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
