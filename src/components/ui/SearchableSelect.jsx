import { Fragment, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import Button from "./Button";
import Panel from "./Panel";
import { cn } from "./cn";
import {
  dropdownEmptyStateClassName,
  dropdownGroupLabelClassName,
  dropdownOptionRowClassName,
  dropdownPanelClassName,
  fieldBodyClassName,
  fieldHelperTextClassName,
  fieldInputClassName,
  fieldLabelClassName,
  fieldTitleClassName,
  darkFieldOpenClassName
} from "./forms";
import { modalBackdropClassName, modalPanelClassName } from "./patterns";
import {
  bodySmTextClassName,
  labelTextClassName,
} from "./typography";

const SINGLE_SELECT_PROMPT_PATTERN = /^(select|choose)\b/i;

// Identifies prompt-style placeholder options that should not behave like real selections.
function isPromptOption(option) {
  if (!option || option.value !== "") {
    return false;
  }

  return SINGLE_SELECT_PROMPT_PATTERN.test(String(option.label || "").trim());
}

// Renders option text with an optional leading logo for branded options.
function renderOptionLabel(option, fallbackText = "") {
  const labelText = String(option?.selectedLabel || option?.label || fallbackText || "").trim();
  const logoSrc = String(option?.logoSrc || "").trim();
  const logoClassName = String(option?.logoClassName || "").trim();

  if (!logoSrc) {
    return <span className="min-w-0 flex-1 truncate">{labelText}</span>;
  }

  return (
    <span className="flex min-w-0 flex-1 items-center gap-3">
      <img
        className={cn("h-5 w-5 shrink-0 object-contain", logoClassName)}
        src={logoSrc}
        alt=""
        aria-hidden="true"
      />
      <span className="min-w-0 flex-1 truncate">{labelText}</span>
    </span>
  );
}

function PinnedSelectedRow({ option, actionLabel, onAction, renderSelectedContent = null }) {
  const content = renderSelectedContent ? renderSelectedContent(option) : renderOptionLabel(option);

  return (
    <div className="flex items-center gap-3 rounded-none border border-[color:var(--surface-border)] bg-[var(--surface-option-selected)] px-3 py-2">
      <span className="shrink-0 text-[var(--delta-blue)] dark:text-white" aria-hidden="true">
        <svg viewBox="0 0 16 16" className="h-3.5 w-3.5" focusable="false">
          <path
            d="m3.5 8.5 3 3 6-7"
            fill="none"
            stroke="currentColor"
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth="1.8"
          />
        </svg>
      </span>
      <span className={cn("min-w-0 flex-1 text-[var(--text-heading)]", bodySmTextClassName)}>
        {content}
      </span>
      <button
        className={cn(
          "shrink-0 border-0 bg-transparent p-0 text-[var(--delta-blue)] transition-colors duration-150 hover:opacity-80 dark:text-white",
          labelTextClassName
        )}
        type="button"
        onClick={onAction}
      >
        {actionLabel}
      </button>
    </div>
  );
}

function PinnedSelectedSection({
  items,
  actionLabel,
  headerActionLabel = null,
  onHeaderAction = null,
  onAction,
  renderSelectedContent = null
}) {
  if (!items.length) {
    return null;
  }

  return (
    <div className="grid gap-2 rounded-none border border-[color:var(--surface-border)] bg-[var(--surface-raised)] px-3 py-3">
      <div className="flex items-center justify-between gap-3">
        <div
          className={cn(
            "text-[0.64rem] font-semibold uppercase tracking-[0.18em] text-[var(--text-muted)]",
            labelTextClassName
          )}
        >
          Selected
        </div>
        {headerActionLabel && onHeaderAction ? (
          <button
            className={cn(
              "shrink-0 border-0 bg-transparent p-0 text-[var(--delta-blue)] transition-colors duration-150 hover:opacity-80 dark:text-white",
              labelTextClassName
            )}
            type="button"
            onClick={onHeaderAction}
          >
            {headerActionLabel}
          </button>
        ) : null}
      </div>
      <div className="grid gap-2">
        {items.map((option) => (
          <PinnedSelectedRow
            key={option.value}
            option={option}
            actionLabel={actionLabel}
            onAction={() => onAction(option.value)}
            renderSelectedContent={renderSelectedContent}
          />
        ))}
      </div>
    </div>
  );
}

function CenteredFilterOverlay({ children, onClick, compact = false, viewport = false }) {
  return (
    <div
      className={cn(
        "inset-0 z-[60] flex min-h-full w-full justify-center p-4 bp-1024:p-3",
        viewport ? "fixed" : "absolute",
        modalBackdropClassName,
        compact ? "items-start overflow-y-auto" : "items-center-safe overflow-y-auto"
      )}
      role="presentation"
      onClick={onClick}
    >
      {children}
    </div>
  );
}

function AnchoredFilterOverlay({ children, onClick }) {
  return (
    <div className="fixed inset-0 z-[60]" role="presentation" onClick={onClick}>
      {children}
    </div>
  );
}

// Reusable searchable select that preserves the existing modal overlay and selection UX.
export function SearchableSelect({
  label,
  className = "",
  triggerClassName = "",
  labelPlacement = "stacked",
  hideLabel = false,
  labelSuffix = null,
  presentation = "popover",
  helper = null,
  disabled = false,
  placeholder,
  emptyLabel,
  allLabel = "All",
  allowMultiple = true,
  allowSingleDeselect = true,
  fullWidth = false,
  hideChips = false,
  searchable = true,
  showClearAction = true,
  showHeaderClearAction = false,
  showAddActionText = false,
  showOptionMark = true,
  showPinnedSelectedBlock = true,
  showPinnedSelectedBlockForMultiple = false,
  pinnedSelectedActionLabel = "Clear",
  showSingleSelectedLabel = false,
  prioritizeSelectedOptions = true,
  filterQuery = "",
  renderOptionContent = null,
  renderSelectedContent = null,
  options,
  selectedValues,
  onChange
}) {
  const [isOpen, setIsOpen] = useState(false);
  const [query, setQuery] = useState("");
  const rootRef = useRef(null);
  const panelRef = useRef(null);
  const optionsRef = useRef(null);
  const triggerRef = useRef(null);
  const reactId = useId();
  const labelId = `${reactId}-label`;
  const valueId = `${reactId}-value`;
  const listId = `${reactId}-options`;
  const wasOpenRef = useRef(false);
  const focusedPopupControlRef = useRef(null);
  const [overlayLayout, setOverlayLayout] = useState({
    compact: false,
    panelMaxHeight: null,
    optionsMaxHeight: null,
    popoverStyle: null
  });
  const isPopover = presentation === "popover";
  const isAnchoredPopover = presentation === "anchored";
  void filterQuery;
  // Portal into the nearest local host so popovers stay aligned with the control's workspace column.
  const workspaceHost =
    typeof document !== "undefined"
      ? rootRef.current?.closest('[data-flight-board="true"]') ||
        rootRef.current?.closest('[data-overlay-host="true"]') ||
        rootRef.current?.closest('[data-menu-bounds]') ||
        rootRef.current?.closest('[data-planner-controls="true"]') ||
        rootRef.current?.closest(".filter-bar") ||
        null
      : null;
  // A viewport-positioned popup belongs to the dialog in the DOM, even when its trigger scrolls.
  const modalPanel = rootRef.current?.closest('[aria-modal="true"]');
  const overlayHost = !isAnchoredPopover && (!modalPanel || modalPanel.contains(workspaceHost))
    ? workspaceHost
    : null;
  const portalTarget = overlayHost || modalPanel || (typeof document !== "undefined" ? document.body : null);

  useEffect(() => {
    if (disabled) {
      setIsOpen(false);
      return undefined;
    }

    if (!isOpen) {
      setQuery("");
      return undefined;
    }

    return undefined;
  }, [disabled, isOpen]);

  useEffect(() => {
    if (!isOpen || !isPopover) {
      return undefined;
    }

    function handlePointerDown(event) {
      const target = event.target;
      if (rootRef.current?.contains(target) || panelRef.current?.contains(target)) {
        return;
      }

      setIsOpen(false);
    }

    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("touchstart", handlePointerDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("touchstart", handlePointerDown);
    };
  }, [isOpen, isPopover]);

  // Move focus into the panel when it opens (the search box autofocuses itself), and return it to
  // the trigger when the panel closes from inside, so keyboard users are not dropped on <body> (WCAG 2.4.3).
  useEffect(() => {
    if (isOpen) {
      wasOpenRef.current = true;
      if (!searchable) {
        const frame = requestAnimationFrame(() => {
          const options = optionsRef.current?.querySelectorAll("button.multi-select__option");
          const target =
            (options && [...options].find((option) => option.getAttribute("aria-pressed") === "true")) ||
            options?.[0] ||
            panelRef.current?.querySelector("button:not([disabled]), input:not([disabled])") ||
            panelRef.current;
          target?.focus();
        });
        return () => cancelAnimationFrame(frame);
      }
      return undefined;
    }

    if (wasOpenRef.current) {
      wasOpenRef.current = false;
      const active = typeof document !== "undefined" ? document.activeElement : null;
      if (!active || active === document.body || panelRef.current?.contains(active)) {
        triggerRef.current?.focus();
      }
    }
    return undefined;
  }, [isOpen, searchable]);

  // Arrow keys move between options; Home and End jump to the ends of the list.
  function handleOptionsKeyDown(event) {
    const options = [...(optionsRef.current?.querySelectorAll("button.multi-select__option") || [])];
    if (!options.length) {
      return;
    }
    const index = options.indexOf(document.activeElement);
    const targets = { ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: options.length - 1 };
    if (!(event.key in targets)) {
      return;
    }
    event.preventDefault();
    if (event.key === "ArrowUp" && index <= 0) {
      panelRef.current?.querySelector("input.multi-select__search")?.focus();
      return;
    }
    options[Math.max(0, Math.min(options.length - 1, targets[event.key]))]?.focus();
  }

  // Consume Escape before it reaches the containing modal. Tab wraps within the popup.
  function handlePanelKeyDown(event) {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) setIsOpen(false);
      return;
    }
    if (event.key !== "Tab") {
      return;
    }
    const focusable = [...(panelRef.current?.querySelectorAll("button:not([disabled]), input:not([disabled])") || [])];
    if (!focusable.length) {
      event.preventDefault();
      return;
    }
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    const current = document.activeElement;
    if (!focusable.includes(current) || current === (event.shiftKey ? first : last)) {
      event.preventDefault();
      (event.shiftKey ? last : first).focus();
    }
  }

  function closeOnBackdropClick(event) {
    event.stopPropagation();
    setIsOpen(false);
  }

  // Keep dropdown search results driven by the local search box only.
  const filteredOptions = useMemo(() => {
    const normalizedQuery = query.trim().toUpperCase();
    const visibleOptions = !allowMultiple ? options.filter((option) => !isPromptOption(option)) : options;

    if (!normalizedQuery) {
      return visibleOptions;
    }

    return visibleOptions.filter((option) => {
      const labelText = String(option?.label || "").toUpperCase();
      const valueText = String(option?.value || "").toUpperCase();
      const keywordsText = String(option?.keywords || "").toUpperCase();
      return (
        labelText.includes(normalizedQuery) ||
        valueText.includes(normalizedQuery) ||
        keywordsText.includes(normalizedQuery)
      );
    });
  }, [allowMultiple, options, query]);

  const selectedOptionByValue = useMemo(
    () => new Map(options.map((option) => [option.value, option])),
    [options]
  );

  const activeSingleValue = !allowMultiple && selectedValues.length === 1 ? selectedValues[0] : null;
  const activeSingleOption =
    activeSingleValue != null ? selectedOptionByValue.get(activeSingleValue) || null : null;
  const isSingleSelectClearable =
    !allowMultiple && (allowSingleDeselect || showClearAction || showHeaderClearAction);
  const showPinnedSelectedOption =
    showPinnedSelectedBlock &&
    isSingleSelectClearable &&
    !allowMultiple &&
    activeSingleOption != null &&
    !isPromptOption(activeSingleOption);
  const showPinnedSelectedMultipleSection =
    showPinnedSelectedBlock &&
    showPinnedSelectedBlockForMultiple &&
    allowMultiple &&
    selectedValues.length > 0;
  const pinnedSelectedOptions = useMemo(
    () =>
      showPinnedSelectedMultipleSection
        ? selectedValues
            .map((value) => selectedOptionByValue.get(value) || null)
            .filter((option) => option != null && !isPromptOption(option))
        : [],
    [selectedOptionByValue, selectedValues, showPinnedSelectedMultipleSection]
  );

  const orderedOptions = useMemo(() => {
    const optionIndexByValue = new Map(options.map((option, index) => [option.value, index]));

    return [...filteredOptions].sort((left, right) => {
      const leftIsDefault = left.value === "" && !isPromptOption(left);
      const rightIsDefault = right.value === "" && !isPromptOption(right);
      if (leftIsDefault !== rightIsDefault) {
        return leftIsDefault ? -1 : 1;
      }

      if (prioritizeSelectedOptions) {
        const leftSelected = selectedValues.includes(left.value);
        const rightSelected = selectedValues.includes(right.value);

        if (leftSelected !== rightSelected) {
          return leftSelected ? -1 : 1;
        }
      }

      return (optionIndexByValue.get(left.value) ?? 0) - (optionIndexByValue.get(right.value) ?? 0);
    });
  }, [filteredOptions, options, prioritizeSelectedOptions, selectedValues]);
  const visibleOrderedOptions = useMemo(
    () =>
      showPinnedSelectedOption
        ? orderedOptions.filter((option) => option.value !== activeSingleOption.value)
        : showPinnedSelectedMultipleSection
          ? orderedOptions.filter((option) => !selectedValues.includes(option.value))
        : orderedOptions,
    [
      activeSingleOption,
      orderedOptions,
      selectedValues,
      showPinnedSelectedMultipleSection,
      showPinnedSelectedOption
    ]
  );

  useLayoutEffect(() => {
    if (!isOpen) {
      focusedPopupControlRef.current = null;
      return;
    }
    const previous = focusedPopupControlRef.current;
    const active = document.activeElement;
    // Pinning or clearing a selection can remove the focused button while the popup stays open.
    if (!previous || (previous.isConnected && !previous.matches(":disabled"))) return;
    if (active !== document.body && active !== previous) return;
    const panel = panelRef.current;
    const target = panel?.querySelector("input.multi-select__search:not([disabled])") ||
      optionsRef.current?.querySelector("button.multi-select__option:not([disabled])") ||
      panel;
    target?.focus();
  }, [isOpen, selectedValues, visibleOrderedOptions]);

  // Measure the local overlay panel against the nearest host or trigger so dropdowns stay aligned.
  useLayoutEffect(() => {
    if (!isOpen || !panelRef.current || !optionsRef.current || (!isAnchoredPopover && !overlayHost)) {
      setOverlayLayout({
        compact: false,
        panelMaxHeight: null,
        optionsMaxHeight: null,
        popoverStyle: null
      });
      return undefined;
    }

    function updateOverlayLayout() {
      if (!panelRef.current || !optionsRef.current) {
        return;
      }

      const panelRect = panelRef.current.getBoundingClientRect();
      const optionsRect = optionsRef.current.getBoundingClientRect();

      if (isAnchoredPopover) {
        const triggerRect = triggerRef.current?.getBoundingClientRect();
        if (!triggerRect) {
          return;
        }

        const viewportPadding = 8;
        const verticalGap = 6;
        const viewportWidth = window.innerWidth;
        const viewportHeight = window.innerHeight;
        const availableWidth = Math.max(0, viewportWidth - viewportPadding * 2);
        const panelWidth = Math.min(Math.max(triggerRect.width, 240), availableWidth);
        let left = triggerRect.left;

        if (left + panelWidth > viewportWidth - viewportPadding) {
          left = Math.max(viewportWidth - viewportPadding - panelWidth, viewportPadding);
        }

        if (left < viewportPadding) {
          left = viewportPadding;
        }

        const panelChromeHeight = Math.max(panelRect.height - optionsRect.height, 0);
        const availableBelow = Math.max(0, viewportHeight - triggerRect.bottom - viewportPadding - verticalGap);
        const availableAbove = Math.max(0, triggerRect.top - viewportPadding - verticalGap);
        const optionListLimit = searchable ? Math.min(viewportHeight * 0.58, 460) : Math.min(viewportHeight * 0.56, 420);
        const desiredOptionHeight = Math.min(optionsRef.current.scrollHeight, optionListLimit);
        const desiredHeight = panelChromeHeight + desiredOptionHeight;
        const openAbove = desiredHeight > availableBelow && availableAbove > availableBelow;
        const spaceAtAnchor = openAbove ? availableAbove : availableBelow;
        // Short viewports can place the picker over the trigger so the option list stays usable.
        const fitsAtAnchor = spaceAtAnchor >= Math.min(desiredHeight, panelChromeHeight + 96);
        const availableHeight = fitsAtAnchor ? spaceAtAnchor : viewportHeight - viewportPadding * 2;
        const top = !fitsAtAnchor ? viewportPadding : openAbove
          ? triggerRect.top - verticalGap - Math.min(desiredHeight, availableHeight)
          : triggerRect.bottom + verticalGap;
        const nextOptionsMaxHeight = Math.max(0, Math.min(desiredOptionHeight, availableHeight - panelChromeHeight));

        setOverlayLayout({
          compact: false,
          panelMaxHeight: availableHeight,
          optionsMaxHeight: nextOptionsMaxHeight,
          popoverStyle: {
            left: `${left}px`,
            top: `${top}px`,
            width: `${panelWidth}px`
          }
        });
        return;
      }

      const isSmallViewport = window.innerWidth <= 1024;
      const hostRect = overlayHost.getBoundingClientRect();
      const verticalPadding = isSmallViewport ? 32 : 24;
      const availableHeight = Math.max(hostRect.height - verticalPadding, 220);
      const panelChromeHeight = Math.max(panelRect.height - optionsRect.height, 0);
      const nextOptionsMaxHeight = Math.max(
        Math.min(availableHeight - panelChromeHeight, optionsRect.height),
        140
      );

      setOverlayLayout({
        compact: isSmallViewport && panelRect.height > availableHeight,
        panelMaxHeight: availableHeight,
        optionsMaxHeight: nextOptionsMaxHeight,
        popoverStyle: null
      });
    }

    updateOverlayLayout();
    window.addEventListener("resize", updateOverlayLayout);

    return () => {
      window.removeEventListener("resize", updateOverlayLayout);
    };
  }, [
    isOpen,
    overlayHost,
    isAnchoredPopover,
    orderedOptions.length,
    query,
    searchable,
    showPinnedSelectedOption,
    showPinnedSelectedMultipleSection,
    showClearAction,
    visibleOrderedOptions.length
  ]);

  let selectionLabel = allLabel;
  if (selectedValues.length === 1 && showSingleSelectedLabel) {
    const selectedOption = selectedOptionByValue.get(selectedValues[0]);
    selectionLabel = selectedOption?.selectedLabel || selectedOption?.label || selectedValues[0];
  } else if (selectedValues.length) {
    selectionLabel = `${selectedValues.length} selected`;
  }

  const selectedTriggerContent =
    activeSingleOption && showSingleSelectedLabel
      ? renderSelectedContent
        ? renderSelectedContent(activeSingleOption)
        : renderOptionLabel(activeSingleOption, selectionLabel)
      : <span className="min-w-0 truncate">{selectionLabel}</span>;
  const showMenuHeader = !isAnchoredPopover;

  function toggleValue(value) {
    if (!allowMultiple) {
      const isAlreadySelected = selectedValues.includes(value);
      onChange(isAlreadySelected && allowSingleDeselect ? [] : [value]);
      setIsOpen(false);
      return;
    }

    if (selectedValues.includes(value)) {
      onChange(selectedValues.filter((entry) => entry !== value));
      return;
    }

    onChange([...selectedValues, value].sort());
  }

  function removeValue(value) {
    onChange(selectedValues.filter((entry) => entry !== value));
  }

  const menuContent = (
    <>
      {showMenuHeader ? (
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0">
            <div className={fieldTitleClassName}>{label}</div>
          </div>
          <div className="flex items-center gap-2">
            {showHeaderClearAction ? (
              <Button
                variant="ghost"
                size="sm"
                className="rounded-none"
                onClick={() => onChange([])}
                disabled={!selectedValues.length}
              >
                Clear
              </Button>
            ) : null}
            <Button variant="ghost" size="sm" className="rounded-none" onClick={() => setIsOpen(false)}>
              Close
            </Button>
          </div>
        </div>
      ) : null}

      {searchable ? (
        <input
          className={cn(
            fieldInputClassName,
            "multi-select__search dark:hover:!bg-[#0D1D31] dark:focus-visible:!bg-[#10243B]"
          )}
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "ArrowDown") {
              event.preventDefault();
              optionsRef.current?.querySelector("button.multi-select__option")?.focus();
            }
          }}
          placeholder={placeholder}
          aria-label={`Search ${label}`}
          aria-controls={listId}
          autoFocus
        />
      ) : null}

      {showClearAction &&
      !showPinnedSelectedOption &&
      !showPinnedSelectedMultipleSection &&
      !showPinnedSelectedBlockForMultiple ? (
        <div className="multi-select__actions flex justify-end">
          <Button
            variant="ghost"
            size="sm"
            className="multi-select__action rounded-none"
            onClick={() => onChange([])}
            disabled={!selectedValues.length}
          >
            Clear
          </Button>
        </div>
      ) : null}

      {showPinnedSelectedOption ? (
        <PinnedSelectedSection
          items={[activeSingleOption]}
          actionLabel={pinnedSelectedActionLabel}
          onAction={() => onChange([])}
          renderSelectedContent={renderSelectedContent}
        />
      ) : null}

      {showPinnedSelectedMultipleSection ? (
        <PinnedSelectedSection
          items={pinnedSelectedOptions}
          actionLabel={pinnedSelectedActionLabel}
          headerActionLabel="Clear"
          onHeaderAction={() => onChange([])}
          onAction={removeValue}
          renderSelectedContent={renderSelectedContent}
        />
      ) : null}

      <div
        className="multi-select__options app-scrollbar grid gap-1 overflow-y-auto overflow-x-hidden pr-1"
        ref={optionsRef}
        id={listId}
        role="group"
        aria-label={`${label} options`}
        onKeyDown={handleOptionsKeyDown}
        style={{
          maxHeight:
            overlayLayout.optionsMaxHeight != null
              ? `${overlayLayout.optionsMaxHeight}px`
              : searchable
                ? "min(58vh,460px)"
                : "min(56vh,420px)"
        }}
      >
        {visibleOrderedOptions.map((option, index) => {
          const optionValue = option.value;
          const selected = selectedValues.includes(optionValue);
          const previousOption = index > 0 ? visibleOrderedOptions[index - 1] : null;
          const showGroupLabel =
            optionValue !== "" && option.groupLabel && option.groupLabel !== previousOption?.groupLabel;

          return (
            <Fragment key={optionValue}>
              {showGroupLabel ? (
                <div className={cn("multi-select__group-label", dropdownGroupLabelClassName)}>
                  {option.groupLabel}
                </div>
              ) : null}
              <button
                className={cn(
                  "multi-select__option",
                  dropdownOptionRowClassName,
                  selected && "bg-[var(--surface-option-selected)] text-[var(--text-heading)]"
                )}
                type="button"
                aria-pressed={selected}
                onClick={() => toggleValue(optionValue)}
              >
                <span className="flex min-w-0 flex-1 items-center gap-2">
                  {renderOptionContent ? (
                    renderOptionContent(option)
                  ) : (
                    renderOptionLabel(option)
                  )}
                </span>
                {showOptionMark ? (
                  <span
                    className={cn(
                      "multi-select__option-mark text-[var(--text-muted)]",
                      labelTextClassName
                    )}
                  >
                    {selected
                      ? showPinnedSelectedMultipleSection
                        ? null
                        : "Selected"
                      : showAddActionText
                        ? "Add"
                        : null}
                  </span>
                ) : null}
              </button>
            </Fragment>
          );
        })}

        {!visibleOrderedOptions.length ? (
          <div className={cn("multi-select__empty", dropdownEmptyStateClassName)}>
            {emptyLabel}
          </div>
        ) : null}
      </div>
    </>
  );

  return (
    <div
      className={cn(
        "filter-block min-w-0",
        className,
        labelPlacement === "inline"
          ? "grid grid-cols-[minmax(110px,max-content)_minmax(0,1fr)] items-center gap-3"
          : fieldLabelClassName,
        fullWidth && "col-span-full"
      )}
      ref={rootRef}
    >
      {hideLabel ? (
        <span id={labelId} className="sr-only">
          {label}
        </span>
      ) : (
        <span className="grid min-w-0 gap-0.5">
          <span className="flex min-w-0 items-center gap-1.5 leading-none">
            <span id={labelId} className={cn("block leading-none", fieldTitleClassName)}>{label}</span>
            {labelSuffix ? <span className="inline-flex shrink-0 items-center leading-none">{labelSuffix}</span> : null}
          </span>
          {helper ? <p className={fieldHelperTextClassName}>{helper}</p> : null}
        </span>
      )}
      <div className={cn("multi-select relative min-w-0", hideLabel && "col-span-full")}>
        <button
          ref={triggerRef}
        className={cn(
          fieldBodyClassName,
          "multi-select__trigger flex w-full items-center justify-between gap-3 px-[var(--planner-control-box-padding-x)] py-[var(--planner-control-box-padding-y)] text-left disabled:cursor-not-allowed disabled:opacity-60 dark:hover:!bg-[#0D1D31] dark:focus-visible:!bg-[#10243B]",
          isOpen && darkFieldOpenClassName,
          triggerClassName
        )}
        type="button"
          onClick={() => !disabled && setIsOpen((current) => !current)}
          onKeyDown={(event) => {
            if (isOpen && event.key === "Escape") handlePanelKeyDown(event);
          }}
          disabled={disabled}
          aria-labelledby={`${labelId} ${valueId}`}
          aria-haspopup="dialog"
          aria-expanded={isOpen}
        >
          <span id={valueId} className="multi-select__value inline-flex min-w-0 flex-1 items-center">
            {selectedTriggerContent}
          </span>
          <span
            className={cn(
              "multi-select__chevron shrink-0 text-[var(--text-muted)] transition-transform duration-150",
              isOpen && "rotate-180"
            )}
            aria-hidden="true"
          >
            <svg viewBox="0 0 16 16" className="h-3.5 w-3.5" focusable="false">
              <path
                d="M4 6.5 8 10.5 12 6.5"
                fill="none"
                stroke="currentColor"
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth="1.75"
              />
            </svg>
          </span>
        </button>

        {!hideChips && selectedValues.length ? (
          <div className="multi-select__chips mt-2 flex flex-wrap gap-2">
            {selectedValues.map((value) => (
              <button
                key={value}
                className={cn(
                  "multi-select__chip inline-flex items-center gap-1 rounded-none border border-[color:transparent] bg-[var(--chip-bg)] px-2.5 py-1 text-[var(--chip-text)]",
                  bodySmTextClassName
                )}
                type="button"
                onClick={() => removeValue(value)}
              >
                <span>{value}</span>
                <span aria-hidden="true">x</span>
                <span className="sr-only">, remove</span>
              </button>
            ))}
          </div>
        ) : null}
      </div>
      {isOpen && portalTarget
        ? createPortal(
            isAnchoredPopover ? (
              <AnchoredFilterOverlay onClick={closeOnBackdropClick}>
                <Panel
                  ref={panelRef}
                  className={cn(
                    "fixed z-[61] max-h-full w-[min(640px,calc(100vw-16px))] overflow-hidden border-2 border-[rgba(160,180,202,0.52)] bg-[#eef5fb] p-4 shadow-none dark:border-[color:var(--surface-border)] dark:bg-[#10243B] bp-1024:w-[min(560px,calc(100vw-12px))]",
                    dropdownPanelClassName
                  )}
                  role="dialog"
                  tabIndex={-1}
                  aria-modal="false"
                  aria-label={`Select ${label}`}
                  onClick={(event) => event.stopPropagation()}
                  onFocus={(event) => { focusedPopupControlRef.current = event.target; }}
                  onKeyDown={handlePanelKeyDown}
                  style={{
                    ...(overlayLayout.popoverStyle || {}),
                    ...(overlayLayout.panelMaxHeight != null
                      ? { maxHeight: `${overlayLayout.panelMaxHeight}px` }
                      : {})
                  }}
                >
                  {menuContent}
                </Panel>
              </AnchoredFilterOverlay>
            ) : (
              <CenteredFilterOverlay compact={overlayLayout.compact} viewport={!overlayHost} onClick={closeOnBackdropClick}>
                <Panel
                  ref={panelRef}
                  className={cn(
                    overlayHost
                      ? `relative z-[61] w-[min(640px,calc(100%-2rem))] max-h-full ${dropdownPanelClassName} bp-1024:w-[min(560px,calc(100%-1.5rem))]`
                      : `${modalPanelClassName} relative z-[61] w-[min(640px,calc(100%-2rem))] max-h-full overflow-hidden border-2 border-[rgba(160,180,202,0.52)] p-5 dark:border-[color:var(--surface-border)] bp-1024:w-[min(560px,calc(100%-1.5rem))] bp-1024:p-4`
                  )}
                  role="dialog"
                  tabIndex={-1}
                  aria-modal={overlayHost || modalPanel ? "false" : "true"}
                  aria-label={`Select ${label}`}
                  onClick={(event) => event.stopPropagation()}
                  onFocus={(event) => { focusedPopupControlRef.current = event.target; }}
                  onKeyDown={handlePanelKeyDown}
                  style={
                    overlayLayout.panelMaxHeight != null
                      ? { maxHeight: `${overlayLayout.panelMaxHeight}px` }
                      : undefined
                  }
                >
                  {menuContent}
                </Panel>
              </CenteredFilterOverlay>
            ),
            portalTarget
          )
        : null}
    </div>
  );
}

export const SearchableMultiSelect = SearchableSelect;

export default SearchableSelect;
