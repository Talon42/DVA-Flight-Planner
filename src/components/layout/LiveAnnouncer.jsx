import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { announcerListeners } from "./announcer";

// Renders the app's one pair of live regions; call announce() from ./announcer to speak a message.
export default function LiveAnnouncer() {
  const [polite, setPolite] = useState("");
  const [assertive, setAssertive] = useState("");

  useEffect(() => {
    const regions = [
      { setText: setPolite, publishTimer: 0, clearTimer: 0 },
      { setText: setAssertive, publishTimer: 0, clearTimer: 0 }
    ];

    function handle({ text, assertive: isAssertive }) {
      const region = regions[Number(isAssertive)];
      // Coalesce rapid updates and let an urgent message supersede pending polite status.
      if (isAssertive) window.clearTimeout(regions[0].publishTimer);
      window.clearTimeout(region.publishTimer);
      window.clearTimeout(region.clearTimer);
      region.setText("");
      region.publishTimer = window.setTimeout(() => region.setText(text), 50);
      region.clearTimer = window.setTimeout(() => region.setText(""), 10000);
    }

    announcerListeners.add(handle);
    return () => {
      announcerListeners.delete(handle);
      for (const region of regions) {
        window.clearTimeout(region.publishTimer);
        window.clearTimeout(region.clearTimer);
      }
    };
  }, []);

  // Portalled to <body> and marked so open modals never make it inert: announcements must
  // still be heard while a dialog or the sync spinner is showing.
  const regions = (
    <div data-a11y-live="">
      <div className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {polite}
      </div>
      <div className="sr-only" role="alert" aria-live="assertive" aria-atomic="true">
        {assertive}
      </div>
    </div>
  );

  return typeof document !== "undefined" ? createPortal(regions, document.body) : regions;
}
