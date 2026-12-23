// A file name that can be edited where it stands: click it, type, Enter (or click elsewhere) renames, Escape keeps the old name.
// `stem()` gives the name without its extension; `commit(name)` renames the file and may reject, `fail(error)` tells the user.
window.nameField = (el, { stem, commit, fail }) => {
  el.classList.add("name-field");
  el.title = "Click to rename (F2)";
  el.addEventListener("click", () => {
    if (el.querySelector("input")) return;
    const before = el.textContent, old = stem();
    const input = document.createElement("input");
    input.type = "text";
    input.spellcheck = false;
    input.value = old;
    const fit = () => { input.style.width = Math.min(48, Math.max(8, input.value.length + 2)) + "ch"; };
    fit();
    el.replaceChildren(input);
    input.focus();
    input.select();
    let done = false;
    const finish = async (keep) => {
      if (done) return;
      done = true;
      const name = input.value.trim();
      el.textContent = before;
      if (!keep || !name || name === old) return;
      try { await commit(name); } catch (e) { fail(String(e)); } // the new name is shown when the editor hears of it
    };
    input.oninput = fit;
    input.onkeydown = (e) => {
      if (e.key === "Enter") finish(true);
      else if (e.key === "Escape") finish(false);
      else return;
      e.preventDefault();
      e.stopPropagation();
    };
    input.onblur = () => finish(true);
  });
};
