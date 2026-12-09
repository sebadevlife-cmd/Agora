(() => {
  const handle = document.getElementById("pane-split");
  const panes = handle.parentElement;
  const key = "agora.chatWidthPercent";
  let percent = 58;
  try {
    const saved = Number(localStorage.getItem(key));
    if (saved > 0 && saved < 100) percent = saved;
  } catch {}

  function layout() {
    const width = panes.clientWidth;
    if (!width || !handle.offsetWidth) return;
    const min = Math.min(290, width * .35);
    const max = width - min - handle.offsetWidth;
    const chat = Math.max(min, Math.min(max, width * percent / 100));
    panes.style.setProperty("--chat-pane-width", chat + "px");
    handle.setAttribute("aria-valuenow", Math.round(chat / width * 100));
    return chat;
  }
  function move(x) {
    percent = x / panes.clientWidth * 100;
    percent = layout() / panes.clientWidth * 100;
  }
  function save() {
    try { localStorage.setItem(key, String(percent)); } catch {}
  }
  handle.onpointerdown = event => {
    if (!event.isPrimary || event.button !== 0) return;
    handle.setPointerCapture(event.pointerId);
    panes.classList.add("resizing");
    event.preventDefault();
    handle.focus();
  };
  handle.onpointermove = event => {
    if (handle.hasPointerCapture(event.pointerId)) move(event.clientX - panes.getBoundingClientRect().left);
  };
  handle.onlostpointercapture = () => { panes.classList.remove("resizing"); save(); };
  handle.onkeydown = event => {
    if (!["ArrowLeft", "ArrowRight"].includes(event.key)) return;
    event.preventDefault();
    move(layout() + (event.key === "ArrowRight" ? 16 : -16));
    save();
  };
  new ResizeObserver(layout).observe(panes);
})();
