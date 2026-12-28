import { createRoot } from "react-dom/client";
import App from "./App";
import { createRendererReads } from "./renderer-reads";
import { RendererReads } from "./use-renderer-reads";
import "./tokens.css";
import "./style.css";
import "./avatar.css";

const api = window.bridge;
const reads = createRendererReads(api);
createRoot(document.getElementById("root")!).render(
  <RendererReads value={reads}>
    <App api={api} />
  </RendererReads>,
);
