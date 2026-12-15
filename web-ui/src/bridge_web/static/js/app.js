// Wiring: tab switching, then hand each view its own module.

import * as history from "./history.js";
import * as settings from "./settings.js";
import * as status from "./status.js";
import * as transfer from "./transfer.js";

const VIEWS = ["transfer", "status", "settings", "history"];

// Views that fetch on activation rather than polling in the background.
const ON_SHOW = {
  status: () => status.refresh(),
  settings: () => settings.refresh(),
  transfer: () => transfer.refresh(),
  history: () => history.refresh(),
};

function show(name) {
  for (const view of VIEWS) {
    document.getElementById(`view-${view}`).hidden = view !== name;
  }
  for (const tab of document.querySelectorAll(".tab")) {
    if (tab.dataset.view === name) tab.setAttribute("aria-current", "page");
    else tab.removeAttribute("aria-current");
  }
  if (location.hash !== `#${name}`) location.hash = name;
  ON_SHOW[name]?.();
}

function currentView() {
  const name = location.hash.replace("#", "");
  return VIEWS.includes(name) ? name : "transfer";
}

function init() {
  for (const tab of document.querySelectorAll(".tab")) {
    tab.addEventListener("click", () => show(tab.dataset.view));
  }
  window.addEventListener("hashchange", () => show(currentView()));

  status.init();
  settings.init();
  history.init();
  transfer.init();

  show(currentView());
}

init();
