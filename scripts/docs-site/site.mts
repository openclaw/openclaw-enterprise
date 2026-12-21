import "./compute-matrix-browser.mjs";

interface PagefindOptions {
  element: string;
  showSubResults: boolean;
  showImages: boolean;
}

declare global {
  interface Window {
    PagefindUI?: new (options: PagefindOptions) => object;
  }
}

const menu = document.querySelector<HTMLButtonElement>("#menu")!;
const sidebar = document.querySelector<HTMLElement>("#sidebar")!;
const mobileNavigation = window.matchMedia("(max-width: 760px)");
const activeTab = document.querySelector<HTMLAnchorElement>(".tabs [aria-current]")!;
const sidebarScrollKey = "enterprise-docs-sidebar-scroll:" + activeTab.getAttribute("href");

function restoreSidebarScroll() {
  try {
    const scrollTop = Number.parseInt(sessionStorage.getItem(sidebarScrollKey) ?? "", 10);
    if (Number.isFinite(scrollTop)) {
      sidebar.scrollTop = scrollTop;
    }
  } catch {
    // Treat blocked storage as a progressive enhancement miss.
  }
}

function saveSidebarScroll() {
  if (sidebar.clientHeight === 0) {
    return;
  }
  try {
    sessionStorage.setItem(sidebarScrollKey, String(sidebar.scrollTop));
  } catch {
    // Treat blocked storage as a progressive enhancement miss.
  }
}

document.documentElement.dataset.docsNavigation = "interactive";
menu.addEventListener("click", () => {
  const open = sidebar.classList.toggle("open");
  menu.setAttribute("aria-expanded", String(open));
  if (open) {
    restoreSidebarScroll();
  }
});
sidebar.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && mobileNavigation.matches && sidebar.classList.contains("open")) {
    sidebar.classList.remove("open");
    menu.setAttribute("aria-expanded", "false");
    menu.focus();
  }
});
restoreSidebarScroll();
sidebar.addEventListener("scroll", saveSidebarScroll, { passive: true });
sidebar.addEventListener("click", saveSidebarScroll);
window.addEventListener("pagehide", saveSidebarScroll);
function revealCurrentTab() {
  const tabs = activeTab.parentElement!;
  const bounds = tabs.getBoundingClientRect();
  const current = (tabs.querySelector(":focus") ?? activeTab).getBoundingClientRect();
  const styles = getComputedStyle(tabs);
  const start = parseFloat(styles.paddingInlineStart);
  const end = parseFloat(styles.paddingInlineEnd);
  if (current.left < bounds.left + start) {
    tabs.scrollLeft += current.left - bounds.left - start;
  } else if (current.right > bounds.right - end) {
    tabs.scrollLeft += current.right - bounds.right + end;
  }
}
let currentTabFrame: number | undefined;
function scheduleCurrentTab() {
  if (currentTabFrame !== undefined) {
    return;
  }
  currentTabFrame = requestAnimationFrame(() => {
    currentTabFrame = undefined;
    revealCurrentTab();
  });
}
revealCurrentTab();
document.fonts.ready.then(scheduleCurrentTab);
window.addEventListener("resize", scheduleCurrentTab);
const themeButton = document.querySelector<HTMLButtonElement>("#theme")!;
let theme = document.documentElement.dataset.theme;
themeButton.addEventListener("click", () => {
  theme = theme === "dark" ? "light" : "dark";
  document.documentElement.dataset.theme = theme;
  try {
    localStorage.setItem("enterprise-docs-theme", theme);
  } catch {
    // Theme persistence is optional when browser storage is unavailable.
  }
  renderDiagrams();
});
const dialog = document.querySelector<HTMLDialogElement>("#search-dialog")!;
let search: object | undefined;
function openSearch() {
  if (!dialog.open) {
    dialog.showModal();
  }
  if (!search && window.PagefindUI) {
    search = new window.PagefindUI({ element: "#search", showSubResults: true, showImages: false });
  }
  dialog.querySelector("input")?.focus();
}
document.querySelector("#search-open")!.addEventListener("click", openSearch);
document.querySelector("#search-close")!.addEventListener("click", () => dialog.close());
document.querySelector<HTMLElement>("#search")!.addEventListener("click", (event) => {
  if (
    event.defaultPrevented ||
    event.button !== 0 ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey
  ) {
    return;
  }

  const link = event.target instanceof Element ? event.target.closest("a[href]") : null;
  if (
    link instanceof HTMLAnchorElement &&
    (!link.target || link.target.toLowerCase() === "_self") &&
    !link.hasAttribute("download") &&
    link.hash &&
    link.origin === window.location.origin &&
    link.pathname === window.location.pathname &&
    link.search === window.location.search
  ) {
    dialog.close();
  }
});
document.addEventListener("keydown", (event) => {
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
    event.preventDefault();
    openSearch();
  }
});
document.querySelectorAll("[data-code-copy]").forEach((button) =>
  button.addEventListener("click", async () => {
    const code = [...button.closest("figure")!.querySelectorAll(".code-line")]
      .map((line) => line.textContent)
      .join("\n");
    await navigator.clipboard.writeText(code);
    button.setAttribute("aria-label", "Copied");
  }),
);
document.querySelectorAll<HTMLAnchorElement>("[data-heading-anchor]").forEach((link) =>
  link.addEventListener("click", async (event) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
      return;
    }
    try {
      await navigator.clipboard?.writeText(link.href);
    } catch {
      // Copying is optional; the link still navigates when clipboard access is denied.
    }
  }),
);
const diagramDialog = document.querySelector<HTMLDialogElement>("#diagram-dialog")!;
document.querySelector("#diagram-close")!.addEventListener("click", () => diagramDialog.close());
let diagramVersion = 0;
async function renderDiagrams() {
  const diagrams = document.querySelectorAll<HTMLElement>("[data-mermaid]");
  if (!diagrams.length) {
    return;
  }
  const version = ++diagramVersion;
  const { default: mermaid }: typeof import("mermaid") = await import(
    "./mermaid/mermaid.mjs" as string
  );
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: "strict",
    theme: theme === "dark" ? "dark" : "default",
    layout: "dagre",
    look: "classic",
    maxTextSize: 100000,
  });
  for (let index = 0; index < diagrams.length; index++) {
    const diagram = diagrams[index]!;
    try {
      const { svg } = await mermaid.render(
        "diagram-" + version + "-" + index,
        diagram.dataset.mermaid!,
      );
      if (version !== diagramVersion) {
        return;
      }
      diagram.innerHTML =
        '<button type="button" class="diagram-expand">Expand diagram</button>' + svg;
      diagram.querySelector(".diagram-expand")!.addEventListener("click", () => {
        const expanded = diagram.querySelector("svg")!.cloneNode(true) as SVGSVGElement;
        expanded.style.width = expanded.getAttribute("viewBox")!.split(" ")[2] + "px";
        expanded.style.maxWidth = "none";
        document.querySelector("#diagram-canvas")!.replaceChildren(expanded);
        if (!diagramDialog.open) {
          diagramDialog.showModal();
        }
      });
    } catch (error) {
      console.error("Mermaid rendering failed", error);
      diagram.classList.add("diagram-error");
    }
  }
}
await renderDiagrams();
