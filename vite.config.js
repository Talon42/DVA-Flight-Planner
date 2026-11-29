import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { execSync } from "node:child_process";

function readBuildGitTag() {
  const ciTag = process.env.GITHUB_REF_NAME?.trim();
  if (ciTag) {
    return ciTag;
  }

  try {
    return execSync("git describe --tags --exact-match", {
      stdio: ["ignore", "pipe", "ignore"]
    })
      .toString()
      .trim();
  } catch {
    return "";
  }
}

// Let the static splash paint before Vite loads and evaluates the app's module graph.
function showDevSplashBeforeMount() {
  return [{
    name: "flight-planner-dev-splash",
    apply: "serve",
    transformIndexHtml: {
      order: "pre",
      handler(html) {
        // Vite waits for inline CSS transforms before sending the page. The splash uses plain
        // CSS and root-relative assets that the dev server can serve without that transform.
        const devHtml = html.replace(
          /<style id="boot-splash-styles">([\s\S]*?)<\/style>/,
          '<script type="text/plain" id="boot-splash-styles">$1</script>'
        );
        return devHtml.replace(
          '<script type="module" src="/src/main.jsx"></script>',
          `<script type="module">
            const start = () => {
              clearTimeout(fallback);
              observer?.disconnect();
              void import("/src/main.jsx");
            };
            // A minimized WebView may never report a paint until it is shown.
            const fallback = setTimeout(start, 1500);
            let observer;
            if (globalThis.PerformanceObserver?.supportedEntryTypes.includes("paint")) {
              observer = new PerformanceObserver((entries) => {
                if (entries.getEntriesByName("first-contentful-paint").length) start();
              });
              observer.observe({ type: "paint", buffered: true });
            }
          </script>`
        );
      }
    }
  }, {
    name: "flight-planner-dev-splash-style",
    apply: "serve",
    transformIndexHtml: {
      order: "post",
      handler(html) {
        return html.replace(
          /<script type="text\/plain" id="boot-splash-styles">([\s\S]*?)<\/script>/,
          '<style id="boot-splash-styles">$1</style>'
        );
      }
    }
  }];
}

export default defineConfig({
  plugins: [showDevSplashBeforeMount(), tailwindcss(), react()],
  define: {
    "import.meta.env.VITE_BUILD_GIT_TAG": JSON.stringify(readBuildGitTag())
  },
  server: {
    port: 1420,
    strictPort: true
  },
  clearScreen: false
});
