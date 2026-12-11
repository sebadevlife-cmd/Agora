(() => {
  const params = new URLSearchParams(location.search);
  if (["avisos", "aprobaciones", "google"].some(key => params.has(key))) {
    location.replace("workspace.html" + location.search + location.hash);
    return;
  }
  document.documentElement.classList.add("enhanced");
  for (const link of document.querySelectorAll(".lang")) {
    const url = new URL(link.href);
    if (["#platform", "#cases", "#pilots", "#demo"].includes(location.hash)) url.hash = location.hash;
    link.addEventListener("click", () => {
      url.hash = location.hash;
      link.href = url.href;
    });
  }

  const teams = document.querySelector(".teams");
  const tabs = Array.from(teams.querySelectorAll("button"));
  const panels = Array.from(document.querySelectorAll(".case"));
  teams.setAttribute("role", "tablist");
  function showTeam(selected) {
    tabs.forEach((tab, i) => {
      tab.tabIndex = i === selected ? 0 : -1;
      tab.setAttribute("aria-selected", String(i === selected));
      panels[i].hidden = i !== selected;
    });
  }
  const desktopTeams = matchMedia("(min-width: 740px)");
  function syncOrientation() {
    teams.setAttribute("aria-orientation", desktopTeams.matches ? "vertical" : "horizontal");
  }
  syncOrientation();
  desktopTeams.addEventListener("change", syncOrientation);
  tabs.forEach((tab, i) => {
    tab.setAttribute("role", "tab");
    panels[i].setAttribute("role", "tabpanel");
    panels[i].tabIndex = 0;
    tab.addEventListener("click", () => showTeam(i));
    tab.addEventListener("keydown", event => {
      const positions = {
        Home: 0, End: tabs.length - 1,
        ArrowRight: i + 1, ArrowDown: i + 1, ArrowLeft: i - 1, ArrowUp: i - 1
      };
      if (!Object.hasOwn(positions, event.key)) return;
      event.preventDefault();
      const index = (positions[event.key] + tabs.length) % tabs.length;
      showTeam(index);
      tabs[index].focus();
    });
  });
  showTeam(0);

  const dialog = document.querySelector("#decision-dialog");
  const draft = document.querySelector("#draft");
  const result = document.querySelector("#result");
  const resultTitle = document.querySelector("#result-title");
  const source = dialog.querySelector(".source");
  function reset() {
    source.open = false;
    draft.hidden = false;
    result.hidden = true;
  }
  for (const button of document.querySelectorAll(".demo-open")) {
    button.addEventListener("click", () => {
      reset();
      dialog.showModal();
    });
  }
  dialog.querySelector(".x").addEventListener("click", () => dialog.close());
  for (const [action, template] of [["approve", "approved"], ["decline", "declined"]]) {
    document.getElementById(action).addEventListener("click", () => {
      const copy = document.getElementById(template).content;
      resultTitle.textContent = copy.querySelector("strong").textContent;
      document.querySelector("#result-body").textContent = copy.querySelector("p").textContent;
      draft.hidden = true;
      result.hidden = false;
      resultTitle.focus();
    });
  }
  document.querySelector("#again").addEventListener("click", () => {
    reset();
    source.querySelector("summary").focus();
  });

})();
