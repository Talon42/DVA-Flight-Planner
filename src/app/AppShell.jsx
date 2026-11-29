import AppTopBar from "./AppTopBar";
import AppMainWorkspace from "./AppMainWorkspace";
import AppOverlayHost from "./AppOverlayHost";
import { cn } from "../components/ui/cn";
import LiveAnnouncer from "../components/layout/LiveAnnouncer";

// Renders the persistent app shell and the modal chrome around the content panes.
export default function AppShell(props) {
  const isSyncPopupVisible = props.isSyncing || props.isRefreshingLogbook;

  return (
    <div className="flex h-dvh flex-col gap-6 overflow-auto p-6 bp-1024:gap-3 bp-1024:p-3.5">
      <div
        className={cn("flex min-h-[680px] flex-1 flex-col gap-6 bp-1024:gap-3", isSyncPopupVisible && "opacity-50")}
      >
        <AppTopBar {...props} />
        {props.uiStateLoadFailed ? (
          <p role="alert" className="m-0 shrink-0 border border-[color:var(--line)] bg-[var(--surface-raised)] p-3">
            Saved planner data could not be read. Flight Board and planner changes won&apos;t be saved in this session.
            After restoring access to your saved data, restart Flight Planner to try again.
          </p>
        ) : null}
        <AppMainWorkspace {...props} />
      </div>
      <AppOverlayHost {...props} />
      <LiveAnnouncer />
    </div>
  );
}
