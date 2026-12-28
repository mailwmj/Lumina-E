import "./zodConfig";
import React from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listenForRuntimeEvents, RuntimeErrorBoundary } from "./lib/logger/runtimeEvents";
import ReactDOM from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MotionConfig } from "motion/react";
import App from "@/App";
import { isDesktop } from "@/platform/runtime";
import "./i18n";
import "@fontsource-variable/geist";
import "@fontsource-variable/geist-mono";
import "./index.css";
import "react-image-crop/dist/ReactCrop.css";

const runtime = isDesktop() && isTauri()
  ? listenForRuntimeEvents(window, (event) => invoke<void>("record_runtime_event", { event }))
  : null;
if (import.meta.hot && runtime) import.meta.hot.dispose(runtime.dispose);

const devMockReady: Promise<unknown> =
  isDesktop() && import.meta.env.DEV && new URLSearchParams(location.search).has("mockCanvas")
    ? import("./dev/mockCanvasIpc")
    : Promise.resolve();

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: 1,
      refetchOnWindowFocus: false,
    },
  },
});

void devMockReady.then(() => {
  const app = (
    <React.StrictMode>
      <QueryClientProvider client={queryClient}>
        <MotionConfig reducedMotion="user">
          <App />
        </MotionConfig>
      </QueryClientProvider>
    </React.StrictMode>
  );
  ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
    runtime ? <RuntimeErrorBoundary onFailure={runtime.react}>{app}</RuntimeErrorBoundary> : app,
  );
});
